//! Typed errors and the short messages shown to the user.

use serde::ser::SerializeStruct;
use serde::{Serialize, Serializer};

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum AppError {
    #[error("File not found (404)")]
    NotFound,
    #[error("Access denied (403)")]
    AccessDenied,
    #[error("This link needs sign-in")]
    NeedsSignIn,
    #[error("Link opens a web page, not a file")]
    WebPage,
    #[error("Server error ({0})")]
    HttpStatus(u16),
    #[error("Too many redirects")]
    TooManyRedirects,
    #[error("No response from server")]
    NoResponse,
    #[error("No internet connection")]
    NoInternet,
    #[error("Secure connection failed")]
    Tls,
    #[error("Download was incomplete")]
    Incomplete,
    #[error("Link is not valid")]
    InvalidUrl,
    #[error("Not enough disk space")]
    DiskFull,
    #[error("Cannot write to this folder")]
    CannotWrite,
    #[error("Choose a full folder path")]
    InvalidFolder,
    #[error("This folder does not exist")]
    FolderMissing,
    #[error("This is not a spreadsheet file. Choose Excel, CSV, ODS or a similar file.")]
    UnsupportedFile,
    #[error("This file is open in another program. Close it and try again.")]
    FileLocked,
    #[error("Cannot read this file")]
    CannotRead,
    #[error("This file is too large")]
    FileTooLarge,
    #[error("A download is already running")]
    AlreadyRunning,
    #[error("Cannot save settings")]
    Settings,
    #[error("Cannot open this folder")]
    CannotOpenFolder,
    /// Internal: the user pressed Stop. Reported as a `canceled` event.
    #[error("Stopped")]
    Canceled,
}

impl AppError {
    /// Stable identifier for the frontend.
    pub fn kind(&self) -> &'static str {
        match self {
            Self::NotFound => "notFound",
            Self::AccessDenied => "accessDenied",
            Self::NeedsSignIn => "needsSignIn",
            Self::WebPage => "webPage",
            Self::HttpStatus(_) => "httpStatus",
            Self::TooManyRedirects => "tooManyRedirects",
            Self::NoResponse => "noResponse",
            Self::NoInternet => "noInternet",
            Self::Tls => "tls",
            Self::Incomplete => "incomplete",
            Self::InvalidUrl => "invalidUrl",
            Self::DiskFull => "diskFull",
            Self::CannotWrite => "cannotWrite",
            Self::InvalidFolder => "invalidFolder",
            Self::FolderMissing => "folderMissing",
            Self::UnsupportedFile => "unsupportedFile",
            Self::FileLocked => "fileLocked",
            Self::CannotRead => "cannotRead",
            Self::FileTooLarge => "fileTooLarge",
            Self::AlreadyRunning => "alreadyRunning",
            Self::Settings => "settings",
            Self::CannotOpenFolder => "cannotOpenFolder",
            Self::Canceled => "canceled",
        }
    }

    /// Maps an I/O error raised while writing into the download folder.
    pub fn from_write(error: &std::io::Error) -> Self {
        match error.kind() {
            std::io::ErrorKind::StorageFull | std::io::ErrorKind::QuotaExceeded => Self::DiskFull,
            _ => Self::CannotWrite,
        }
    }
}

impl Serialize for AppError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut state = serializer.serialize_struct("AppError", 2)?;
        state.serialize_field("kind", self.kind())?;
        state.serialize_field("message", &self.to_string())?;
        state.end()
    }
}
