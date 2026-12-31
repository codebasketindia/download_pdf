//! Checks for the download folder and the imported spreadsheet.

use std::fs::{self, File, OpenOptions};
use std::io::{self, ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::error::AppError;

const MAX_SPREADSHEET_BYTES: u64 = 200 * 1024 * 1024;

/// Spreadsheet formats the app can read. Keep in step with src/lib/formats.ts.
const SPREADSHEET_EXTENSIONS: [&str; 25] = [
    "xlsx", "xlsm", "xlsb", "xltx", "xltm", "xls", "xlt", "xla", "xlam", "csv", "tsv", "tab",
    "txt", "prn", "ods", "ots", "fods", "numbers", "xml", "html", "htm", "dbf", "slk", "dif", "et",
];

/// Accepts a full path to a folder the app can write to.
pub fn check_folder(path: &str, create: bool) -> Result<PathBuf, AppError> {
    let folder = full_path(path).ok_or(AppError::InvalidFolder)?;
    match fs::metadata(&folder) {
        Ok(info) if info.is_dir() => {}
        Ok(_) => return Err(AppError::InvalidFolder),
        Err(error) => match error.kind() {
            ErrorKind::NotFound if create => {
                fs::create_dir_all(&folder).map_err(|e| AppError::from_write(&e))?;
            }
            ErrorKind::NotFound => return Err(AppError::FolderMissing),
            // A parent in the path is a file, or the name is not allowed.
            ErrorKind::NotADirectory | ErrorKind::InvalidInput | ErrorKind::InvalidFilename => {
                return Err(AppError::InvalidFolder)
            }
            _ => return Err(AppError::CannotWrite),
        },
    }
    probe(&folder).map_err(|e| AppError::from_write(&e))?;
    Ok(folder)
}

/// Reads a spreadsheet file. The file is never changed.
pub fn read_spreadsheet_file(path: &str) -> Result<Vec<u8>, AppError> {
    let file_path = full_path(path).ok_or(AppError::UnsupportedFile)?;
    if !is_spreadsheet(&file_path) {
        return Err(AppError::UnsupportedFile);
    }
    // Checked before opening, because opening a pipe or device can block.
    let info = fs::metadata(&file_path).map_err(|e| read_error(&e))?;
    if !info.is_file() {
        return Err(AppError::UnsupportedFile);
    }
    let file = File::open(&file_path).map_err(|e| read_error(&e))?;
    read_limited(file, info.len(), MAX_SPREADSHEET_BYTES)
}

fn read_limited(source: impl Read, size: u64, limit: u64) -> Result<Vec<u8>, AppError> {
    if size > limit {
        return Err(AppError::FileTooLarge);
    }
    let mut bytes = Vec::with_capacity(usize::try_from(size).unwrap_or(0));
    source
        .take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| read_error(&e))?;
    if bytes.len() as u64 > limit {
        return Err(AppError::FileTooLarge);
    }
    Ok(bytes)
}

/// Trims the text and accepts it only as an absolute path.
pub(crate) fn full_path(path: &str) -> Option<PathBuf> {
    let path = path.trim();
    if path.is_empty() || path.contains('\0') {
        return None;
    }
    let path = PathBuf::from(path);
    path.is_absolute().then_some(path)
}

fn is_spreadsheet(path: &Path) -> bool {
    // Excel keeps a small `~$name.xlsx` lock file next to an open workbook.
    let is_lock_file = path
        .file_name()
        .is_some_and(|name| name.to_string_lossy().starts_with("~$"));
    let known_extension = path.extension().is_some_and(|extension| {
        SPREADSHEET_EXTENSIONS
            .iter()
            .any(|known| extension.eq_ignore_ascii_case(known))
    });
    known_extension && !is_lock_file
}

fn read_error(error: &io::Error) -> AppError {
    // ERROR_SHARING_VIOLATION and ERROR_LOCK_VIOLATION
    if cfg!(windows) && matches!(error.raw_os_error(), Some(32 | 33)) {
        AppError::FileLocked
    } else {
        AppError::CannotRead
    }
}

/// Creates and removes an empty file, to prove the folder is writable.
fn probe(folder: &Path) -> io::Result<()> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let time = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let name = format!(
        ".link-downloader-{}-{time}-{}.tmp",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    );
    let path = folder.join(name);
    drop(
        OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)?,
    );
    fs::remove_file(&path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(path: &Path) -> String {
        path.to_str().unwrap().to_owned()
    }

    #[test]
    fn accepts_a_writable_folder_and_leaves_it_empty() {
        let dir = tempfile::tempdir().unwrap();
        let padded = format!("  {}  ", text(dir.path()));
        assert_eq!(check_folder(&padded, false), Ok(dir.path().to_path_buf()));
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[test]
    fn creates_a_missing_folder_only_when_asked() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("a").join("b");
        assert_eq!(
            check_folder(&text(&missing), false),
            Err(AppError::FolderMissing)
        );
        assert!(!missing.exists());
        assert_eq!(check_folder(&text(&missing), true), Ok(missing.clone()));
        assert!(missing.is_dir());
    }

    #[test]
    fn rejects_paths_that_are_not_full_folder_paths() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("file");
        fs::write(&file, "x").unwrap();
        for path in ["", "   ", "Downloads", "../x", "/tmp/a\0b", &text(&file)] {
            assert_eq!(
                check_folder(path, true),
                Err(AppError::InvalidFolder),
                "{path:?}"
            );
        }
    }

    #[test]
    fn extensions_match_the_frontend_list() {
        let source = include_str!("../../src/lib/formats.ts");
        let list = source
            .split_once("SPREADSHEET_EXTENSIONS = [")
            .and_then(|(_, after)| after.split_once(']'))
            .unwrap()
            .0;
        let frontend: Vec<&str> = list.split('"').skip(1).step_by(2).collect();
        assert_eq!(frontend, SPREADSHEET_EXTENSIONS);
    }

    #[test]
    fn reads_every_supported_format() {
        let dir = tempfile::tempdir().unwrap();
        for extension in SPREADSHEET_EXTENSIONS {
            for name in [
                format!("lower.{extension}"),
                format!("UPPER.{}", extension.to_uppercase()),
            ] {
                let path = dir.path().join(&name);
                fs::write(&path, &name).unwrap();
                assert_eq!(read_spreadsheet_file(&text(&path)), Ok(name.into_bytes()));
            }
        }
    }

    #[test]
    fn rejects_other_files() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["a.pdf", "xlsx", "~$a.xlsx"] {
            let path = dir.path().join(name);
            fs::write(&path, "x").unwrap();
            assert_eq!(
                read_spreadsheet_file(&text(&path)),
                Err(AppError::UnsupportedFile),
                "{name}"
            );
        }
        let folder = dir.path().join("folder.xlsx");
        fs::create_dir(&folder).unwrap();
        assert_eq!(
            read_spreadsheet_file(&text(&folder)),
            Err(AppError::UnsupportedFile)
        );
        assert_eq!(
            read_spreadsheet_file(&text(&dir.path().join("missing.xlsx"))),
            Err(AppError::CannotRead)
        );
        assert_eq!(
            read_spreadsheet_file("a.xlsx"),
            Err(AppError::UnsupportedFile)
        );
    }

    #[test]
    fn rejects_files_that_are_too_large() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("big.xlsx");
        // A sparse file: it reports the size without using the disk space.
        File::create(&path)
            .unwrap()
            .set_len(MAX_SPREADSHEET_BYTES + 1)
            .unwrap();
        assert_eq!(
            read_spreadsheet_file(&text(&path)),
            Err(AppError::FileTooLarge)
        );
        // A file that grows while it is being read.
        assert_eq!(
            read_limited(&b"12345"[..], 2, 4),
            Err(AppError::FileTooLarge)
        );
        assert_eq!(read_limited(&b"1234"[..], 4, 4), Ok(b"1234".to_vec()));
    }
}
