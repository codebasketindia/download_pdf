//! File names: finding the original name, cleaning it for Windows, and numbering duplicates.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs::{self, Metadata, OpenOptions};
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

use percent_encoding::percent_decode_str;
use url::Url;

const FALLBACK: &str = "file";
/// In UTF-16 units. Windows allows 255 per name, so " (n)" always fits.
const MAX_UNITS: usize = 200;
const MAX_EXTENSION: usize = 10;

/// Picks the original file name of a response, cleaned and with an extension when one is known.
pub fn file_name_from(
    content_disposition: Option<&str>,
    final_url: &Url,
    original_url: &Url,
    content_type: Option<&str>,
) -> String {
    let mut name = content_disposition
        .and_then(name_from_disposition)
        .or_else(|| name_from_url(final_url))
        .or_else(|| name_from_url(original_url))
        .unwrap_or_else(|| FALLBACK.to_owned());

    // Dotfiles such as ".env" are complete names already.
    if split_extension(&name).1.is_empty() && !name.starts_with('.') {
        if let Some(extension) = content_type.and_then(extension_for) {
            name.push('.');
            name.push_str(extension);
        }
    }
    finish(name)
}

/// Turns any text into one safe Windows file name. Never returns an empty string.
pub fn sanitize(name: &str) -> String {
    finish(clean(name).unwrap_or_else(|| FALLBACK.to_owned()))
}

/// `invoice.pdf`, 2 -> `invoice (2).pdf`. Zero gives the name unchanged.
pub fn with_number(name: &str, n: u32) -> String {
    if n == 0 {
        return name.to_owned();
    }
    let (stem, extension) = split_extension(name);
    format!("{stem} ({n}){extension}")
}

// ---------------------------------------------------------------- name sources

fn name_from_disposition(header: &str) -> Option<String> {
    let params = disposition_params(header);
    let values = |wanted: &'static str| {
        params
            .iter()
            .filter(move |(key, _)| key.eq_ignore_ascii_case(wanted))
            .map(|(_, value)| value.as_str())
    };
    values("filename*")
        .filter_map(decode_extended)
        .find_map(|value| clean(&value))
        .or_else(|| {
            values("filename")
                .map(decode_plain)
                .find_map(|value| clean(&value))
        })
}

/// Splits a header into its `key=value` parameters, respecting quoted strings.
fn disposition_params(header: &str) -> Vec<(String, String)> {
    let mut params = Vec::new();
    let mut chars = header.chars().peekable();
    while chars.peek().is_some() {
        let mut key = String::new();
        let mut has_value = false;
        for c in chars.by_ref() {
            match c {
                ';' => break,
                '=' => {
                    has_value = true;
                    break;
                }
                _ => key.push(c),
            }
        }
        if !has_value {
            continue;
        }
        while chars.next_if(|c| c.is_whitespace()).is_some() {}

        let mut value = String::new();
        if chars.next_if_eq(&'"').is_some() {
            while let Some(c) = chars.next() {
                match c {
                    '"' => break,
                    // Some servers send raw Windows paths, so only real escapes are undone.
                    '\\' => value.push(chars.next_if(|n| matches!(n, '"' | '\\')).unwrap_or('\\')),
                    _ => value.push(c),
                }
            }
            for c in chars.by_ref() {
                if c == ';' {
                    break;
                }
            }
        } else {
            for c in chars.by_ref() {
                if c == ';' {
                    break;
                }
                value.push(c);
            }
            value.truncate(value.trim_end().len());
        }
        params.push((key.trim().to_owned(), value));
    }
    params
}

/// Decodes an RFC 5987 value: `charset'language'percent-encoded`.
fn decode_extended(value: &str) -> Option<String> {
    let mut parts = value.splitn(3, '\'');
    let charset = parts.next()?.trim();
    parts.next()?;
    let encoded = parts.next()?;
    if !has_valid_escapes(encoded) {
        return None;
    }
    let bytes: Vec<u8> = percent_decode_str(encoded).collect();
    match charset.to_ascii_lowercase().as_str() {
        "" | "utf-8" | "utf8" | "us-ascii" => String::from_utf8(bytes).ok(),
        "iso-8859-1" | "latin1" if encoded.is_ascii() => Some(latin1(&bytes)),
        _ => None,
    }
}

/// Plain `filename` values are sometimes percent-encoded, although they should not be.
fn decode_plain(value: &str) -> String {
    match percent_decode_str(value).decode_utf8() {
        Ok(decoded) => decoded.into_owned(),
        Err(_) => value.to_owned(),
    }
}

fn has_valid_escapes(text: &str) -> bool {
    text.split('%')
        .skip(1)
        .all(|rest| matches!(rest.as_bytes(), [a, b, ..] if a.is_ascii_hexdigit() && b.is_ascii_hexdigit()))
}

fn latin1(bytes: &[u8]) -> String {
    bytes.iter().map(|&b| char::from(b)).collect()
}

fn name_from_url(url: &Url) -> Option<String> {
    let segment = url.path_segments()?.rfind(|s| !s.is_empty())?;
    let bytes: Vec<u8> = percent_decode_str(segment).collect();
    clean(&String::from_utf8(bytes).unwrap_or_else(|e| latin1(e.as_bytes())))
}

// ---------------------------------------------------------------- cleaning

/// Replaces what Windows does not allow. `None` means that nothing usable is left.
fn clean(raw: &str) -> Option<String> {
    // Direction overrides can make "exe.pdf" out of "fdp.exe".
    let text: String = raw
        .chars()
        .filter(|c| !matches!(c, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}'))
        .collect();
    let name: String = last_path_component(&text)
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let name = name.trim_end_matches(['.', ' ']);
    (!name.trim().is_empty()).then(|| name.to_owned())
}

/// Real paths (`../../a`, `/etc/a`, `C:\docs\a`) are cut to their last part. Other text, such as
/// `AC/DC.mp3`, is kept whole.
fn last_path_component(text: &str) -> &str {
    let mut parts = text.split(['/', '\\']);
    let first = parts.next().unwrap_or_default();
    let Some(last) = parts.next_back() else {
        return text;
    };
    let has_drive = matches!(first.as_bytes(), [letter, b':'] if letter.is_ascii_alphabetic());
    let is_path =
        first.is_empty() || has_drive || text.split(['/', '\\']).any(|p| matches!(p, "." | ".."));
    if is_path {
        last
    } else {
        text
    }
}

fn finish(mut name: String) -> String {
    if is_reserved(&name) {
        name.insert(0, '_');
    }
    shorten(name)
}

/// Windows device names are reserved with any extension: `con`, `NUL.txt`, `COM1.tar.gz`.
fn is_reserved(name: &str) -> bool {
    let base = name.split('.').next().unwrap_or_default().trim();
    let base = base.to_ascii_uppercase();
    if matches!(
        base.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) {
        return true;
    }
    let port = base
        .strip_prefix("COM")
        .or_else(|| base.strip_prefix("LPT"));
    port.is_some_and(|port| {
        let mut chars = port.chars();
        matches!(
            (chars.next(), chars.next()),
            (Some('0'..='9' | '¹' | '²' | '³'), None)
        )
    })
}

fn shorten(name: String) -> String {
    if name.encode_utf16().count() <= MAX_UNITS {
        return name;
    }
    let (stem, extension) = split_extension(&name);
    let cut = cut_at(stem, MAX_UNITS - extension.len());
    let cut = cut.trim_end_matches(['.', ' ']);
    let cut = if cut.is_empty() { FALLBACK } else { cut };
    format!("{cut}{extension}")
}

/// The longest start of `text` within `max` UTF-16 units that does not separate a letter from its marks.
fn cut_at(text: &str, max: usize) -> &str {
    let mut units = 0;
    let mut hard_end = 0;
    let mut safe_end = 0;
    let mut previous = None;
    for (index, c) in text.char_indices() {
        if !joins(previous, c) {
            safe_end = index;
        }
        hard_end = index;
        units += c.len_utf16();
        if units > max {
            break;
        }
        previous = Some(c);
    }
    // Text made only of marks has no safe place to cut.
    &text[..if safe_end > 0 { safe_end } else { hard_end }]
}

fn joins(previous: Option<char>, c: char) -> bool {
    is_mark(c)
        || previous.is_some_and(|p| {
            p == '\u{200D}' || (is_indic(p) && matches!(u32::from(p) & 0x7F, 0x4D))
        })
}

fn is_indic(c: char) -> bool {
    matches!(c, '\u{0900}'..='\u{0D7F}')
}

fn is_mark(c: char) -> bool {
    if is_indic(c) {
        // These Unicode blocks share one layout: signs, vowel signs, virama, accents.
        return matches!(
            u32::from(c) & 0x7F,
            0x00..=0x03 | 0x3A..=0x3C | 0x3E..=0x4F | 0x51..=0x57 | 0x62..=0x63
        );
    }
    matches!(c,
        '\u{0300}'..='\u{036F}' | '\u{0483}'..='\u{0489}' | '\u{0591}'..='\u{05BD}'
        | '\u{064B}'..='\u{065F}' | '\u{0E31}' | '\u{0E34}'..='\u{0E3A}'
        | '\u{0E47}'..='\u{0E4E}' | '\u{1AB0}'..='\u{1AFF}' | '\u{1DC0}'..='\u{1DFF}'
        | '\u{200C}' | '\u{200D}' | '\u{20D0}'..='\u{20FF}' | '\u{3099}' | '\u{309A}'
        | '\u{FE00}'..='\u{FE0F}' | '\u{FE20}'..='\u{FE2F}' | '\u{1F3FB}'..='\u{1F3FF}')
}

// ---------------------------------------------------------------- extensions

/// Splits before the last dot, which stays with the extension. In "Report v1.2" and ".env" there
/// is no extension.
fn split_extension(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(dot) if dot > 0 && is_extension(&name[..dot], &name[dot + 1..]) => name.split_at(dot),
        _ => (name, ""),
    }
}

fn is_extension(stem: &str, text: &str) -> bool {
    if text.is_empty()
        || text.len() > MAX_EXTENSION
        || !text.bytes().all(|b| b.is_ascii_alphanumeric())
    {
        return false;
    }
    // Volumes of split archives: "backup.zip.001".
    let is_volume = || {
        text.len() == 3
            && text.starts_with('0')
            && stem.rsplit_once('.').is_some_and(|(_, e)| {
                ["7z", "zip", "rar"]
                    .iter()
                    .any(|a| e.eq_ignore_ascii_case(a))
            })
    };
    text.bytes().any(|b| b.is_ascii_alphabetic()) || is_volume()
}

fn extension_for(content_type: &str) -> Option<&'static str> {
    let mime = content_type.split(';').next()?.trim().to_ascii_lowercase();
    Some(match mime.as_str() {
        "application/pdf" | "application/x-pdf" => "pdf",
        "application/msword" => "doc",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => "docx",
        "application/vnd.ms-word.document.macroenabled.12" => "docm",
        "application/vnd.ms-excel" => "xls",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" => "xlsx",
        "application/vnd.ms-excel.sheet.macroenabled.12" => "xlsm",
        "application/vnd.ms-excel.sheet.binary.macroenabled.12" => "xlsb",
        "application/vnd.ms-powerpoint" => "ppt",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation" => "pptx",
        "application/vnd.openxmlformats-officedocument.presentationml.slideshow" => "ppsx",
        "application/vnd.oasis.opendocument.text" => "odt",
        "application/vnd.oasis.opendocument.spreadsheet" => "ods",
        "application/vnd.oasis.opendocument.presentation" => "odp",
        "application/rtf" | "text/rtf" => "rtf",
        "application/epub+zip" => "epub",
        "image/jpeg" | "image/jpg" | "image/pjpeg" => "jpg",
        "image/png" => "png",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/svg+xml" => "svg",
        "image/bmp" | "image/x-ms-bmp" => "bmp",
        "image/tiff" => "tiff",
        "image/heic" => "heic",
        "image/heif" => "heif",
        "image/avif" => "avif",
        "image/x-icon" | "image/vnd.microsoft.icon" => "ico",
        "image/vnd.adobe.photoshop" => "psd",
        "audio/mpeg" | "audio/mp3" => "mp3",
        "audio/mp4" | "audio/x-m4a" | "audio/m4a" => "m4a",
        "audio/wav" | "audio/x-wav" | "audio/wave" | "audio/vnd.wave" => "wav",
        "audio/ogg" => "ogg",
        "audio/opus" => "opus",
        "audio/aac" => "aac",
        "audio/flac" | "audio/x-flac" => "flac",
        "audio/webm" => "weba",
        "audio/amr" => "amr",
        "audio/x-ms-wma" => "wma",
        "video/mp4" => "mp4",
        "video/x-m4v" => "m4v",
        "video/quicktime" => "mov",
        "video/x-msvideo" | "video/avi" => "avi",
        "video/x-matroska" => "mkv",
        "video/webm" => "webm",
        "video/mpeg" => "mpeg",
        "video/x-ms-wmv" => "wmv",
        "video/x-flv" => "flv",
        "video/3gpp" => "3gp",
        "application/zip" | "application/x-zip-compressed" | "application/x-zip" => "zip",
        "application/vnd.rar" | "application/x-rar-compressed" | "application/x-rar" => "rar",
        "application/x-7z-compressed" => "7z",
        "application/gzip" | "application/x-gzip" => "gz",
        "application/x-tar" => "tar",
        "application/x-bzip2" => "bz2",
        "application/x-xz" => "xz",
        "application/zstd" => "zst",
        "text/plain" => "txt",
        "text/csv" | "application/csv" => "csv",
        "text/tab-separated-values" => "tsv",
        "text/markdown" => "md",
        "text/html" => "html",
        "application/xhtml+xml" => "xhtml",
        "text/calendar" => "ics",
        "text/vcard" | "text/x-vcard" => "vcf",
        "application/json" | "text/json" => "json",
        "application/xml" | "text/xml" => "xml",
        _ => return None,
    })
}

// ---------------------------------------------------------------- reservations

/// Hands out free file names. Use one per run: each folder is listed once, on first use.
#[derive(Default)]
pub struct NameReserver {
    folders: Arc<Mutex<HashMap<PathBuf, Folder>>>,
}

#[derive(Default)]
struct Folder {
    /// Lowercase names that exist or are reserved.
    taken: HashSet<String>,
    /// Numbering state for each lowercase original name.
    counters: HashMap<String, Counter>,
}

#[derive(Default)]
struct Counter {
    next: u32,
    /// Numbers given back by failed downloads; these are used first.
    freed: BTreeSet<u32>,
}

impl Folder {
    fn read(dir: &Path) -> io::Result<Self> {
        let mut folder = Self::default();
        for entry in fs::read_dir(dir)? {
            let name = entry?.file_name();
            folder.taken.insert(name.to_string_lossy().to_lowercase());
        }
        Ok(folder)
    }
}

fn lock(folders: &Mutex<HashMap<PathBuf, Folder>>) -> MutexGuard<'_, HashMap<PathBuf, Folder>> {
    folders.lock().unwrap_or_else(|e| e.into_inner())
}

impl NameReserver {
    /// Creates an empty file under the first free name: `a.pdf`, `a (1).pdf`, `a (2).pdf`...
    pub fn reserve(&self, dir: &Path, name: &str) -> io::Result<Reservation> {
        let name = sanitize(name);
        let key = name.to_lowercase();
        let mut folders = lock(&self.folders);
        if !folders.contains_key(dir) {
            folders.insert(dir.to_owned(), Folder::read(dir)?);
        }
        let Folder { taken, counters } = folders.entry(dir.to_owned()).or_default();
        let counter = counters.entry(key.clone()).or_default();
        loop {
            let number = counter.freed.pop_first().unwrap_or_else(|| {
                counter.next += 1;
                counter.next - 1
            });
            let file_name = with_number(&name, number);
            let lower = file_name.to_lowercase();
            if taken.contains(&lower) {
                continue;
            }
            let path = dir.join(&file_name);
            match create_empty(&path) {
                Ok(created) => {
                    taken.insert(lower);
                    return Ok(Reservation {
                        folders: Arc::clone(&self.folders),
                        dir: dir.to_owned(),
                        key,
                        number,
                        path,
                        file_name,
                        created,
                        committed: false,
                    });
                }
                Err(e) if is_taken(&e, &path) => {
                    taken.insert(lower);
                }
                Err(e) => {
                    counter.freed.insert(number);
                    return Err(e);
                }
            }
        }
    }
}

/// `create_new` is the final authority: it never opens a file that already exists.
fn create_empty(path: &Path) -> io::Result<Metadata> {
    OpenOptions::new().write(true).create_new(true).open(path)?;
    fs::symlink_metadata(path).inspect_err(|_| {
        // The file is new and empty, so it must not stay behind.
        let _ = fs::remove_file(path);
    })
}

/// Windows reports "permission denied" when a folder has the name.
fn is_taken(error: &io::Error, path: &Path) -> bool {
    error.kind() == ErrorKind::AlreadyExists
        || (error.kind() == ErrorKind::PermissionDenied && fs::symlink_metadata(path).is_ok())
}

/// A name held by an empty file. Dropping it without `commit` gives the name back.
pub struct Reservation {
    folders: Arc<Mutex<HashMap<PathBuf, Folder>>>,
    dir: PathBuf,
    key: String,
    number: u32,
    path: PathBuf,
    file_name: String,
    created: Metadata,
    committed: bool,
}

impl Reservation {
    #[cfg(test)]
    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn file_name(&self) -> &str {
        &self.file_name
    }

    /// Moves the finished download onto the reserved name. Fails with `AlreadyExists` when another
    /// program has used the name meanwhile; `part` is then left in place, so the caller can
    /// reserve another name.
    pub fn commit(mut self, part: &Path) -> io::Result<()> {
        match fs::symlink_metadata(&self.path) {
            Ok(current) if self.is_ours(&current) => {}
            Ok(_) => {
                return Err(io::Error::new(
                    ErrorKind::AlreadyExists,
                    "the reserved file was changed by another program",
                ))
            }
            // The empty file was deleted: take the name again, still without overwriting.
            Err(e) if e.kind() == ErrorKind::NotFound => self.created = create_empty(&self.path)?,
            Err(e) => return Err(e),
        }
        fs::rename(part, &self.path)?;
        self.committed = true;
        Ok(())
    }

    fn is_ours(&self, current: &Metadata) -> bool {
        current.is_file() && current.len() == 0 && same_file(&self.created, current)
    }
}

#[cfg(unix)]
fn same_file(a: &Metadata, b: &Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    (a.dev(), a.ino()) == (b.dev(), b.ino())
}

/// Compares creation times, with room for the coarse clocks of FAT drives and network folders.
#[cfg(not(unix))]
fn same_file(a: &Metadata, b: &Metadata) -> bool {
    let (Ok(a), Ok(b)) = (a.created(), b.created()) else {
        return true;
    };
    let difference = a.duration_since(b).unwrap_or_else(|e| e.duration());
    difference <= std::time::Duration::from_secs(2)
}

impl Drop for Reservation {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        let is_free = match fs::symlink_metadata(&self.path) {
            Ok(current) => self.is_ours(&current) && fs::remove_file(&self.path).is_ok(),
            Err(e) => e.kind() == ErrorKind::NotFound,
        };
        if !is_free {
            return;
        }
        if let Some(folder) = lock(&self.folders).get_mut(&self.dir) {
            folder.taken.remove(&self.file_name.to_lowercase());
            if let Some(counter) = folder.counters.get_mut(&self.key) {
                counter.freed.insert(self.number);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;
    use std::time::{Duration, Instant};
    use tempfile::tempdir;

    fn url(text: &str) -> Url {
        Url::parse(text).unwrap()
    }

    fn from_header(header: &str) -> String {
        let page = url("https://example.com/from-url.bin");
        file_name_from(Some(header), &page, &page, None)
    }

    fn from_url(text: &str) -> String {
        file_name_from(None, &url(text), &url("https://example.com/"), None)
    }

    fn with_type(name: &str, content_type: &str) -> String {
        let root = url("https://example.com/");
        let header = format!("attachment; filename=\"{name}\"");
        file_name_from(Some(&header), &root, &root, Some(content_type))
    }

    fn units(name: &str) -> usize {
        name.encode_utf16().count()
    }

    #[test]
    fn reads_both_disposition_forms() {
        for (header, expected) in [
            (r#"attachment; filename="invoice.pdf""#, "invoice.pdf"),
            ("attachment; filename=invoice.pdf", "invoice.pdf"),
            (
                "attachment; filename=my report.pdf ; size=3",
                "my report.pdf",
            ),
            ("ATTACHMENT; FileName = \"a.pdf\"", "a.pdf"),
            ("filename=a.pdf", "a.pdf"),
            (r#"attachment; filename="a;b=c.pdf"; size=1"#, "a;b=c.pdf"),
            (r#"attachment; filename="a \\ b.pdf""#, "a _ b.pdf"),
            (r#"attachment; filename="say \"hi\".pdf""#, "say _hi_.pdf"),
            (r#"attachment; filename="open.pdf"#, "open.pdf"),
            (
                "attachment; filename*=UTF-8''%E2%82%AC%20rates.pdf",
                "€ rates.pdf",
            ),
            (
                "attachment; filename=\"x.pdf\"; FILENAME*=utf-8'en'y%3Bz.pdf",
                "y;z.pdf",
            ),
            (
                "attachment; filename*=UTF-8''y.pdf; filename=x.pdf",
                "y.pdf",
            ),
            ("attachment; filename*=\"UTF-8''q.pdf\"", "q.pdf"),
            ("attachment; filename*=ISO-8859-1''%E9t%E9.pdf", "été.pdf"),
            ("attachment; filename=\"बिल.pdf\"", "बिल.pdf"),
            (
                "attachment; filename=\"my%20bill%20%E0%A4%AC.pdf\"",
                "my bill ब.pdf",
            ),
            ("attachment; filename=\"100%.pdf\"", "100%.pdf"),
            ("attachment; filename=\"caf%E9.pdf\"", "caf%E9.pdf"),
        ] {
            assert_eq!(from_header(header), expected, "{header}");
        }
    }

    #[test]
    fn skips_invalid_disposition_values() {
        for (header, expected) in [
            (
                "attachment; filename*=UTF-8''%FF%FE.pdf; filename=ok.pdf",
                "ok.pdf",
            ),
            (
                "attachment; filename*=UTF-8''%ZZ.pdf; filename=ok.pdf",
                "ok.pdf",
            ),
            (
                "attachment; filename*=koi8-r''a.pdf; filename=ok.pdf",
                "ok.pdf",
            ),
            ("attachment; filename*=plain.pdf; filename=ok.pdf", "ok.pdf"),
            ("attachment", "from-url.bin"),
            ("", "from-url.bin"),
            ("attachment; filename=\"\"", "from-url.bin"),
            ("attachment; filename=\"..\"", "from-url.bin"),
            ("attachment; filename=.", "from-url.bin"),
            ("attachment; filename=\"../..\"", "from-url.bin"),
            ("attachment; filename=\" . \"", "from-url.bin"),
        ] {
            assert_eq!(from_header(header), expected, "{header}");
        }
    }

    #[test]
    fn traversal_becomes_one_harmless_component() {
        for (header, expected) in [
            ("attachment; filename=\"../../evil.exe\"", "evil.exe"),
            ("attachment; filename=\"..\\..\\evil.exe\"", "evil.exe"),
            ("attachment; filename=\"/etc/passwd\"", "passwd"),
            (
                "attachment; filename=\"C:\\docs\\report.pdf\"",
                "report.pdf",
            ),
            (
                "attachment; filename*=UTF-8''..%2F..%2Fevil.exe",
                "evil.exe",
            ),
            ("attachment; filename=\"%2e%2e%5Cevil.exe\"", "evil.exe"),
            ("attachment; filename=\".\u{202E}./evil.exe\"", "evil.exe"),
            ("attachment; filename=\"AC/DC.mp3\"", "AC_DC.mp3"),
        ] {
            assert_eq!(from_header(header), expected, "{header}");
        }
        assert_eq!(from_url("https://e.com/x/..%2F..%2Fevil.exe"), "evil.exe");
        assert_eq!(sanitize("a.pdf:stream"), "a.pdf_stream");
    }

    #[test]
    fn falls_back_through_the_urls() {
        assert_eq!(
            from_url("https://e.com/a/My%20File.pdf?x=1#p"),
            "My File.pdf"
        );
        assert_eq!(from_url("https://e.com/a/b.pdf//"), "b.pdf");
        assert_eq!(
            from_url("https://e.com/%E0%A4%AC%E0%A4%BF%E0%A4%B2.pdf"),
            "बिल.pdf"
        );
        assert_eq!(from_url("https://e.com/%E9t%E9.pdf"), "été.pdf");
        assert_eq!(from_url("https://e.com/?file=a.pdf"), "file");
        let original = url("https://e.com/original.pdf");
        let root = url("https://cdn.e.com/");
        assert_eq!(file_name_from(None, &root, &original, None), "original.pdf");
        let blank = url("https://cdn.e.com/%20");
        assert_eq!(
            file_name_from(None, &blank, &original, None),
            "original.pdf"
        );
        assert_eq!(
            file_name_from(None, &root, &root, Some("application/pdf")),
            "file.pdf"
        );
    }

    #[test]
    fn adds_an_extension_only_when_missing() {
        for (name, content_type, expected) in [
            ("report", "application/pdf; charset=binary", "report.pdf"),
            ("report", "Application/PDF", "report.pdf"),
            ("Report v1.2", "application/pdf", "Report v1.2.pdf"),
            ("Mr. Smith", "text/plain", "Mr. Smith.txt"),
            ("report", "application/octet-stream", "report"),
            ("report", "what/ever", "report"),
            ("photo.JPEG", "image/png", "photo.JPEG"),
            ("get.php", "application/pdf", "get.php"),
            ("a.7z", "application/zip", "a.7z"),
            ("a.zip.001", "application/zip", "a.zip.001"),
            (".env", "text/plain", ".env"),
            ("report.", "application/pdf", "report.pdf"),
            ("NUL", "text/plain", "_NUL.txt"),
        ] {
            assert_eq!(with_type(name, content_type), expected, "{name}");
        }
    }

    #[test]
    fn replaces_what_windows_forbids() {
        assert_eq!(
            sanitize("a<b>c:d\"e/f\\g|h?i*j.pdf"),
            "a_b_c_d_e_f_g_h_i_j.pdf"
        );
        assert_eq!(sanitize("a\0b\nc\u{7f}.pdf"), "a_b_c_.pdf");
        assert_eq!(sanitize("a.pdf. . "), "a.pdf");
        assert_eq!(sanitize(""), "file");
        assert_eq!(sanitize(".."), "file");
        assert_eq!(
            sanitize(" - it's (ok) & #1, 100%.pdf"),
            " - it's (ok) & #1, 100%.pdf"
        );
        assert_eq!(sanitize("invoice\u{202E}fdp.exe"), "invoicefdp.exe");
        assert_eq!(sanitize("\u{2066}a\u{2069}.pdf"), "a.pdf");
        for name in [
            "कर्ज़ का बिल.pdf",
            "मराठी पावती क्र. १२.pdf",
            "क्\u{200D}ष.pdf",
            "請求書.pdf",
        ] {
            assert_eq!(sanitize(name), name);
        }
    }

    #[test]
    fn escapes_reserved_device_names() {
        for name in [
            "CON",
            "prn",
            "Aux.txt",
            "NUL.tar.gz",
            "COM0",
            "com1.pdf",
            "LPT9",
            "COM¹",
            "lpt³.txt",
            "CONIN$",
            "conout$.txt",
            "nul .txt",
        ] {
            let safe = sanitize(name);
            assert_eq!(safe, format!("_{name}"));
            assert_eq!(sanitize(&safe), safe);
        }
        for name in [
            "CONTRACT.pdf",
            "COM10",
            "COM",
            "com1x.pdf",
            "null.txt",
            "my con.txt",
        ] {
            assert_eq!(sanitize(name), name);
        }
    }

    #[test]
    fn shortens_long_names() {
        let long = sanitize(&format!("{}.pdf", "a".repeat(400)));
        assert_eq!(units(&long), 200);
        assert!(long.ends_with("a.pdf"));
        assert_eq!(sanitize(&long), long);
        assert!(units(&with_number(&long, u32::MAX)) <= 255);

        let emoji = sanitize(&format!("a{}.pdf", "😀".repeat(200)));
        assert_eq!(units(&emoji), 199);

        // "कि" is a letter and its vowel sign; "क्ष" is held together by a virama.
        for (cluster, size) in [("कि", 2), ("क्ष", 3), ("e\u{301}", 2)] {
            for lead in ["", "a", "ab"] {
                let name = sanitize(&format!("{lead}{}.pdf", cluster.repeat(300)));
                let body = name
                    .strip_suffix(".pdf")
                    .unwrap()
                    .strip_prefix(lead)
                    .unwrap();
                assert_eq!(body, cluster.repeat(units(body) / size));
                assert!(units(&name) <= 200 && units(&name) > 200 - size);
            }
        }
        assert_eq!(units(&sanitize(&"\u{301}".repeat(400))), 200);
        assert_eq!(sanitize(&format!("{}a.pdf", ".".repeat(400))), "file.pdf");
        let typed = with_type(&"b".repeat(400), "application/pdf");
        assert!(typed.ends_with("b.pdf") && units(&typed) == 200);
    }

    #[test]
    fn numbers_go_before_the_extension() {
        for (name, expected) in [
            ("invoice.pdf", "invoice (1).pdf"),
            ("archive.tar.gz", "archive.tar (1).gz"),
            (".env", ".env (1)"),
            ("README", "README (1)"),
            ("Report v1.2", "Report v1.2 (1)"),
        ] {
            assert_eq!(with_number(name, 1), expected);
        }
        assert_eq!(with_number("a.pdf", 0), "a.pdf");
    }

    fn finish_download(reservation: Reservation, dir: &Path, text: &str) -> io::Result<()> {
        let part = dir.join(format!("{}.part", reservation.file_name()));
        fs::write(&part, text).unwrap();
        reservation.commit(&part)
    }

    #[test]
    fn numbers_duplicates_and_keeps_existing_files() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("Invoice.PDF"), "old").unwrap();
        fs::create_dir(dir.path().join("invoice (2).pdf")).unwrap();
        let names = NameReserver::default();
        for expected in ["invoice (1).pdf", "invoice (3).pdf", "invoice (4).pdf"] {
            let reservation = names.reserve(dir.path(), "invoice.pdf").unwrap();
            assert_eq!(reservation.file_name(), expected);
            assert_eq!(reservation.path(), dir.path().join(expected));
            finish_download(reservation, dir.path(), expected).unwrap();
            assert_eq!(
                fs::read_to_string(dir.path().join(expected)).unwrap(),
                expected
            );
        }
        assert_eq!(
            fs::read_to_string(dir.path().join("Invoice.PDF")).unwrap(),
            "old"
        );
    }

    #[test]
    fn names_differing_only_in_case_are_the_same() {
        let dir = tempdir().unwrap();
        let names = NameReserver::default();
        let first = names.reserve(dir.path(), "A.pdf").unwrap();
        let second = names.reserve(dir.path(), "a.PDF").unwrap();
        assert_eq!(
            (first.file_name(), second.file_name()),
            ("A.pdf", "a (1).PDF")
        );
    }

    #[test]
    fn a_file_that_appears_later_is_not_overwritten() {
        let dir = tempdir().unwrap();
        let names = NameReserver::default();
        let _listed = names.reserve(dir.path(), "other.pdf").unwrap();
        fs::write(dir.path().join("a.pdf"), "theirs").unwrap();
        let reservation = names.reserve(dir.path(), "a.pdf").unwrap();
        assert_eq!(reservation.file_name(), "a (1).pdf");

        fs::write(reservation.path(), "theirs too").unwrap();
        let error = finish_download(reservation, dir.path(), "mine").unwrap_err();
        assert_eq!(error.kind(), ErrorKind::AlreadyExists);
        assert_eq!(
            fs::read_to_string(dir.path().join("a.pdf")).unwrap(),
            "theirs"
        );
        assert_eq!(
            fs::read_to_string(dir.path().join("a (1).pdf")).unwrap(),
            "theirs too"
        );
        assert!(dir.path().join("a (1).pdf.part").exists());
        assert_eq!(
            names.reserve(dir.path(), "a.pdf").unwrap().file_name(),
            "a (2).pdf"
        );
    }

    #[test]
    fn commit_works_when_the_empty_file_was_deleted() {
        let dir = tempdir().unwrap();
        let reservation = NameReserver::default()
            .reserve(dir.path(), "a.pdf")
            .unwrap();
        fs::remove_file(reservation.path()).unwrap();
        finish_download(reservation, dir.path(), "mine").unwrap();
        assert_eq!(
            fs::read_to_string(dir.path().join("a.pdf")).unwrap(),
            "mine"
        );
    }

    #[test]
    fn dropping_removes_only_an_empty_file() {
        let dir = tempdir().unwrap();
        let names = NameReserver::default();
        let first = names.reserve(dir.path(), "a.pdf").unwrap();
        let second = names.reserve(dir.path(), "a.pdf").unwrap();
        drop(first);
        assert!(!dir.path().join("a.pdf").exists());
        assert_eq!(
            names.reserve(dir.path(), "a.pdf").unwrap().file_name(),
            "a.pdf"
        );
        fs::write(second.path(), "data").unwrap();
        drop(second);
        assert_eq!(
            fs::read_to_string(dir.path().join("a (1).pdf")).unwrap(),
            "data"
        );
    }

    #[test]
    fn a_failed_commit_gives_the_name_back() {
        let dir = tempdir().unwrap();
        let reservation = NameReserver::default()
            .reserve(dir.path(), "a.pdf")
            .unwrap();
        assert!(reservation
            .commit(&dir.path().join("missing.part"))
            .is_err());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[test]
    fn other_errors_are_returned() {
        let dir = tempdir().unwrap();
        let names = NameReserver::default();
        let missing = dir.path().join("missing");
        let error = names.reserve(&missing, "a.pdf").err().unwrap();
        assert_eq!(error.kind(), ErrorKind::NotFound);
        fs::create_dir(&missing).unwrap();
        assert!(names
            .reserve(&missing, "../a.pdf")
            .unwrap()
            .path()
            .starts_with(&missing));
    }

    #[test]
    fn twenty_threads_get_twenty_files() {
        let dir = tempdir().unwrap();
        let names = Arc::new(NameReserver::default());
        let threads: Vec<_> = (0..20)
            .map(|i| {
                let (names, dir) = (Arc::clone(&names), dir.path().to_owned());
                thread::spawn(move || {
                    let reservation = names.reserve(&dir, "invoice.pdf").unwrap();
                    let part = dir.join(format!("{i}.part"));
                    fs::write(&part, i.to_string()).unwrap();
                    reservation.commit(&part).unwrap();
                })
            })
            .collect();
        threads.into_iter().for_each(|t| t.join().unwrap());

        let mut contents = HashSet::new();
        for n in 0..20 {
            let path = dir.path().join(with_number("invoice.pdf", n));
            contents.insert(fs::read_to_string(path).unwrap());
        }
        assert_eq!(contents.len(), 20);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 20);
    }

    #[test]
    fn ten_thousand_equal_names_stay_fast() {
        let dir = tempdir().unwrap();
        let names = NameReserver::default();
        let start = Instant::now();
        let all: Vec<_> = (0..10_000)
            .map(|_| names.reserve(dir.path(), "a.pdf").unwrap())
            .collect();
        assert_eq!(all[9_999].file_name(), "a (9999).pdf");
        drop(all);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
        assert!(start.elapsed() < Duration::from_secs(20));
    }
}
