//! App setup and the commands the frontend can call.

mod download;
mod error;
mod links;
mod naming;
mod settings;

use std::collections::HashSet;
use std::future::Future;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use tauri::ipc::{Channel, Response};
use tauri::{AppHandle, Manager, RunEvent, State};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_store::StoreExt;
use tokio_util::sync::CancellationToken;
use url::Url;

use download::{Config, DownloadEvent, DownloadItem};
use error::AppError;

const SETTINGS_FILE: &str = "settings.json";
const FOLDER_KEY: &str = "downloadFolder";
const MAX_ITEMS: usize = 200_000;
const MAX_URL_LENGTH: usize = 8192;
/// How long closing the app may wait for partial files to be removed.
const EXIT_WAIT: Duration = Duration::from_secs(5);

#[derive(Clone)]
struct ActiveRun {
    cancel: CancellationToken,
    /// Triggered when the run has ended and its partial files are gone.
    done: CancellationToken,
}

/// Allows one download run at a time.
#[derive(Clone, Default)]
struct Downloads(Arc<Mutex<Option<ActiveRun>>>);

impl Downloads {
    fn slot(&self) -> MutexGuard<'_, Option<ActiveRun>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Reserves the only run. It stays reserved until the guard is dropped.
    fn begin(&self, on_end: impl FnOnce() + Send + 'static) -> Result<RunGuard, AppError> {
        let mut slot = self.slot();
        if slot.is_some() {
            return Err(AppError::AlreadyRunning);
        }
        let run = ActiveRun {
            cancel: CancellationToken::new(),
            done: CancellationToken::new(),
        };
        *slot = Some(run.clone());
        Ok(RunGuard {
            downloads: self.clone(),
            run,
            on_end: Some(Box::new(on_end)),
        })
    }

    /// Cancels the current run and waits until it has cleaned up.
    async fn stop(&self) {
        let run = self.slot().clone();
        if let Some(run) = run {
            run.cancel.cancel();
            run.done.cancelled().await;
        }
    }
}

struct RunGuard {
    downloads: Downloads,
    run: ActiveRun,
    on_end: Option<Box<dyn FnOnce() + Send>>,
}

impl RunGuard {
    /// Runs the work in its own task, so a panic inside it still ends the run.
    async fn finish_after(self, work: impl Future<Output = ()> + Send + 'static) {
        if let Err(error) = tauri::async_runtime::spawn(work).await {
            eprintln!("The download run ended early: {error}");
        }
    }
}

impl Drop for RunGuard {
    fn drop(&mut self) {
        // The slot is free before anyone hears about the end, so a new run can
        // start right away.
        *self.downloads.slot() = None;
        if let Some(on_end) = self.on_end.take() {
            on_end();
        }
        self.run.done.cancel();
    }
}

/// Runs file work away from the threads that drive downloads and the window.
async fn blocking<T: Send + 'static>(
    failed: AppError,
    work: impl FnOnce() -> Result<T, AppError> + Send + 'static,
) -> Result<T, AppError> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .unwrap_or(Err(failed))
}

#[tauri::command]
async fn read_spreadsheet(path: String) -> Result<Response, AppError> {
    blocking(AppError::CannotRead, move || {
        settings::read_spreadsheet_file(&path)
    })
    .await
    .map(Response::new)
}

#[tauri::command]
async fn load_folder(app: AppHandle) -> Result<String, AppError> {
    blocking(AppError::Settings, move || {
        let stored = app
            .store(SETTINGS_FILE)
            .ok()
            .and_then(|store| store.get(FOLDER_KEY))
            .and_then(|value| value.as_str().map(str::to_owned))
            .filter(|folder| settings::full_path(folder).is_some());
        if let Some(folder) = stored {
            return Ok(folder);
        }
        app.path()
            .download_dir()
            .or_else(|_| app.path().home_dir())
            .map(|folder| folder.to_string_lossy().into_owned())
            .map_err(|_| AppError::Settings)
    })
    .await
}

#[tauri::command]
async fn save_folder(app: AppHandle, path: String, create: bool) -> Result<String, AppError> {
    blocking(AppError::Settings, move || {
        let folder = settings::check_folder(&path, create)?;
        let folder = folder.to_str().ok_or(AppError::InvalidFolder)?.to_owned();
        let store = app.store(SETTINGS_FILE).map_err(|_| AppError::Settings)?;
        store.set(FOLDER_KEY, folder.clone());
        store.save().map_err(|_| AppError::Settings)?;
        Ok(folder)
    })
    .await
}

/// Checks the list itself. A link that cannot be used gets an empty address, so
/// only that link is reported as failed and the others still download.
fn check_items(mut items: Vec<DownloadItem>) -> Result<Vec<DownloadItem>, AppError> {
    if items.is_empty() || items.len() > MAX_ITEMS {
        return Err(AppError::InvalidUrl);
    }
    let mut ids = HashSet::with_capacity(items.len());
    if !items.iter().all(|item| ids.insert(item.id)) {
        return Err(AppError::InvalidUrl);
    }
    for item in &mut items {
        if !is_web_link(&item.url) {
            item.url.clear();
        }
    }
    Ok(items)
}

fn is_web_link(text: &str) -> bool {
    text.len() <= MAX_URL_LENGTH
        && Url::parse(text)
            .is_ok_and(|url| matches!(url.scheme(), "http" | "https") && url.has_host())
}

#[tauri::command]
async fn start_downloads(
    downloads: State<'_, Downloads>,
    folder: String,
    items: Vec<DownloadItem>,
    on_event: Channel<DownloadEvent>,
) -> Result<(), AppError> {
    let items = check_items(items)?;
    let folder = blocking(AppError::CannotWrite, move || {
        settings::check_folder(&folder, false)
    })
    .await?;

    // Sending fails only when the window is gone; the run is then cancelled on exit.
    let finished = on_event.clone();
    let guard = downloads.begin(move || {
        let _ = finished.send(DownloadEvent::Finished);
    })?;
    let emit = Arc::new(move |event: DownloadEvent| {
        // The guard sends `finished`, after a new run is allowed.
        if !matches!(event, DownloadEvent::Finished) {
            let _ = on_event.send(event);
        }
    });
    let cancel = guard.run.cancel.clone();
    let work = download::run(folder, items, cancel, Config::default(), emit);
    tauri::async_runtime::spawn(guard.finish_after(work));
    Ok(())
}

#[tauri::command]
async fn stop_downloads(downloads: State<'_, Downloads>) -> Result<(), AppError> {
    downloads.stop().await;
    Ok(())
}

#[tauri::command]
async fn open_folder(app: AppHandle, path: String) -> Result<(), AppError> {
    blocking(AppError::CannotOpenFolder, move || {
        let folder = settings::full_path(&path).ok_or(AppError::InvalidFolder)?;
        if !folder.is_dir() {
            return Err(AppError::FolderMissing);
        }
        // The trailing separator makes sure Windows opens the folder `tools`
        // and never a program next to it called `tools.exe`.
        let folder = folder.join("");
        let folder = folder.to_str().ok_or(AppError::InvalidFolder)?;
        app.opener()
            .open_path(folder, None::<&str>)
            .map_err(|_| AppError::CannotOpenFolder)
    })
    .await
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        // Best effort: the running window stays usable if one of these fails.
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn run() {
    let app = tauri::Builder::default()
        // Must be the first plugin, so a second start ends before anything else runs.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .manage(Downloads::default())
        .invoke_handler(tauri::generate_handler![
            read_spreadsheet,
            load_folder,
            save_folder,
            start_downloads,
            stop_downloads,
            open_folder
        ])
        .build(tauri::generate_context!())
        .expect("the app could not start");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            let downloads = app.state::<Downloads>().inner().clone();
            tauri::async_runtime::block_on(async move {
                // On timeout the app closes anyway.
                let _ = tokio::time::timeout(EXIT_WAIT, downloads.stop()).await;
            });
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    fn item(id: u32, url: &str) -> DownloadItem {
        DownloadItem {
            id,
            url: url.to_owned(),
        }
    }

    #[test]
    fn rejects_empty_and_duplicate_lists() {
        assert!(check_items(Vec::new()).is_err());
        let twice = vec![item(1, "https://a.com/"), item(1, "https://b.com/")];
        assert!(check_items(twice).is_err());
    }

    #[test]
    fn one_bad_link_does_not_reject_the_list() {
        let long = format!("https://a.com/{}", "x".repeat(MAX_URL_LENGTH));
        let items = check_items(vec![
            item(1, "https://a.com/a.pdf"),
            item(2, "file:///etc/passwd"),
            item(3, "not a link"),
            item(4, &long),
        ])
        .unwrap();
        let urls: Vec<&str> = items.iter().map(|i| i.url.as_str()).collect();
        assert_eq!(urls, ["https://a.com/a.pdf", "", "", ""]);
    }

    #[tokio::test]
    async fn only_one_run_at_a_time() {
        let downloads = Downloads::default();
        let guard = downloads.begin(|| {}).unwrap();
        assert_eq!(downloads.begin(|| {}).err(), Some(AppError::AlreadyRunning));
        drop(guard);
        assert!(downloads.begin(|| {}).is_ok());
    }

    #[tokio::test]
    async fn stop_waits_for_cleanup() {
        let downloads = Downloads::default();
        downloads.stop().await;

        let guard = downloads.begin(|| {}).unwrap();
        let cancel = guard.run.cancel.clone();
        let cleaned = Arc::new(AtomicBool::new(false));
        let flag = cleaned.clone();
        tokio::spawn(guard.finish_after(async move {
            cancel.cancelled().await;
            tokio::time::sleep(Duration::from_millis(30)).await;
            flag.store(true, Ordering::SeqCst);
        }));
        downloads.stop().await;
        assert!(cleaned.load(Ordering::SeqCst));
        assert!(downloads.slot().is_none());
    }

    #[tokio::test]
    async fn a_new_run_can_start_when_finished_is_reported() {
        let downloads = Downloads::default();
        let free = Arc::new(AtomicBool::new(false));
        let (state, flag) = (downloads.clone(), free.clone());
        let guard = downloads
            .begin(move || flag.store(state.slot().is_none(), Ordering::SeqCst))
            .unwrap();
        // A panic must also end the run and report it.
        guard
            .finish_after(async { panic!("expected in this test") })
            .await;
        assert!(free.load(Ordering::SeqCst));
        assert!(downloads.begin(|| {}).is_ok());
    }
}
