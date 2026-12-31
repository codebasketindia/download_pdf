import type { CellObject, WorkBook, WorkSheet } from "xlsx";
import type { CellRef, ColumnInfo, ParsedLink, ParsedWorkbook, SheetInfo } from "../state/types";

const URL_PATTERN = /https?:\/\/[^\s<>"“”«»`|\u200b-\u200f\u2060\ufeff]+/gi;
/** "a.pdf,https://…" is two URLs, "?next=https://…" is one. */
const JOINED_URLS = /[,;]+(?=https?:\/\/)/i;
const TRAILING_PUNCTUATION = /[.,;:!?'’‘…،。，、；：！？।]$/;
const CLOSING_BRACKETS: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{" };

function count(text: string, char: string): number {
  return text.split(char).length - 1;
}

function trimUrlEnd(url: string): string {
  let result = url;
  for (;;) {
    const last = result.slice(-1);
    const opening = CLOSING_BRACKETS[last];
    const unbalanced = opening !== undefined && count(result, last) > count(result, opening);
    if (!unbalanced && !TRAILING_PUNCTUATION.test(result)) return result;
    result = result.slice(0, -1);
  }
}

/** Returns the clean URL, or null when it is not a usable web address. */
function cleanUrl(raw: string): string | null {
  const url = trimUrlEnd(raw.trim().replace(/&(?:amp|#38);/gi, "&"));
  if (!/^https?:\/\/[^/?#]/i.test(url)) return null;
  return URL.canParse(url) ? url : null;
}

/** URLs that lead to the same request share one key, such as "https://a.com" and "https://a.com/". */
function urlKey(url: string): string {
  return new URL(url).href;
}

function addUnique(urls: Map<string, string>, url: string | null): void {
  if (url === null) return;
  const key = urlKey(url);
  if (!urls.has(key)) urls.set(key, url);
}

/** Finds the distinct http and https URLs in a text, in order. */
export function findUrls(text: string): string[] {
  const urls = new Map<string, string>();
  for (const match of text.match(URL_PATTERN) ?? []) {
    for (const part of match.split(JOINED_URLS)) addUnique(urls, cleanUrl(part));
  }
  return [...urls.values()];
}

/** Guesses a file name from the last part of the URL path. */
export function nameFromUrl(url: string): string {
  if (!URL.canParse(url)) return "file";
  const last = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "";
  let name = last;
  try {
    name = decodeURIComponent(last);
  } catch {
    // Not valid percent-encoded UTF-8: show it as written.
  }
  return name.split(/[\\/]/).pop()?.trim() || "file";
}

/** Literal first arguments of every HYPERLINK() call in a formula. */
function formulaUrls(formula: string): string[] {
  if (!/HYPERLINK/i.test(formula)) return [];
  const urls: string[] = [];
  // String literals are consumed whole, so HYPERLINK inside a string is not a call.
  const token = /(?<![\w.])HYPERLINK\s*\(\s*"((?:[^"]|"")*)"\s*(?=[,;)])|"(?:[^"]|"")*"|'(?:[^']|'')*'/gi;
  for (const match of formula.matchAll(token)) {
    if (match[1] !== undefined) urls.push(match[1].replace(/""/g, '"'));
  }
  return urls;
}

function cellText(cell: CellObject): string {
  if (cell.v === undefined || cell.v === null) return "";
  return String(typeof cell.v === "string" ? cell.v : (cell.w ?? cell.v));
}

/** Excel shortens long display text: "https://a.com/lon…" stands for the link target. */
function isShortened(url: string, text: string, target: string): boolean {
  const end = text.indexOf(url) + url.length;
  return /^(?:…|\.\.\.)/.test(text.slice(end)) && target !== url && target.startsWith(url);
}

function cellUrls(cell: CellObject): string[] {
  const text = typeof cell.v === "string" ? cell.v : "";
  const target = cell.l?.Target ? cleanUrl(cell.l.Target) : null;
  const fromFormula = cell.f ? formulaUrls(cell.f).map(cleanUrl) : [];
  const fromText = text.includes("://") ? findUrls(text) : [];
  if (target === null && fromFormula.length === 0) return fromText;

  const hidden = [target, ...fromFormula].filter((url) => url !== null);
  const urls = new Map<string, string>();
  for (const url of fromText) {
    if (!hidden.some((full) => isShortened(url, text, full))) addUnique(urls, url);
  }
  for (const url of hidden) addUnique(urls, url);
  return [...urls.values()];
}

function columnLetter(col: number): string {
  let letters = "";
  for (let n = col + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  }
  return letters;
}

type CellVisitor = (row: number, col: number, cell: CellObject) => void;

function visitRows(rows: readonly unknown[], visit: CellVisitor): void {
  // forEach skips holes, so a sheet with a huge range stays cheap.
  rows.forEach((row, r) => {
    if (!Array.isArray(row)) return;
    row.forEach((cell: CellObject | null | undefined, c) => {
      if (cell) visit(r, c, cell);
    });
  });
}

/** Visits the existing cells in row, then column order, for every SheetJS sheet layout. */
function visitCells(sheet: WorkSheet, visit: CellVisitor): void {
  const dense: unknown = Array.isArray(sheet) ? sheet : sheet["!data"];
  if (Array.isArray(dense)) {
    visitRows(dense, visit);
    return;
  }
  const cells: { row: number; col: number; cell: CellObject }[] = [];
  for (const address of Object.keys(sheet)) {
    const match = /^([A-Z]+)(\d+)$/.exec(address);
    if (!match) continue;
    let col = 0;
    for (const letter of match[1] ?? "") col = col * 26 + letter.charCodeAt(0) - 64;
    cells.push({ row: Number(match[2]) - 1, col: col - 1, cell: sheet[address] as CellObject });
  }
  cells.sort((a, b) => a.row - b.row || a.col - b.col);
  for (const { row, col, cell } of cells) visit(row, col, cell);
}

interface FoundUrl extends CellRef {
  url: string;
}

interface SheetScan {
  info: SheetInfo;
  headers: Map<number, string>;
  found: FoundUrl[];
}

function scanSheet(name: string, sheetIndex: number, sheet: WorkSheet | undefined): SheetScan {
  const headers = new Map<number, string>();
  const found: FoundUrl[] = [];
  let headerRow = -1;
  let lastRow = -1;
  let lastCol = -1;

  if (sheet) {
    // One hyperlink on a range (merged cells) is one object shared by all its cells.
    // Count it on the cells with content, or else on the first cell only.
    const counted = new Set<object>();
    visitCells(sheet, (_row, _col, cell) => {
      if (cell.l && cellText(cell).trim() !== "") counted.add(cell.l);
    });

    visitCells(sheet, (row, col, cell) => {
      const text = cellText(cell).trim();
      if (text === "" && !cell.f) {
        if (!cell.l || counted.has(cell.l)) return;
        counted.add(cell.l);
      }
      const urls = cellUrls(cell);
      if (text === "" && urls.length === 0) return;

      if (headerRow === -1) headerRow = row;
      lastRow = Math.max(lastRow, row);
      lastCol = Math.max(lastCol, col);
      if (row === headerRow && urls.length === 0) headers.set(col, text.replace(/\s+/g, " "));
      for (const url of urls) found.push({ sheetIndex, row, col, url });
    });
  }
  // The list goes column by column, so files of one kind stay together.
  found.sort((a, b) => a.col - b.col || a.row - b.row);
  return { info: { name, firstDataRow: headerRow + 1, lastRow, lastCol }, headers, found };
}

/** Finds every link in all sheets, columns and rows. Hidden sheets count too. */
export function extractLinks(wb: WorkBook): ParsedWorkbook {
  const sheets: SheetInfo[] = [];
  const links: ParsedLink[] = [];
  const byUrl = new Map<string, ParsedLink>();
  const columns = new Map<string, ColumnInfo>();

  wb.SheetNames.forEach((sheetName, sheetIndex) => {
    const { info, headers, found } = scanSheet(sheetName, sheetIndex, wb.Sheets[sheetName]);
    sheets.push(info);

    for (const { row, col, url } of found) {
      const ref: CellRef = { sheetIndex, row, col };
      const key = urlKey(url);
      const known = byUrl.get(key);
      if (known) {
        known.cells.push(ref);
        continue;
      }
      const letter = columnLetter(col);
      const columnKey = `${sheetIndex}:${letter}`;
      let column = columns.get(columnKey);
      if (!column) {
        const name = headers.get(col) ?? `Column ${letter}`;
        column = { key: columnKey, sheetIndex, col, letter, name, count: 0 };
        columns.set(columnKey, column);
      }
      column.count += 1;
      const link: ParsedLink = {
        id: links.length,
        url,
        name: nameFromUrl(url),
        sheetName,
        columnName: column.name,
        columnLetter: letter,
        cell: `${letter}${row + 1}`,
        columnKey,
        cells: [ref],
      };
      links.push(link);
      byUrl.set(key, link);
    }
  });

  const sortedColumns = [...columns.values()].sort((a, b) => a.sheetIndex - b.sheetIndex || a.col - b.col);
  return { links, sheets, columns: sortedColumns };
}
