/** Spreadsheet formats the app can read. Keep in step with settings.rs. */
export const SPREADSHEET_EXTENSIONS = [
  "xlsx", "xlsm", "xlsb", "xltx", "xltm", "xls", "xlt", "xla", "xlam",
  "csv", "tsv", "tab", "txt", "prn",
  "ods", "ots", "fods", "numbers",
  "xml", "html", "htm", "dbf", "slk", "dif", "et",
] as const;

export const UNSUPPORTED_FILE_MESSAGE = "This is not a spreadsheet file. Choose Excel, CSV, ODS or a similar file.";

export function isSpreadsheetPath(path: string): boolean {
  const match = /\.([^.\\/]+)$/.exec(path);
  const extension = match?.[1]?.toLowerCase();
  return SPREADSHEET_EXTENSIONS.some((known) => known === extension);
}
