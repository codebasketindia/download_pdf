//! Download queue: streaming, progress, cancel and retry.

use std::error::Error as StdError;
use std::fs::{File, OpenOptions};
use std::hash::{BuildHasher, Hasher};
use std::io::{self, Write};
use std::net::UdpSocket;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use reqwest::header::{
    HeaderMap, HeaderName, HeaderValue, ACCEPT, ACCEPT_ENCODING, CONTENT_DISPOSITION,
    CONTENT_LENGTH, CONTENT_TYPE, LOCATION, RETRY_AFTER,
};
use reqwest::{Client, Response, StatusCode};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::error::AppError;
use crate::links;
use crate::naming::{self, NameReserver, Reservation};

/// Files downloaded at the same time.
pub const MAX_PARALLEL: usize = 3;
const MAX_REDIRECTS: usize = 10;
const WRITE_BUFFER: usize = 256 * 1024;
/// Most of an HTML page that is read to look for a Google Drive confirm link.
const MAX_PAGE: usize = 512 * 1024;
const MAX_SNIFF: usize = 1024;
const MAX_COMMIT_RETRIES: usize = 10;
const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
     (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";

#[derive(Debug, Clone, Deserialize)]
pub struct DownloadItem {
    pub id: u32,
    pub url: String,
}

/// Mirrors `DownloadEvent` in src/state/types.ts.
#[derive(Debug, Clone, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DownloadEvent {
    Started {
        id: u32,
    },
    Name {
        id: u32,
        file_name: String,
    },
    Progress {
        id: u32,
        received: u64,
        total: Option<u64>,
    },
    Done {
        id: u32,
        file_name: String,
        received: u64,
    },
    Failed {
        id: u32,
        error: AppError,
    },
    Canceled {
        id: u32,
    },
    Finished,
}

pub type Emit = Arc<dyn Fn(DownloadEvent) + Send + Sync>;

#[derive(Debug, Clone)]
pub struct Config {
    pub connect_timeout: Duration,
    /// Longest wait without any data, also while waiting for the headers.
    pub idle_timeout: Duration,
    /// One entry per retry.
    pub retry_delays: Vec<Duration>,
    pub max_retry_after: Duration,
    pub progress_interval: Duration,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            connect_timeout: Duration::from_secs(15),
            idle_timeout: Duration::from_secs(30),
            retry_delays: vec![Duration::from_secs(1), Duration::from_secs(3)],
            max_retry_after: Duration::from_secs(60),
            progress_interval: Duration::from_millis(100),
        }
    }
}

/// Downloads every item into `folder`. Returns after all temporary files are
/// gone; `Finished` is the last event.
pub async fn run(
    folder: PathBuf,
    items: Vec<DownloadItem>,
    cancel: CancellationToken,
    config: Config,
    emit: Emit,
) {
    match build_client(&config) {
        Ok(client) => {
            let shared = Arc::new(Shared {
                client,
                folder,
                cancel,
                config,
                emit: emit.clone(),
                names: Arc::new(NameReserver::default()),
                online: AtomicBool::new(false),
            });
            let next = AtomicUsize::new(0);
            let workers = (0..MAX_PARALLEL).map(|_| worker(&shared, &items, &next));
            futures_util::future::join_all(workers).await;
        }
        Err(error) => {
            for item in &items {
                emit_safely(
                    &emit,
                    DownloadEvent::Failed {
                        id: item.id,
                        error: error.clone(),
                    },
                );
            }
        }
    }
    emit_safely(&emit, DownloadEvent::Finished);
}

struct Shared {
    client: Client,
    folder: PathBuf,
    cancel: CancellationToken,
    config: Config,
    emit: Emit,
    names: Arc<NameReserver>,
    /// True once any server has answered in this run.
    online: AtomicBool,
}

struct Saved {
    file_name: String,
    received: u64,
}

fn build_client(config: &Config) -> Result<Client, AppError> {
    let mut headers = HeaderMap::new();
    headers.insert(ACCEPT, HeaderValue::from_static("*/*"));
    // Compressed bodies would not match Content-Length or the original file.
    headers.insert(ACCEPT_ENCODING, HeaderValue::from_static("identity"));
    Client::builder()
        .user_agent(USER_AGENT)
        .default_headers(headers)
        // Redirects are followed in `fetch`, so each hop has its own timeout.
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(config.connect_timeout)
        .build()
        .map_err(|_| AppError::Tls)
}

/// An event handler that panics must not stop the queue.
fn emit_safely(emit: &Emit, event: DownloadEvent) {
    let _ = catch_unwind(AssertUnwindSafe(|| emit(event)));
}

async fn worker(shared: &Arc<Shared>, items: &[DownloadItem], next: &AtomicUsize) {
    while let Some(item) = items.get(next.fetch_add(1, Ordering::Relaxed)) {
        let id = item.id;
        let result = if shared.cancel.is_cancelled() {
            Err(AppError::Canceled)
        } else {
            // A separate task keeps a panic inside this one file.
            let task = tokio::spawn(download(shared.clone(), item.clone()));
            task.await.unwrap_or(Err(AppError::Incomplete))
        };
        let event = match result {
            Ok(saved) => DownloadEvent::Done {
                id,
                file_name: saved.file_name,
                received: saved.received,
            },
            Err(AppError::Canceled) => DownloadEvent::Canceled { id },
            Err(error) => DownloadEvent::Failed { id, error },
        };
        emit_safely(&shared.emit, event);
    }
}

/// A failed attempt and whether another one may help.
struct Failure {
    error: AppError,
    retry: bool,
    retry_after: Option<Duration>,
}

impl Failure {
    fn retry(error: AppError) -> Self {
        Self {
            error,
            retry: true,
            retry_after: None,
        }
    }
}

impl From<AppError> for Failure {
    fn from(error: AppError) -> Self {
        Self {
            error,
            retry: false,
            retry_after: None,
        }
    }
}

async fn download(shared: Arc<Shared>, item: DownloadItem) -> Result<Saved, AppError> {
    (shared.emit)(DownloadEvent::Started { id: item.id });
    let original = Url::parse(item.url.trim()).map_err(|_| AppError::InvalidUrl)?;
    if !is_web(&original) {
        return Err(AppError::InvalidUrl);
    }
    let mut progress = Progress {
        id: item.id,
        emit: shared.emit.clone(),
        interval: shared.config.progress_interval,
        last: None,
    };
    let mut delays = shared.config.retry_delays.iter();
    loop {
        let failure = match attempt(&shared, item.id, &original, &mut progress).await {
            Ok(saved) => return Ok(saved),
            Err(failure) => failure,
        };
        if !failure.retry {
            return Err(failure.error);
        }
        let Some(&delay) = delays.next() else {
            return Err(failure.error);
        };
        let wait = failure.retry_after.map_or(delay, |after| {
            after.min(shared.config.max_retry_after).max(delay)
        });
        or_cancel(&shared.cancel, tokio::time::sleep(wait)).await?;
    }
}

async fn attempt(
    shared: &Shared,
    id: u32,
    original: &Url,
    progress: &mut Progress,
) -> Result<Saved, Failure> {
    let mut accepted = open(shared, original).await?;
    let response = &accepted.response;
    let total = header_text(response, CONTENT_LENGTH).and_then(|v| v.trim().parse::<u64>().ok());
    let name = file_name(
        header_text(response, CONTENT_DISPOSITION).as_deref(),
        header_text(response, CONTENT_TYPE).as_deref(),
        response.url(),
        original,
    );

    let folder = shared.folder.clone();
    let names = shared.names.clone();
    let wanted = name.clone();
    let mut target = blocking(move || Target::create(&folder, &names, &wanted, id)).await?;
    (shared.emit)(DownloadEvent::Name {
        id,
        file_name: target.file_name.clone(),
    });

    let received = match receive(shared, &mut accepted, &mut target, total, progress).await {
        Ok(received) => received,
        Err(failure) => {
            let _ = blocking(move || {
                drop(target);
                Ok(())
            })
            .await;
            return Err(failure);
        }
    };
    // From here on Stop has no effect: the file is complete and gets its name.
    let folder = shared.folder.clone();
    let names = shared.names.clone();
    let file_name = blocking(move || target.commit(&folder, &names, &name)).await?;
    Ok(Saved {
        file_name,
        received,
    })
}

/// Streams the body to disk and checks its length.
async fn receive(
    shared: &Shared,
    accepted: &mut Accepted,
    target: &mut Target,
    total: Option<u64>,
    progress: &mut Progress,
) -> Result<u64, Failure> {
    let mut buffer = std::mem::take(&mut accepted.head);
    let mut received = buffer.len() as u64;
    progress.update(received, total);
    while !accepted.ended {
        match next_chunk(shared, &mut accepted.response).await? {
            Some(chunk) => {
                received += chunk.len() as u64;
                buffer.extend_from_slice(&chunk);
                progress.update(received, total);
            }
            None => accepted.ended = true,
        }
        if buffer.len() >= WRITE_BUFFER {
            buffer = target.write(buffer).await?;
        }
    }
    if !buffer.is_empty() {
        target.write(buffer).await?;
    }
    // An empty file is only right when the server announced zero bytes.
    let complete = total.map_or(received > 0, |total| total == received);
    if !complete {
        return Err(Failure::retry(AppError::Incomplete));
    }
    progress.send(received, total);
    if shared.cancel.is_cancelled() {
        return Err(AppError::Canceled.into());
    }
    Ok(received)
}

/// A response that is a file, with the bytes already read from its body.
struct Accepted {
    response: Response,
    head: Vec<u8>,
    ended: bool,
}

/// Requests the file and rejects errors, web pages and sign-in pages.
async fn open(shared: &Shared, original: &Url) -> Result<Accepted, Failure> {
    let mut url = links::to_direct(original);
    let mut confirmed = false;
    loop {
        let response = fetch(shared, url).await?;
        let mut accepted = Accepted {
            response,
            head: Vec::new(),
            ended: false,
        };
        let is_page = is_html(shared, &mut accepted).await?;
        let page_url = accepted.response.url().clone();
        if !is_page {
            return Ok(accepted);
        }
        if links::is_sign_in_page(&page_url) {
            return Err(AppError::NeedsSignIn.into());
        }
        if is_drive(original) || is_drive(&page_url) || is_dropbox(original) {
            read_head(shared, &mut accepted, MAX_PAGE).await?;
            let html = String::from_utf8_lossy(&accepted.head);
            match links::drive_confirm_url(&html, &page_url) {
                Some(next) if !confirmed && is_web(&next) => {
                    confirmed = true;
                    url = next;
                    continue;
                }
                _ if asks_for_sign_in(&html) => return Err(AppError::NeedsSignIn.into()),
                _ => return Err(AppError::WebPage.into()),
            }
        }
        if has_html_path(original) || has_html_path(&page_url) {
            return Ok(accepted);
        }
        return Err(AppError::WebPage.into());
    }
}

/// Sends a GET request, follows redirects and turns error statuses into errors.
async fn fetch(shared: &Shared, mut url: Url) -> Result<Response, Failure> {
    let mut passed_sign_in = false;
    for _ in 0..=MAX_REDIRECTS {
        let request = shared.client.get(url).send();
        let timed = tokio::time::timeout(shared.config.idle_timeout, request);
        let response = match or_cancel(&shared.cancel, timed).await? {
            Ok(Ok(response)) => response,
            Ok(Err(error)) => return Err(request_failure(shared, &error)),
            Err(_) => return Err(Failure::retry(AppError::NoResponse)),
        };
        shared.online.store(true, Ordering::Relaxed);
        let status = response.status();
        let location = match status.as_u16() {
            301 | 302 | 303 | 307 | 308 => header_text(&response, LOCATION),
            _ => None,
        };
        let Some(location) = location else {
            return check_status(response);
        };
        url = response
            .url()
            .join(location.trim())
            .ok()
            .filter(is_web)
            .ok_or(AppError::InvalidUrl)?;
        passed_sign_in |= links::is_sign_in_page(&url);
    }
    Err(if passed_sign_in {
        AppError::NeedsSignIn.into()
    } else {
        AppError::TooManyRedirects.into()
    })
}

fn check_status(response: Response) -> Result<Response, Failure> {
    let status = response.status();
    let error = match status {
        // These never carry a file.
        StatusCode::NO_CONTENT | StatusCode::RESET_CONTENT => AppError::Incomplete,
        _ if status.is_success() => return Ok(response),
        StatusCode::UNAUTHORIZED => AppError::NeedsSignIn,
        _ if status.is_client_error() && links::is_sign_in_page(response.url()) => {
            AppError::NeedsSignIn
        }
        StatusCode::FORBIDDEN => AppError::AccessDenied,
        StatusCode::NOT_FOUND => AppError::NotFound,
        _ => AppError::HttpStatus(status.as_u16()),
    };
    Err(Failure {
        error,
        retry: status == StatusCode::TOO_MANY_REQUESTS || status.is_server_error(),
        retry_after: header_text(&response, RETRY_AFTER).and_then(|v| parse_retry_after(&v)),
    })
}

/// Seconds or an HTTP date.
fn parse_retry_after(value: &str) -> Option<Duration> {
    let value = value.trim();
    if let Ok(seconds) = value.parse::<u64>() {
        return Some(Duration::from_secs(seconds));
    }
    let date = httpdate::parse_http_date(value).ok()?;
    Some(
        date.duration_since(SystemTime::now())
            .unwrap_or(Duration::ZERO),
    )
}

async fn next_chunk(
    shared: &Shared,
    response: &mut Response,
) -> Result<Option<impl std::ops::Deref<Target = [u8]>>, Failure> {
    let timed = tokio::time::timeout(shared.config.idle_timeout, response.chunk());
    match or_cancel(&shared.cancel, timed).await? {
        Ok(Ok(chunk)) => Ok(chunk),
        Ok(Err(_)) if !has_route() => Err(Failure::retry(AppError::NoInternet)),
        Ok(Err(_)) => Err(Failure::retry(AppError::Incomplete)),
        Err(_) => Err(Failure::retry(AppError::NoResponse)),
    }
}

/// Reads body bytes into `head` until it holds `limit` bytes or the body ends.
async fn read_head(shared: &Shared, accepted: &mut Accepted, limit: usize) -> Result<(), Failure> {
    while !accepted.ended && accepted.head.len() < limit {
        match next_chunk(shared, &mut accepted.response).await? {
            Some(chunk) => accepted.head.extend_from_slice(&chunk),
            None => accepted.ended = true,
        }
    }
    Ok(())
}

async fn or_cancel<T>(
    cancel: &CancellationToken,
    future: impl std::future::Future<Output = T>,
) -> Result<T, AppError> {
    tokio::select! {
        biased;
        () = cancel.cancelled() => Err(AppError::Canceled),
        value = future => Ok(value),
    }
}

/// Runs file system work off the async threads.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> io::Result<T> + Send + 'static,
) -> Result<T, AppError> {
    match tokio::task::spawn_blocking(work).await {
        Ok(result) => result.map_err(|error| AppError::from_write(&error)),
        Err(_) => Err(AppError::CannotWrite),
    }
}

// ---------- Network errors ----------

fn request_failure(shared: &Shared, error: &reqwest::Error) -> Failure {
    if error.is_builder() {
        return AppError::InvalidUrl.into();
    }
    let mut unreachable = false;
    let mut dns_unavailable = false;
    let mut tls = false;
    each_io_error(error, &mut |io| {
        match io.kind() {
            io::ErrorKind::NetworkUnreachable | io::ErrorKind::NetworkDown => unreachable = true,
            // rustls reports bad certificates and failed handshakes this way.
            io::ErrorKind::InvalidData => tls = true,
            _ => {}
        }
        // The resolver itself could not be reached (WSATRY_AGAIN, EAI_AGAIN).
        dns_unavailable |= io.raw_os_error() == Some(11002)
            || io
                .to_string()
                .contains("Temporary failure in name resolution");
    });
    if tls && error.is_connect() {
        return AppError::Tls.into();
    }
    let offline = !has_route()
        || ((unreachable || dns_unavailable) && !shared.online.load(Ordering::Relaxed));
    let connecting = error.is_connect() || error.is_dns();
    Failure::retry(if connecting && offline {
        AppError::NoInternet
    } else {
        AppError::NoResponse
    })
}

/// Visits every I/O error in the chain, including those wrapped in another one.
fn each_io_error(error: &(dyn StdError + 'static), visit: &mut dyn FnMut(&io::Error)) {
    let mut current = Some(error);
    while let Some(error) = current {
        current = error.source();
        if let Some(io) = error.downcast_ref::<io::Error>() {
            visit(io);
            // `source` skips the wrapped error itself.
            if let Some(inner) = io.get_ref() {
                current = Some(inner);
            }
        }
    }
}

/// Whether the computer has a route to the internet. Connecting a UDP socket
/// only reads the routing table: nothing is sent, and both addresses are
/// reserved for documentation.
fn has_route() -> bool {
    let reaches = |local: &str, remote: &str| {
        UdpSocket::bind(local).is_ok_and(|socket| socket.connect(remote).is_ok())
    };
    reaches("0.0.0.0:0", "192.0.2.1:9") || reaches("[::]:0", "[2001:db8::1]:9")
}

// ---------- Response inspection ----------

fn is_web(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https") && url.has_host()
}

/// Header value as text. Servers send names as UTF-8 or Latin-1.
fn header_text(response: &Response, name: HeaderName) -> Option<String> {
    response
        .headers()
        .get(name)
        .map(|value| decode_header(value.as_bytes()))
}

fn decode_header(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(text) => text.to_owned(),
        Err(_) => bytes.iter().copied().map(char::from).collect(),
    }
}

fn media_type(response: &Response) -> String {
    header_text(response, CONTENT_TYPE)
        .and_then(|value| {
            value
                .split(';')
                .next()
                .map(|t| t.trim().to_ascii_lowercase())
        })
        .unwrap_or_default()
}

async fn is_html(shared: &Shared, accepted: &mut Accepted) -> Result<bool, Failure> {
    let attachment = header_text(&accepted.response, CONTENT_DISPOSITION).is_some_and(|value| {
        let kind = value.split(';').next().unwrap_or_default();
        kind.trim().eq_ignore_ascii_case("attachment")
    });
    if attachment {
        return Ok(false);
    }
    match media_type(&accepted.response).as_str() {
        "text/html" | "application/xhtml+xml" => Ok(true),
        "" | "application/octet-stream" | "binary/octet-stream" => loop {
            if let Some(html) = sniff_html(&accepted.head) {
                return Ok(html);
            }
            if accepted.ended || accepted.head.len() >= MAX_SNIFF {
                return Ok(false);
            }
            let limit = accepted.head.len() + 1;
            read_head(shared, accepted, limit).await?;
        },
        _ => Ok(false),
    }
}

/// `None` means more bytes are needed.
fn sniff_html(bytes: &[u8]) -> Option<bool> {
    let bytes = bytes.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(bytes);
    let text = bytes.trim_ascii_start();
    let mut undecided = false;
    for tag in [&b"<!doctype html"[..], b"<html"] {
        let length = tag.len().min(text.len());
        if text[..length].eq_ignore_ascii_case(&tag[..length]) {
            if length == tag.len() {
                return Some(true);
            }
            undecided = true;
        }
    }
    // A cut-off byte order mark also needs more bytes.
    if undecided || b"\xEF\xBB\xBF".starts_with(bytes) {
        None
    } else {
        Some(false)
    }
}

fn has_html_path(url: &Url) -> bool {
    let path = url.path().to_ascii_lowercase();
    [".html", ".htm", ".xhtml"]
        .iter()
        .any(|extension| path.ends_with(extension))
}

fn has_domain(url: &Url, domains: &[&str]) -> bool {
    url.host_str().is_some_and(|host| {
        domains.iter().any(|domain| {
            host.strip_suffix(domain)
                .is_some_and(|rest| rest.is_empty() || rest.ends_with('.'))
        })
    })
}

fn is_drive(url: &Url) -> bool {
    has_domain(
        url,
        &[
            "drive.google.com",
            "docs.google.com",
            "drive.usercontent.google.com",
        ],
    )
}

fn is_dropbox(url: &Url) -> bool {
    has_domain(url, &["dropbox.com", "dropboxusercontent.com"])
}

/// Drive and Dropbox can answer 200 with a page that asks for an account.
fn asks_for_sign_in(html: &str) -> bool {
    let html = html.to_lowercase();
    let title = html
        .split_once("<title")
        .and_then(|(_, rest)| rest.split_once("</title"))
        .map_or("", |(title, _)| title);
    ["sign in", "sign-in", "log in", "login"]
        .iter()
        .any(|text| title.contains(text))
        || ["you need access", "request access"]
            .iter()
            .any(|text| html.contains(text))
}

fn file_name(
    disposition: Option<&str>,
    content_type: Option<&str>,
    final_url: &Url,
    original: &Url,
) -> String {
    let mut original = original.clone();
    let mut final_url = final_url.clone();
    if is_drive(&original) {
        // Path parts such as "uc" and "view" are not file names.
        original.set_path("/");
        original.set_query(None);
        final_url = original.clone();
    } else if is_dropbox(&original) {
        // The shared link holds the name; the direct one ends in "file".
        final_url = original.clone();
    }
    naming::file_name_from(disposition, &final_url, &original, content_type)
}

// ---------- Files ----------

/// The `.part` file and the final name held for it. Dropping it removes both.
struct Target {
    file: Option<File>,
    part: PathBuf,
    reservation: Option<Reservation>,
    file_name: String,
}

impl Target {
    fn create(folder: &Path, names: &NameReserver, name: &str, id: u32) -> io::Result<Self> {
        let reservation = names.reserve(folder, name)?;
        let file_name = reservation.file_name().to_string();
        let (file, part) = create_part(folder, id)?;
        Ok(Self {
            file: Some(file),
            part,
            reservation: Some(reservation),
            file_name,
        })
    }

    /// Writes the buffer and returns it empty, ready for reuse. Always runs to
    /// the end, so the file is never in use when it has to be removed.
    async fn write(&mut self, mut buffer: Vec<u8>) -> Result<Vec<u8>, AppError> {
        let mut file = self.file.take().ok_or(AppError::CannotWrite)?;
        let (file, result, buffer) = tokio::task::spawn_blocking(move || {
            let result = file.write_all(&buffer);
            buffer.clear();
            (file, result, buffer)
        })
        .await
        .map_err(|_| AppError::CannotWrite)?;
        self.file = Some(file);
        result.map_err(|error| AppError::from_write(&error))?;
        Ok(buffer)
    }

    /// Moves the finished file onto its reserved name. When another program has
    /// taken that name, or holds the file for a moment, it reserves again.
    fn commit(mut self, folder: &Path, names: &NameReserver, name: &str) -> io::Result<String> {
        if let Some(file) = self.file.take() {
            file.sync_all()?;
        }
        let mut tries = 0;
        loop {
            let reservation = match self.reservation.take() {
                Some(reservation) => reservation,
                None => names.reserve(folder, name)?,
            };
            let file_name = reservation.file_name().to_string();
            match reservation.commit(&self.part) {
                Ok(()) => {
                    self.part = PathBuf::new();
                    return Ok(file_name);
                }
                Err(error) if tries < MAX_COMMIT_RETRIES && is_temporary(&error) => {
                    tries += 1;
                    std::thread::sleep(Duration::from_millis(50));
                }
                Err(error) => return Err(error),
            }
        }
    }
}

fn is_temporary(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::AlreadyExists | io::ErrorKind::PermissionDenied
    )
}

impl Drop for Target {
    fn drop(&mut self) {
        // Windows cannot remove an open file.
        self.file = None;
        if self.part.as_os_str().is_empty() {
            return;
        }
        // A virus scanner can hold a new file for a moment.
        for _ in 0..20 {
            match std::fs::remove_file(&self.part) {
                Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
                    std::thread::sleep(Duration::from_millis(50));
                }
                _ => return,
            }
        }
    }
}

fn create_part(folder: &Path, id: u32) -> io::Result<(File, PathBuf)> {
    loop {
        let random = std::hash::RandomState::new().build_hasher().finish();
        let path = folder.join(format!(".linkdownloader-{random:016x}-{id}.part"));
        match OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => return Ok((file, path)),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
    }
}

// ---------- Progress ----------

/// Limits progress events of one file across all its attempts.
struct Progress {
    id: u32,
    emit: Emit,
    interval: Duration,
    last: Option<Instant>,
}

impl Progress {
    fn update(&mut self, received: u64, total: Option<u64>) {
        if self.last.is_none_or(|last| last.elapsed() >= self.interval) {
            self.send(received, total);
        }
    }

    fn send(&mut self, received: u64, total: Option<u64>) {
        self.last = Some(Instant::now());
        (self.emit)(DownloadEvent::Progress {
            id: self.id,
            received,
            total,
        });
    }
}

#[cfg(test)]
#[path = "download/tests.rs"]
mod tests;
