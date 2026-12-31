use std::collections::HashSet;
use std::sync::Mutex;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use super::*;

/// What the handler gets for one request.
struct Request {
    path: String,
    headers: String,
    /// 1 for the first request to this path.
    attempt: usize,
}

struct Server {
    base: String,
    hits: Arc<Mutex<Vec<String>>>,
    peak: Arc<AtomicUsize>,
}

impl Server {
    /// Each connection handles one request, then closes.
    async fn start<F, R>(handler: F) -> Self
    where
        F: Fn(Request, TcpStream) -> R + Send + Sync + 'static,
        R: std::future::Future<Output = ()> + Send + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let hits = Arc::new(Mutex::new(Vec::new()));
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let server = Self {
            base,
            hits: hits.clone(),
            peak: peak.clone(),
        };
        let handler = Arc::new(handler);
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let (handler, hits) = (handler.clone(), hits.clone());
                let (active, peak) = (active.clone(), peak.clone());
                tokio::spawn(async move {
                    let mut head = Vec::new();
                    while !head.ends_with(b"\r\n\r\n") {
                        match stream.read_u8().await {
                            // A TLS handshake sent to this plain server.
                            Ok(0x16) => return raw(&mut stream, "HTTP/1.1 400 Bad\r\n\r\n").await,
                            Ok(byte) => head.push(byte),
                            Err(_) => return,
                        }
                    }
                    peak.fetch_max(active.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                    let headers = String::from_utf8(head).unwrap();
                    let path = headers.split(' ').nth(1).unwrap().to_string();
                    let attempt = {
                        let mut hits = hits.lock().unwrap();
                        hits.push(path.clone());
                        hits.iter().filter(|hit| **hit == path).count()
                    };
                    let request = Request {
                        path,
                        headers,
                        attempt,
                    };
                    handler(request, stream).await;
                    active.fetch_sub(1, Ordering::SeqCst);
                });
            }
        });
        server
    }

    fn items(&self, paths: &[&str]) -> Vec<DownloadItem> {
        (1..)
            .zip(paths)
            .map(|(id, path)| DownloadItem {
                id,
                url: format!("{}{path}", self.base),
            })
            .collect()
    }

    fn hits(&self, path: &str) -> usize {
        self.hits
            .lock()
            .unwrap()
            .iter()
            .filter(|p| *p == path)
            .count()
    }
}

async fn reply(stream: &mut TcpStream, status: &str, headers: &str, body: &[u8]) {
    let head = format!(
        "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\n{headers}\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes()).await;
    let _ = stream.write_all(body).await;
    let _ = stream.shutdown().await;
}

/// Sends a head and part of a body; the caller decides what happens next.
async fn raw(stream: &mut TcpStream, text: &str) {
    let _ = stream.write_all(text.as_bytes()).await;
}

const PDF: &str = "Content-Type: application/pdf\r\n";
const HTML: &str = "Content-Type: text/html; charset=utf-8\r\n";

fn config() -> Config {
    Config {
        connect_timeout: Duration::from_secs(2),
        idle_timeout: Duration::from_millis(300),
        retry_delays: vec![Duration::from_millis(10), Duration::from_millis(20)],
        max_retry_after: Duration::from_secs(60),
        progress_interval: Duration::from_millis(100),
    }
}

struct Outcome {
    folder: tempfile::TempDir,
    events: Vec<(Instant, DownloadEvent)>,
}

impl Outcome {
    /// Every file in the folder, sorted. Also proves that nothing was left behind.
    fn files(&self) -> Vec<String> {
        let mut names: Vec<_> = std::fs::read_dir(self.folder.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    fn content(&self, name: &str) -> Vec<u8> {
        std::fs::read(self.folder.path().join(name)).unwrap()
    }

    fn saved(&self, id: u32) -> String {
        self.events
            .iter()
            .find_map(|(_, event)| match event {
                DownloadEvent::Done {
                    id: i, file_name, ..
                } if *i == id => Some(file_name.clone()),
                _ => None,
            })
            .unwrap_or_else(|| panic!("{id} is not done: {:?}", self.error(id)))
    }

    fn error(&self, id: u32) -> Option<AppError> {
        self.events.iter().find_map(|(_, event)| match event {
            DownloadEvent::Failed { id: i, error } if *i == id => Some(error.clone()),
            _ => None,
        })
    }

    fn canceled(&self) -> usize {
        self.count(|event| matches!(event, DownloadEvent::Canceled { .. }))
    }

    fn count(&self, test: impl Fn(&DownloadEvent) -> bool) -> usize {
        self.events.iter().filter(|(_, event)| test(event)).count()
    }

    /// One result per item and a single `finished` at the end.
    fn check_events(&self, items: usize) {
        let results = self.count(|event| {
            matches!(
                event,
                DownloadEvent::Done { .. }
                    | DownloadEvent::Failed { .. }
                    | DownloadEvent::Canceled { .. }
            )
        });
        assert_eq!(results, items);
        assert_eq!(self.count(|e| matches!(e, DownloadEvent::Finished)), 1);
        assert!(matches!(
            self.events.last(),
            Some((_, DownloadEvent::Finished))
        ));
    }
}

async fn run_in(
    folder: tempfile::TempDir,
    items: Vec<DownloadItem>,
    config: Config,
    cancel: CancellationToken,
    hook: impl Fn(&DownloadEvent) + Send + Sync + 'static,
) -> Outcome {
    let count = items.len();
    let events = Arc::new(Mutex::new(Vec::new()));
    let log = events.clone();
    let emit: Emit = Arc::new(move |event| {
        log.lock().unwrap().push((Instant::now(), event.clone()));
        hook(&event);
    });
    run(folder.path().to_path_buf(), items, cancel, config, emit).await;
    let events = std::mem::take(&mut *events.lock().unwrap());
    let outcome = Outcome { folder, events };
    outcome.check_events(count);
    outcome
}

async fn run_with(items: Vec<DownloadItem>, config: Config) -> Outcome {
    let folder = tempfile::tempdir().unwrap();
    run_in(folder, items, config, CancellationToken::new(), |_| {}).await
}

#[tokio::test]
async fn saves_files_with_names_from_url_and_header() {
    let server = Server::start(|request, mut stream| async move {
        assert!(request.headers.to_lowercase().contains("accept-encoding: identity"));
        assert!(request.headers.contains("Mozilla/5.0"));
        match request.path.as_str() {
            "/a/report%202.pdf" => reply(&mut stream, "200 OK", PDF, b"one").await,
            "/get?id=1" => {
                let headers = "Content-Disposition: attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf\r\n";
                reply(&mut stream, "200 OK", headers, b"two").await;
            }
            _ => {
                let mut head = b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 5\r\nContent-Disposition: attachment; filename=\"caf\xE9.txt\"\r\n\r\n".to_vec();
                head.extend_from_slice(b"three");
                let _ = stream.write_all(&head).await;
            }
        }
    })
    .await;
    let items = server.items(&["/a/report%202.pdf", "/get?id=1", "/latin"]);
    let outcome = run_with(items, config()).await;
    assert_eq!(outcome.saved(1), "report 2.pdf");
    assert_eq!(outcome.saved(2), "résumé.pdf");
    assert_eq!(outcome.saved(3), "café.txt");
    assert_eq!(outcome.content("report 2.pdf"), b"one");
    assert_eq!(outcome.content("café.txt"), b"three");
    assert_eq!(outcome.files().len(), 3);
}

#[tokio::test]
async fn reports_http_errors_without_useless_retries() {
    let server = Server::start(|request, mut stream| async move {
        let status = match request.path.as_str() {
            "/404" => "404 Not Found",
            "/403" => "403 Forbidden",
            "/401" => "401 Unauthorized",
            "/410" => "410 Gone",
            _ => "500 Internal Server Error",
        };
        reply(&mut stream, status, HTML, b"<html>").await;
    })
    .await;
    let paths = ["/404", "/403", "/401", "/410", "/500"];
    let outcome = run_with(server.items(&paths), config()).await;
    assert_eq!(outcome.error(1), Some(AppError::NotFound));
    assert_eq!(outcome.error(2), Some(AppError::AccessDenied));
    assert_eq!(outcome.error(3), Some(AppError::NeedsSignIn));
    assert_eq!(outcome.error(4), Some(AppError::HttpStatus(410)));
    assert_eq!(outcome.error(5), Some(AppError::HttpStatus(500)));
    for path in &paths[..4] {
        assert_eq!(server.hits(path), 1, "{path}");
    }
    assert_eq!(server.hits("/500"), 3);
    assert!(outcome.files().is_empty());
}

#[tokio::test]
async fn follows_redirects_and_stops_loops() {
    let server = Server::start(|request, mut stream| async move {
        let location = match request.path.as_str() {
            "/start" => "/next",
            "/next" => "/files/final.pdf",
            "/loop" => "/loop",
            "/account" => "/login?next=x",
            "/scheme" => "file:///etc/passwd",
            "/login?next=x" => {
                return reply(&mut stream, "200 OK", HTML, b"<html>Password").await;
            }
            _ => return reply(&mut stream, "200 OK", PDF, b"pdf").await,
        };
        let headers = format!("Location: {location}\r\n");
        reply(&mut stream, "302 Found", &headers, b"").await;
    })
    .await;
    let items = server.items(&["/start", "/loop", "/account", "/scheme"]);
    let outcome = run_with(items, config()).await;
    assert_eq!(outcome.saved(1), "final.pdf");
    assert_eq!(outcome.error(2), Some(AppError::TooManyRedirects));
    assert_eq!(server.hits("/loop"), 11);
    assert_eq!(outcome.error(3), Some(AppError::NeedsSignIn));
    assert_eq!(outcome.error(4), Some(AppError::InvalidUrl));
    assert_eq!(outcome.files(), ["final.pdf"]);
}

#[tokio::test]
async fn times_out_when_no_data_arrives() {
    let server = Server::start(|request, mut stream| async move {
        if request.path == "/stall.pdf" {
            raw(
                &mut stream,
                "HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\npart",
            )
            .await;
        }
        tokio::time::sleep(Duration::from_secs(20)).await;
    })
    .await;
    let start = Instant::now();
    let items = server.items(&["/silent.pdf", "/stall.pdf"]);
    let outcome = run_with(items, config()).await;
    assert_eq!(outcome.error(1), Some(AppError::NoResponse));
    assert_eq!(outcome.error(2), Some(AppError::NoResponse));
    assert!(start.elapsed() < Duration::from_secs(5));
    assert!(outcome.files().is_empty());
}

#[tokio::test]
async fn slow_but_steady_download_is_not_a_timeout() {
    let server = Server::start(|_, mut stream| async move {
        raw(&mut stream, "HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n").await;
        for _ in 0..10 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            raw(&mut stream, "x").await;
        }
    })
    .await;
    let outcome = run_with(server.items(&["/slow.bin"]), config()).await;
    assert_eq!(outcome.content(&outcome.saved(1)), b"xxxxxxxxxx");
}

#[tokio::test]
async fn tells_web_pages_from_files() {
    let server = Server::start(|request, mut stream| async move {
        let page = b"\n <!DOCTYPE HTML><title>Hi</title>";
        let attachment = "Content-Type: text/html\r\nContent-Disposition: attachment; filename=\"export.html\"\r\n";
        let octet = "Content-Type: application/octet-stream\r\n";
        match request.path.as_str() {
            "/view.pdf" | "/page.html" => reply(&mut stream, "200 OK", HTML, page).await,
            "/untyped" => reply(&mut stream, "200 OK", "", page).await,
            "/octet.zip" => reply(&mut stream, "200 OK", octet, page).await,
            "/export" => reply(&mut stream, "200 OK", attachment, page).await,
            _ => reply(&mut stream, "200 OK", octet, b"PK\x03\x04").await,
        }
    })
    .await;
    let paths = [
        "/view.pdf",
        "/page.html",
        "/untyped",
        "/octet.zip",
        "/export",
        "/real.zip",
    ];
    let outcome = run_with(server.items(&paths), config()).await;
    assert_eq!(outcome.error(1), Some(AppError::WebPage));
    assert_eq!(outcome.saved(2), "page.html");
    assert_eq!(outcome.error(3), Some(AppError::WebPage));
    assert_eq!(outcome.error(4), Some(AppError::WebPage));
    assert_eq!(outcome.saved(5), "export.html");
    assert_eq!(outcome.saved(6), "real.zip");
    assert_eq!(outcome.content("real.zip"), b"PK\x03\x04");
    assert_eq!(outcome.files(), ["export.html", "page.html", "real.zip"]);
}

#[tokio::test]
async fn incomplete_and_empty_bodies() {
    let server = Server::start(|request, mut stream| async move {
        match request.path.as_str() {
            "/short.pdf" => {
                raw(
                    &mut stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\nshort",
                )
                .await;
            }
            "/zero.txt" => reply(&mut stream, "200 OK", "Content-Type: text/plain\r\n", b"").await,
            "/nothing.txt" => {
                raw(&mut stream, "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n").await
            }
            "/204" => raw(&mut stream, "HTTP/1.1 204 No Content\r\n\r\n").await,
            _ => {
                let head =
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: text/plain\r\n\r\n";
                raw(&mut stream, head).await;
                raw(&mut stream, "unknown length").await;
            }
        }
    })
    .await;
    let paths = [
        "/short.pdf",
        "/zero.txt",
        "/nothing.txt",
        "/204",
        "/unknown.txt",
    ];
    let outcome = run_with(server.items(&paths), config()).await;
    assert_eq!(outcome.error(1), Some(AppError::Incomplete));
    assert_eq!(server.hits("/short.pdf"), 3);
    assert_eq!(outcome.saved(2), "zero.txt");
    assert_eq!(outcome.error(3), Some(AppError::Incomplete));
    assert_eq!(outcome.error(4), Some(AppError::Incomplete));
    assert_eq!(outcome.content(&outcome.saved(5)), b"unknown length");
    let sizes_unknown = outcome.count(|event| {
        matches!(
            event,
            DownloadEvent::Progress {
                id: 5,
                received: 14,
                total: None
            }
        )
    });
    assert!(sizes_unknown > 0);
    assert_eq!(outcome.files(), ["unknown.txt", "zero.txt"]);
}

#[tokio::test]
async fn retries_after_server_errors_and_broken_bodies() {
    let server = Server::start(|request, mut stream| async move {
        match (request.path.as_str(), request.attempt) {
            ("/a.pdf", 1 | 2) => reply(&mut stream, "500 Oops", "", b"").await,
            ("/b.pdf", 1) => {
                raw(
                    &mut stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\ngo",
                )
                .await;
            }
            ("/c.pdf", 1) => {
                reply(&mut stream, "429 Slow down", "Retry-After: 1\r\n", b"").await;
            }
            _ => reply(&mut stream, "200 OK", PDF, b"good").await,
        }
    })
    .await;
    let start = Instant::now();
    let outcome = run_with(server.items(&["/a.pdf", "/b.pdf", "/c.pdf"]), config()).await;
    assert!(start.elapsed() >= Duration::from_secs(1));
    assert_eq!(server.hits("/a.pdf"), 3);
    assert_eq!(outcome.files(), ["a.pdf", "b.pdf", "c.pdf"]);
    assert_eq!(outcome.content("b.pdf"), b"good");
}

#[tokio::test]
async fn caps_retry_after() {
    let server = Server::start(|request, mut stream| async move {
        if request.attempt == 1 {
            reply(&mut stream, "429 Slow down", "Retry-After: 9999\r\n", b"").await;
        } else {
            reply(&mut stream, "200 OK", PDF, b"good").await;
        }
    })
    .await;
    let mut config = config();
    config.max_retry_after = Duration::from_millis(50);
    let start = Instant::now();
    let outcome = run_with(server.items(&["/a.pdf"]), config).await;
    assert_eq!(outcome.saved(1), "a.pdf");
    assert!(start.elapsed() < Duration::from_secs(5));
}

#[tokio::test]
async fn stop_keeps_finished_files_and_leaves_nothing_else() {
    let server = Server::start(|request, mut stream| async move {
        if request.path == "/done.pdf" {
            return reply(&mut stream, "200 OK", PDF, b"done").await;
        }
        raw(
            &mut stream,
            "HTTP/1.1 200 OK\r\nContent-Length: 900000000\r\n\r\n",
        )
        .await;
        let block = vec![7u8; 64 * 1024];
        while stream.write_all(&block).await.is_ok() {}
    })
    .await;
    let mut paths = vec!["/done.pdf"];
    paths.extend(["/big.bin"; 9]);
    let cancel = CancellationToken::new();
    let stop = cancel.clone();
    let stopped_at = Arc::new(Mutex::new(None));
    let stopped = stopped_at.clone();
    let hook = move |event: &DownloadEvent| {
        if matches!(event, DownloadEvent::Progress { received, .. } if *received > 3_000_000) {
            stopped.lock().unwrap().get_or_insert_with(Instant::now);
            stop.cancel();
        }
    };
    let folder = tempfile::tempdir().unwrap();
    let outcome = run_in(folder, server.items(&paths), config(), cancel, hook).await;
    let stopped_at = stopped_at.lock().unwrap().unwrap();
    assert!(stopped_at.elapsed() < Duration::from_secs(1));
    assert_eq!(outcome.canceled(), 9);
    assert_eq!(outcome.saved(1), "done.pdf");
    assert_eq!(outcome.files(), ["done.pdf"]);
}

#[tokio::test]
async fn stop_interrupts_waiting_for_headers_and_for_a_retry() {
    let server = Server::start(|request, mut stream| async move {
        if request.path == "/busy" {
            reply(&mut stream, "503 Busy", "Retry-After: 50\r\n", b"").await;
        } else {
            tokio::time::sleep(Duration::from_secs(50)).await;
        }
    })
    .await;
    let cancel = CancellationToken::new();
    let stop = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(200)).await;
        stop.cancel();
    });
    let mut config = config();
    config.idle_timeout = Duration::from_secs(30);
    let start = Instant::now();
    let folder = tempfile::tempdir().unwrap();
    let items = server.items(&["/busy", "/silent"]);
    let outcome = run_in(folder, items, config, cancel, |_| {}).await;
    assert!(start.elapsed() < Duration::from_secs(2));
    assert_eq!(outcome.canceled(), 2);
    assert!(outcome.files().is_empty());
}

#[tokio::test]
async fn failed_file_can_be_downloaded_in_a_second_run() {
    let server = Server::start(|request, mut stream| async move {
        if request.attempt <= 3 {
            reply(&mut stream, "500 Oops", "", b"").await;
        } else {
            reply(&mut stream, "200 OK", PDF, b"good").await;
        }
    })
    .await;
    let first = run_with(server.items(&["/a.pdf"]), config()).await;
    assert_eq!(first.error(1), Some(AppError::HttpStatus(500)));
    let items = server.items(&["/a.pdf"]);
    let second = run_in(
        first.folder,
        items,
        config(),
        CancellationToken::new(),
        |_| {},
    )
    .await;
    assert_eq!(second.saved(1), "a.pdf");
    assert_eq!(second.files(), ["a.pdf"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn numbers_twenty_files_with_one_name_three_at_a_time() {
    let server = Server::start(|request, mut stream| async move {
        tokio::time::sleep(Duration::from_millis(40)).await;
        reply(&mut stream, "200 OK", PDF, request.path.as_bytes()).await;
    })
    .await;
    let paths: Vec<_> = (1..=20).map(|n| format!("/{n}/invoice.pdf")).collect();
    let paths: Vec<_> = paths.iter().map(String::as_str).collect();
    let folder = tempfile::tempdir().unwrap();
    std::fs::write(folder.path().join("invoice.pdf"), "mine").unwrap();
    let items = server.items(&paths);
    let outcome = run_in(folder, items, config(), CancellationToken::new(), |_| {}).await;

    assert_eq!(outcome.content("invoice.pdf"), b"mine");
    let files: HashSet<_> = outcome.files().into_iter().collect();
    let mut expected: HashSet<_> = (1..=20).map(|n| format!("invoice ({n}).pdf")).collect();
    expected.insert("invoice.pdf".into());
    assert_eq!(files, expected);
    for (id, path) in (1..).zip(&paths) {
        assert_eq!(outcome.content(&outcome.saved(id)), path.as_bytes());
    }
    assert_eq!(server.peak.load(Ordering::SeqCst), MAX_PARALLEL);
}

/// Answers a TLS handshake with plain text. It then waits for the client to hang
/// up, because closing first on Windows can reset the connection and lose the text.
async fn not_a_tls_server() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("https://{}/a.pdf", listener.local_addr().unwrap());
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut buffer = [0; 4096];
                let _ = stream.read(&mut buffer).await;
                let _ = stream.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n").await;
                while matches!(stream.read(&mut buffer).await, Ok(n) if n > 0) {}
            });
        }
    });
    url
}

#[tokio::test]
async fn one_broken_link_does_not_affect_the_others() {
    let server = Server::start(|request, mut stream| async move {
        if request.path == "/bad.pdf" {
            return; // Closes the connection without an answer.
        }
        reply(&mut stream, "200 OK", PDF, b"ok").await;
    })
    .await;
    let mut items = server.items(&["/1.pdf", "/bad.pdf", "/3.pdf", "/4.pdf", "/5.pdf", "/6.pdf"]);
    items[3].url = "javascript:alert(1)".into();
    items[4].url = not_a_tls_server().await;
    let outcome = run_with(items, config()).await;
    assert_eq!(outcome.error(2), Some(AppError::NoResponse));
    assert_eq!(outcome.error(4), Some(AppError::InvalidUrl));
    assert_eq!(outcome.error(5), Some(AppError::Tls));
    assert_eq!(outcome.files(), ["1.pdf", "3.pdf", "6.pdf"]);
}

#[tokio::test]
async fn refused_connection_is_no_response() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/a.pdf", listener.local_addr().unwrap());
    drop(listener);
    let outcome = run_with(vec![DownloadItem { id: 1, url }], config()).await;
    let expected = if has_route() {
        AppError::NoResponse
    } else {
        AppError::NoInternet
    };
    assert_eq!(outcome.error(1), Some(expected));
}

#[tokio::test]
async fn a_panic_fails_only_its_own_file() {
    let server = Server::start(|_, mut stream| async move {
        reply(&mut stream, "200 OK", PDF, b"ok").await;
    })
    .await;
    let folder = tempfile::tempdir().unwrap();
    let hook = |event: &DownloadEvent| {
        assert!(
            !matches!(event, DownloadEvent::Progress { id: 2, .. }),
            "expected by this test"
        );
    };
    let items = server.items(&["/1.pdf", "/2.pdf", "/3.pdf"]);
    let outcome = run_in(folder, items, config(), CancellationToken::new(), hook).await;
    assert_eq!(outcome.error(2), Some(AppError::Incomplete));
    assert_eq!(outcome.files(), ["1.pdf", "3.pdf"]);
}

#[tokio::test]
async fn missing_folder_fails_each_file() {
    let server = Server::start(|_, mut stream| async move {
        reply(&mut stream, "200 OK", PDF, b"ok").await;
    })
    .await;
    let folder = tempfile::tempdir().unwrap();
    std::fs::remove_dir(folder.path()).unwrap();
    let items = server.items(&["/1.pdf", "/2.pdf"]);
    let outcome = run_in(folder, items, config(), CancellationToken::new(), |_| {}).await;
    assert_eq!(outcome.error(1), Some(AppError::CannotWrite));
    assert_eq!(outcome.error(2), Some(AppError::CannotWrite));
}

#[tokio::test]
async fn progress_is_limited_and_ends_with_the_full_size() {
    let server = Server::start(|_, mut stream| async move {
        raw(
            &mut stream,
            "HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n",
        )
        .await;
        for _ in 0..100 {
            raw(&mut stream, "0123456789").await;
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await;
    let outcome = run_with(server.items(&["/a.bin"]), config()).await;
    let progress: Vec<_> = outcome
        .events
        .iter()
        .filter_map(|(at, event)| match event {
            DownloadEvent::Progress {
                received, total, ..
            } => Some((*at, *received, *total)),
            _ => None,
        })
        .collect();
    assert!(progress.len() >= 3);
    // The last event is sent at once; all others keep their distance.
    for pair in progress[..progress.len() - 1].windows(2) {
        assert!(pair[1].0 - pair[0].0 >= Duration::from_millis(95));
        assert!(pair[1].1 > pair[0].1);
    }
    let last = progress.last().unwrap();
    assert_eq!((last.1, last.2), (1000, Some(1000)));
}

#[tokio::test]
async fn large_file_arrives_unchanged() {
    let body: Arc<Vec<u8>> = Arc::new((0..3_000_001u32).map(|n| (n % 251) as u8).collect());
    let served = body.clone();
    let server = Server::start(move |_, mut stream| {
        let body = served.clone();
        async move { reply(&mut stream, "200 OK", "", &body).await }
    })
    .await;
    let outcome = run_with(server.items(&["/big.bin"]), config()).await;
    assert!(outcome.content("big.bin") == *body);
}

#[test]
fn takes_another_name_when_the_reserved_one_was_used_meanwhile() {
    let folder = tempfile::tempdir().unwrap();
    let names = NameReserver::default();
    let mut target = Target::create(folder.path(), &names, "a.txt", 1).unwrap();
    target.file.as_mut().unwrap().write_all(b"new").unwrap();
    std::fs::write(folder.path().join("a.txt"), "other program").unwrap();
    let name = target.commit(folder.path(), &names, "a.txt").unwrap();
    assert_eq!(name, "a (1).txt");
    let read = |name| std::fs::read(folder.path().join(name)).unwrap();
    assert_eq!(read("a.txt"), b"other program");
    assert_eq!(read("a (1).txt"), b"new");
    assert_eq!(std::fs::read_dir(folder.path()).unwrap().count(), 2);
}

#[test]
fn drive_and_dropbox_names_skip_link_words() {
    let name = |original: &str, last: &str, disposition| {
        let url = |text| Url::parse(text).unwrap();
        file_name(
            disposition,
            Some("application/pdf"),
            &url(last),
            &url(original),
        )
    };
    let drive = "https://drive.google.com/uc?id=1AbCdefGhIjKl";
    let direct = "https://drive.usercontent.google.com/download?id=1AbCdefGhIjKl";
    assert_eq!(name(drive, direct, None), "file.pdf");
    let named = Some("attachment; filename=\"plan.pdf\"");
    assert_eq!(name(drive, direct, named), "plan.pdf");
    let dropbox = "https://www.dropbox.com/s/abc/report.pdf?dl=0";
    let content = "https://uc1.dl.dropboxusercontent.com/cd/0/get/xyz/file";
    assert_eq!(name(dropbox, content, None), "report.pdf");
}

#[test]
fn reads_retry_after() {
    assert_eq!(parse_retry_after(" 7 "), Some(Duration::from_secs(7)));
    let date = httpdate::fmt_http_date(SystemTime::now() + Duration::from_secs(30));
    let wait = parse_retry_after(&date).unwrap();
    assert!(wait > Duration::from_secs(27) && wait <= Duration::from_secs(30));
    assert_eq!(
        parse_retry_after("Wed, 21 Oct 2015 07:28:00 GMT"),
        Some(Duration::ZERO)
    );
    assert_eq!(parse_retry_after("soon"), None);
}

#[test]
fn sniffs_html() {
    assert_eq!(sniff_html(b"\xEF\xBB\xBF\r\n<!doctype HTML>"), Some(true));
    assert_eq!(sniff_html(b"<HTML lang=en>"), Some(true));
    assert_eq!(sniff_html(b"<!doc"), None);
    assert_eq!(sniff_html(b""), None);
    assert_eq!(sniff_html(b"%PDF-1.7"), Some(false));
    assert_eq!(sniff_html(b"<svg>"), Some(false));
}

#[test]
fn recognises_sign_in_text() {
    assert!(asks_for_sign_in("<title>Google Drive: Sign in</title>"));
    assert!(asks_for_sign_in("<h1>You need access</h1>"));
    assert!(!asks_for_sign_in(
        "<title>Quota exceeded</title><a href=x>Sign in</a>"
    ));
}

#[test]
fn events_match_the_frontend_types() {
    let json = |event| serde_json::to_value::<DownloadEvent>(event).unwrap();
    assert_eq!(
        json(DownloadEvent::Done {
            id: 1,
            file_name: "a".into(),
            received: 2
        }),
        serde_json::json!({ "type": "done", "id": 1, "fileName": "a", "received": 2 })
    );
    assert_eq!(
        json(DownloadEvent::Progress {
            id: 1,
            received: 2,
            total: None
        }),
        serde_json::json!({ "type": "progress", "id": 1, "received": 2, "total": null })
    );
    assert_eq!(
        json(DownloadEvent::Failed {
            id: 1,
            error: AppError::NotFound
        }),
        serde_json::json!({
            "type": "failed",
            "id": 1,
            "error": { "kind": "notFound", "message": "File not found (404)" }
        })
    );
    assert_eq!(
        json(DownloadEvent::Finished),
        serde_json::json!({ "type": "finished" })
    );
}
