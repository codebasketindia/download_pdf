# Link Downloader

A Windows desktop app that downloads every file linked in a spreadsheet.

1. Import a spreadsheet with the button, or drop it on the window.
2. The app checks every cell of every sheet and lists the links it finds: plain text, embedded hyperlinks and `HYPERLINK()` formulas.
3. Choose **Download all**. Every file goes into one folder and keeps its original name. If the name is taken, a number is added: `invoice.pdf`, `invoice (1).pdf`.

Stop, Retry failed and Open folder are on the same page. The gear icon opens Settings, where you choose the download folder.

## Supported files

| Type | Extensions |
| --- | --- |
| Excel | `.xlsx` `.xlsm` `.xlsb` `.xltx` `.xltm` `.xls` `.xlt` `.xla` `.xlam` |
| Text | `.csv` `.tsv` `.tab` `.txt` `.prn` |
| OpenDocument | `.ods` `.ots` `.fods` |
| Other | `.numbers` `.xml` `.html` `.htm` `.dbf` `.slk` `.dif` `.et` |

The spreadsheet is only read, never changed. Password-protected files cannot be opened.

## Set up

Install these on Windows 10 or 11:

- [Node.js](https://nodejs.org) 22 or later
- [Rust](https://rustup.rs), stable, with the MSVC toolchain
- [Visual Studio Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) with the **Desktop development with C++** workload
- [WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/), already part of Windows 11 and current Windows 10

Then, in the project folder:

```
npm ci
```

## Run

```
npm run tauri dev
```

## Test

```
npm run typecheck
npm test
npm run build
cd src-tauri
cargo clippy --all-targets -- -D warnings
cargo test
```

`npm run build` comes before the Rust commands because Tauri needs the `dist` folder.

`node e2e/visual.cjs <folder>` is an optional check that saves screenshots of every state, using a fake backend. It needs [Playwright](https://playwright.dev) with Chromium, which is not a project dependency.

## Build the installer

```
npm run tauri build
```

The installer is written to `src-tauri\target\release\bundle\nsis\`. The GitHub workflow in `.github/workflows/build.yml` runs all tests on Windows and offers the same installer as an artifact.

The installer is not signed, so Windows SmartScreen may warn about an unknown publisher. Choose **More info**, then **Run anyway**, only if you built the installer yourself or trust its source. To remove the warning, sign it with a code signing certificate.

## Privacy

- There are no accounts, analytics or telemetry. The app contacts only the links in your file and the addresses they redirect to.
- There is no database. The link list and download status stay in memory and are gone when the app closes.
- The download folder path is the only saved setting.
- Downloaded files are never opened or run by the app.

## Assumptions

- A URL that appears in several cells is downloaded once.
- Links that need a sign-in, or that open a web page, are reported as failed.
- A changed download folder applies to the next run, not to one in progress.
- Import is not possible while files are downloading.
- Links in formulas are found only when the URL is written in the formula, not when it is built from other cells.
