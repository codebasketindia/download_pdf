//! Turns Google Drive and Dropbox share links into direct download links.

use url::Url;

/// Returns a direct download link for known share links, or the same link.
pub fn to_direct(url: &Url) -> Url {
    if !matches!(url.scheme(), "http" | "https") {
        return url.clone();
    }
    match host(url).as_str() {
        "drive.google.com" => drive_direct(url),
        "docs.google.com" => docs_direct(url),
        "dropbox.com" | "www.dropbox.com" | "m.dropbox.com" => dropbox_direct(url),
        _ => None,
    }
    .unwrap_or_else(|| url.clone())
}

/// True when a download ended on a sign-in page instead of a file.
pub fn is_sign_in_page(final_url: &Url) -> bool {
    const SIGN_IN_HOSTS: [&str; 5] = [
        "accounts.google.com",
        "login.microsoftonline.com",
        "login.live.com",
        "login.yahoo.com",
        "appleid.apple.com",
    ];
    const SIGN_IN_SUFFIXES: [&str; 3] = [".okta.com", ".auth0.com", ".onelogin.com"];
    const SIGN_IN_PATHS: [&str; 7] = [
        "login",
        "signin",
        "sign-in",
        "sign_in",
        "wp-login.php",
        "login.php",
        "login.aspx",
    ];

    let host = host(final_url);
    if SIGN_IN_HOSTS.contains(&host.as_str()) || SIGN_IN_SUFFIXES.iter().any(|s| host.ends_with(s))
    {
        return true;
    }
    // Only the last path part counts, so /login/manual.pdf is still a file.
    segments(final_url)
        .last()
        .is_some_and(|last| SIGN_IN_PATHS.contains(&last.to_ascii_lowercase().as_str()))
}

/// Reads the real download link from Google Drive's "cannot scan for viruses" page.
pub fn drive_confirm_url(html: &str, page: &Url) -> Option<Url> {
    if !is_google_download_host(page) {
        return None;
    }
    let tags = tags(html);
    let start = tags
        .iter()
        .position(|t| t.name == "form" && t.attr("id") == Some("download-form"))?;
    let mut url = page.join(tags[start].attr("action")?.trim()).ok()?;

    let inputs: Vec<(&str, &str)> = tags[start + 1..]
        .iter()
        .take_while(|t| t.name != "/form")
        .filter(|t| {
            t.name == "input"
                && t.attr("type")
                    .is_some_and(|v| v.eq_ignore_ascii_case("hidden"))
        })
        .filter_map(|t| Some((t.attr("name")?, t.attr("value").unwrap_or(""))))
        .collect();
    let kept: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(key, _)| !inputs.iter().any(|(name, _)| name == key))
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    set_query(
        &mut url,
        kept.iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .chain(inputs),
    );

    (url.scheme() == "https" && is_google_download_host(&url)).then_some(url)
}

fn host(url: &Url) -> String {
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    host.strip_suffix('.').unwrap_or(&host).to_owned()
}

fn is_google_download_host(url: &Url) -> bool {
    let host = host(url);
    host.ends_with(".google.com") || host.ends_with(".googleusercontent.com")
}

fn segments(url: &Url) -> Vec<&str> {
    url.path_segments()
        .map(|parts| parts.filter(|part| !part.is_empty()).collect())
        .unwrap_or_default()
}

/// Path parts without the account selector: `/u/0/` or `/a/example.com/`.
fn google_segments(url: &Url) -> Vec<&str> {
    let mut parts = segments(url);
    while let Some(at) = parts.iter().take(3).position(|p| *p == "u" || *p == "a") {
        if at + 1 >= parts.len() || (at == 1 && parts[0] == "file" && parts.get(2) == Some(&"d")) {
            break;
        }
        parts.drain(at..at + 2);
    }
    parts
}

fn query_value(url: &Url, name: &str) -> Option<String> {
    url.query_pairs()
        .find(|(key, value)| key == name && !value.is_empty())
        .map(|(_, value)| value.into_owned())
}

fn valid_id(id: &str) -> bool {
    id.len() >= 10
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn set_query<'a>(url: &mut Url, pairs: impl IntoIterator<Item = (&'a str, &'a str)>) {
    url.set_query(None);
    let mut query = url.query_pairs_mut();
    for (key, value) in pairs {
        query.append_pair(key, value);
    }
}

fn drive_direct(url: &Url) -> Option<Url> {
    let parts = google_segments(url);
    let id = match parts.as_slice() {
        ["file", "d", id, ..] => (*id).to_owned(),
        ["open"] | ["uc"] => query_value(url, "id")?,
        _ => return None,
    };
    if !valid_id(&id) {
        return None;
    }
    let mut direct = Url::parse("https://drive.usercontent.google.com/download").ok()?;
    let resource_key = query_value(url, "resourcekey");
    let mut pairs = vec![
        ("id", id.as_str()),
        ("export", "download"),
        ("confirm", "t"),
    ];
    if let Some(key) = &resource_key {
        pairs.push(("resourcekey", key));
    }
    set_query(&mut direct, pairs);
    Some(direct)
}

fn docs_direct(url: &Url) -> Option<Url> {
    let parts = google_segments(url);
    let [app, "d", id, rest @ ..] = parts.as_slice() else {
        // docs.google.com also serves the older /uc and /file/d/ Drive links.
        return drive_direct(url);
    };
    // Published pages (/d/e/...) have no export link and fail the id check.
    if !valid_id(id) || matches!(rest.first(), Some(&"export" | &"pub" | &"gviz")) {
        return None;
    }
    let (path, format) = match *app {
        "document" => ("export", "docx"),
        "spreadsheets" => ("export", "xlsx"),
        "presentation" => ("export/pptx", ""),
        _ => return drive_direct(url),
    };
    let mut direct = Url::parse(&format!("https://docs.google.com/{app}/d/{id}/{path}")).ok()?;
    let resource_key = query_value(url, "resourcekey");
    let mut pairs = Vec::new();
    if !format.is_empty() {
        pairs.push(("format", format));
    }
    if let Some(key) = &resource_key {
        pairs.push(("resourcekey", key));
    }
    if !pairs.is_empty() {
        set_query(&mut direct, pairs);
    }
    Some(direct)
}

fn dropbox_direct(url: &Url) -> Option<Url> {
    match segments(url).as_slice() {
        ["s" | "sh", _, ..] | ["scl", "fi" | "fo", _, ..] => {}
        _ => return None,
    }
    let kept: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(key, _)| key != "dl" && key != "raw")
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    let mut direct = url.clone();
    direct.set_fragment(None);
    set_query(
        &mut direct,
        kept.iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .chain([("dl", "1")]),
    );
    Some(direct)
}

struct Tag {
    /// Lower case; closing tags start with `/`.
    name: String,
    attrs: Vec<(String, String)>,
}

impl Tag {
    fn attr(&self, name: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    }
}

/// A small tag reader; enough for Google's generated form.
fn tags(html: &str) -> Vec<Tag> {
    let mut found = Vec::new();
    let mut rest = html;
    while let Some(open) = rest.find('<') {
        rest = &rest[open + 1..];
        let end = rest
            .find(|c: char| c.is_whitespace() || c == '>')
            .unwrap_or(rest.len());
        let name = rest[..end].trim_end_matches('/').to_ascii_lowercase();
        if !name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '/') {
            continue;
        }
        let (attrs, after) = attributes(&rest[end..]);
        rest = after;
        found.push(Tag { name, attrs });
    }
    found
}

fn attributes(mut text: &str) -> (Vec<(String, String)>, &str) {
    let mut attrs = Vec::new();
    loop {
        text = text.trim_start_matches(|c: char| c.is_whitespace() || c == '/');
        if text.is_empty() {
            return (attrs, text);
        }
        if let Some(after) = text.strip_prefix('>') {
            return (attrs, after);
        }
        // A stray leading `=` is skipped so the loop always moves forward.
        text = text.strip_prefix('=').unwrap_or(text);
        let end = text
            .find(|c: char| c.is_whitespace() || matches!(c, '=' | '>' | '/'))
            .unwrap_or(text.len());
        let name = text[..end].to_ascii_lowercase();
        text = text[end..].trim_start();
        let mut value = "";
        if let Some(after) = text.strip_prefix('=') {
            let after = after.trim_start();
            let quote = after.chars().next().filter(|c| matches!(c, '"' | '\''));
            if let Some(quote) = quote {
                let body = &after[1..];
                let close = body.find(quote).unwrap_or(body.len());
                value = &body[..close];
                text = body.get(close + 1..).unwrap_or("");
            } else {
                let close = after
                    .find(|c: char| c.is_whitespace() || c == '>')
                    .unwrap_or(after.len());
                value = &after[..close];
                text = &after[close..];
            }
        }
        if !name.is_empty() {
            attrs.push((name, unescape(value)));
        }
    }
}

fn unescape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        let decoded = rest
            .find(';')
            .filter(|end| *end <= 10)
            .and_then(|end| Some((entity(&rest[1..end])?, end)));
        if let Some((character, end)) = decoded {
            out.push(character);
            rest = &rest[end + 1..];
        } else {
            out.push('&');
            rest = &rest[1..];
        }
    }
    out.push_str(rest);
    out
}

fn entity(name: &str) -> Option<char> {
    match name {
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        _ => {
            let number = name.strip_prefix('#')?;
            let code = match number.strip_prefix(['x', 'X']) {
                Some(hex) => u32::from_str_radix(hex, 16).ok()?,
                None => number.parse().ok()?,
            };
            char::from_u32(code)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "1AbC_def-GhIjKlMnOpQrStUvWxYz01234";

    fn direct(url: &str) -> String {
        to_direct(&Url::parse(url).unwrap()).to_string()
    }

    fn signs_in(url: &str) -> bool {
        is_sign_in_page(&Url::parse(url).unwrap())
    }

    #[test]
    fn converts_google_drive_links() {
        let expected = format!(
            "https://drive.usercontent.google.com/download?id={ID}&export=download&confirm=t"
        );
        for link in [
            format!("https://drive.google.com/file/d/{ID}/view?usp=sharing"),
            format!("https://drive.google.com/file/d/{ID}"),
            format!("https://drive.google.com/file/u/0/d/{ID}/view"),
            format!("https://drive.google.com/a/example.com/file/d/{ID}/view"),
            format!("https://drive.google.com/open?id={ID}"),
            format!("https://drive.google.com/u/0/open?id={ID}"),
            format!("https://drive.google.com/uc?export=download&id={ID}"),
            format!("http://drive.google.com/u/1/uc?id={ID}&export=view"),
            format!("https://docs.google.com/uc?id={ID}"),
        ] {
            assert_eq!(direct(&link), expected, "{link}");
        }
        assert_eq!(
            direct(&format!(
                "https://drive.google.com/file/d/{ID}/view?resourcekey=0-abc&usp=sharing"
            )),
            format!("{expected}&resourcekey=0-abc")
        );
    }

    #[test]
    fn converts_google_docs_links() {
        assert_eq!(
            direct(&format!(
                "https://docs.google.com/document/d/{ID}/edit#heading=1"
            )),
            format!("https://docs.google.com/document/d/{ID}/export?format=docx")
        );
        assert_eq!(
            direct(&format!(
                "https://docs.google.com/spreadsheets/u/0/d/{ID}/edit?gid=0"
            )),
            format!("https://docs.google.com/spreadsheets/d/{ID}/export?format=xlsx")
        );
        assert_eq!(
            direct(&format!("https://docs.google.com/presentation/d/{ID}")),
            format!("https://docs.google.com/presentation/d/{ID}/export/pptx")
        );
    }

    #[test]
    fn converts_dropbox_links() {
        assert_eq!(
            direct("https://www.dropbox.com/s/abc123/report.pdf?dl=0"),
            "https://www.dropbox.com/s/abc123/report.pdf?dl=1"
        );
        assert_eq!(
            direct("https://www.dropbox.com/scl/fi/abc/a%20b.pdf?rlkey=k1&st=x&dl=0"),
            "https://www.dropbox.com/scl/fi/abc/a%20b.pdf?rlkey=k1&st=x&dl=1"
        );
        assert_eq!(
            direct("https://dropbox.com/scl/fo/abc/h?rlkey=k1&raw=1"),
            "https://dropbox.com/scl/fo/abc/h?rlkey=k1&dl=1"
        );
        assert_eq!(
            direct("https://www.dropbox.com/sh/abc/def"),
            "https://www.dropbox.com/sh/abc/def?dl=1"
        );
    }

    #[test]
    fn leaves_other_links_unchanged() {
        for link in [
            "https://example.com/file.pdf?dl=0".to_owned(),
            format!("https://drive.google.com.evil.com/file/d/{ID}/view"),
            format!("https://evil-drive.google.com.x.com/open?id={ID}"),
            format!("https://drive.google.com/drive/folders/{ID}"),
            "https://drive.google.com/open?id=../../x".to_owned(),
            format!("https://docs.google.com/spreadsheets/d/{ID}/export?format=csv"),
            "https://docs.google.com/document/d/e/2PACX-1vAbCdEfGhIjKl/pub".to_owned(),
            "https://www.dropbox.com/home/report.pdf".to_owned(),
            "https://notdropbox.com/s/abc/report.pdf?dl=0".to_owned(),
            "https://dl.dropboxusercontent.com/s/abc/report.pdf".to_owned(),
        ] {
            assert_eq!(direct(&link), link);
        }
    }

    #[test]
    fn detects_sign_in_pages() {
        for link in [
            "https://accounts.google.com/v3/signin/identifier?continue=x",
            "https://login.microsoftonline.com/common/oauth2/authorize",
            "https://login.live.com/login.srf",
            "https://www.dropbox.com/login?cont=x",
            "https://company.okta.com/app/x",
            "https://example.com/account/Login/",
            "https://example.com/wp-login.php?redirect_to=x",
        ] {
            assert!(signs_in(link), "{link}");
        }
        for link in [
            "https://example.com/login/manual.pdf",
            "https://example.com/files/login-guide.pdf",
            "https://accounts.google.com.example.org/file.pdf",
            "https://drive.google.com/file",
            "https://example.com/",
        ] {
            assert!(!signs_in(link), "{link}");
        }
    }

    #[test]
    fn reads_the_drive_confirm_form() {
        let page = Url::parse("https://drive.usercontent.google.com/download?id=x").unwrap();
        let html = r#"<!DOCTYPE html><p>1 < 2 é</p>
            <form id="download-form" action="https://drive.usercontent.google.com/download?a=1&amp;id=old" method="get">
            <input type="submit" id="uc-download-link" value="Download anyway"/>
            <input type="hidden" name="id" value="abc&#39;1"><input type=hidden name=confirm value=t>
            <input type='hidden' name='uuid' value='12-34'/></form>
            <input type="hidden" name="other" value="no">"#;
        assert_eq!(
            drive_confirm_url(html, &page).unwrap().as_str(),
            "https://drive.usercontent.google.com/download?a=1&id=abc%271&confirm=t&uuid=12-34"
        );
        let relative = r#"<form action="/uc?x=1" id="download-form"></form>"#;
        assert_eq!(
            drive_confirm_url(relative, &page).unwrap().as_str(),
            "https://drive.usercontent.google.com/uc?x=1"
        );
    }

    #[test]
    fn rejects_unsafe_confirm_forms() {
        let page = Url::parse("https://drive.google.com/uc?id=x").unwrap();
        let form = |action: &str| format!(r#"<form id="download-form" action="{action}"></form>"#);
        for action in [
            "https://evil.com/x",
            "http://drive.google.com/x",
            "https://drive.google.com.evil.com/x",
            "https://evilgoogle.com/x",
            "javascript:alert(1)",
        ] {
            assert_eq!(drive_confirm_url(&form(action), &page), None, "{action}");
        }
        assert_eq!(drive_confirm_url("<form id=other action=/x>", &page), None);
        assert!(drive_confirm_url("<form id=\"download-form\" action=\"é", &page).is_some());
        let other = Url::parse("https://example.com/").unwrap();
        assert_eq!(
            drive_confirm_url(&form("https://drive.google.com/x"), &other),
            None
        );
    }
}
