import * as XLSX from "xlsx";
import * as cptable from "xlsx/dist/cpexcel.full.mjs";
import type { ParsedWorkbook } from "../state/types";
import { extractLinks } from "./extractLinks";

export const NO_LINKS_MESSAGE = "No links found in this file";
export const DAMAGED_MESSAGE = "This file is damaged or is not an Excel file";
export const PASSWORD_MESSAGE = "This file is password protected";

// Old XLS and DBF files store text in legacy code pages.
// The CommonJS build of SheetJS, used by the tests, loads them itself.
if (typeof XLSX.set_cptable === "function") XLSX.set_cptable(cptable);

const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
const DBF_VERSIONS = [0x02, 0x03, 0x30, 0x31, 0x32, 0x43, 0x63, 0x83, 0x8b, 0x8c, 0xcb, 0xf5, 0xfb];
const BINARY_CHARACTERS = /[\x00-\x08\x0e-\x1a\x1c-\x1f]/;

function startsWith(bytes: Uint8Array, magic: readonly number[]): boolean {
  return magic.every((value, index) => bytes[index] === value);
}

function includesBytes(bytes: Uint8Array, wanted: Uint8Array): boolean {
  const first = wanted[0] ?? 0;
  for (let at = bytes.indexOf(first); at !== -1; at = bytes.indexOf(first, at + 1)) {
    if (wanted.every((value, index) => bytes[at + index] === value)) return true;
  }
  return false;
}

const ENCRYPTED_PACKAGE = Uint8Array.from([..."EncryptedPackage"].flatMap((char) => [char.charCodeAt(0), 0]));

/** Password-protected XLSX files are OLE containers with an "EncryptedPackage" stream. */
function isEncryptedOle(bytes: Uint8Array): boolean {
  return includesBytes(bytes, ENCRYPTED_PACKAGE);
}

interface ZipEntry {
  name: string;
  method: number;
  packedSize: number;
  size: number;
  offset: number;
}

/**
 * Lists the files in a ZIP. SheetJS cannot open encrypted ODS files at all,
 * so the check for a password reads the file list itself.
 */
function listZip(bytes: Uint8Array): ZipEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end -= 1;
  if (end < 0) return [];
  const entries: ZipEntry[] = [];
  let at = view.getUint32(end + 16, true);
  while (at + 46 <= end && view.getUint32(at, true) === 0x02014b50) {
    const nameLength = view.getUint16(at + 28, true);
    entries.push({
      name: new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength)),
      method: view.getUint16(at + 10, true),
      packedSize: view.getUint32(at + 20, true),
      size: view.getUint32(at + 24, true),
      offset: view.getUint32(at + 42, true),
    });
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return entries;
}

function readZipText(bytes: Uint8Array, entry: ZipEntry): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const { offset, method, packedSize, size } = entry;
  const start = offset + 30 + view.getUint16(offset + 26, true) + view.getUint16(offset + 28, true);
  const packed = bytes.slice(start, start + packedSize);
  const content = method === 0 ? packed : (XLSX.CFB.utils._inflateRaw(packed, size) as ArrayLike<number>);
  return new TextDecoder().decode(Uint8Array.from(content));
}

/** Encrypted ODS files say so in their manifest; encrypted Numbers files hold .iwpv2 or .iwph. */
function isEncryptedZip(bytes: Uint8Array): boolean {
  if (((bytes[6] ?? 0) & 1) === 1) return true;
  try {
    const entries = listZip(bytes);
    if (entries.some(({ name }) => /\.iwp(?:v2|h)$/.test(name))) return true;
    const manifest = entries.find(({ name }) => name === "META-INF/manifest.xml");
    return manifest !== undefined && readZipText(bytes, manifest).includes("encryption-data");
  } catch {
    return false;
  }
}

/** A complete ZIP file ends with an "end of central directory" record. */
function hasZipEnd(bytes: Uint8Array): boolean {
  return includesBytes(bytes.subarray(Math.max(0, bytes.length - 65_557)), Uint8Array.of(0x50, 0x4b, 5, 6));
}

function isDbf(bytes: Uint8Array): boolean {
  const headerLength = (bytes[8] ?? 0) + (bytes[9] ?? 0) * 256;
  return (
    DBF_VERSIONS.includes(bytes[0] ?? 0) &&
    (bytes[2] ?? 99) <= 12 &&
    (bytes[3] ?? 99) <= 31 &&
    headerLength >= 65 &&
    headerLength <= bytes.length
  );
}

function decodeText(bytes: Uint8Array): string {
  if (startsWith(bytes, [0xff, 0xfe])) return new TextDecoder("utf-16le").decode(bytes);
  if (startsWith(bytes, [0xfe, 0xff])) return new TextDecoder("utf-16be").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

const READ_OPTIONS = { dense: true, cellFormula: true, cellHTML: false, raw: true } as const;

function readText(text: string): XLSX.WorkBook {
  return XLSX.read(text, { ...READ_OPTIONS, type: "string" });
}

/** SheetJS drops the href of HTML links, so each one is written into its cell as text. */
function readHtml(html: string): XLSX.WorkBook {
  const tables = html.replace(/<!--[\s\S]*?-->/g, "").match(/<table[\s\S]*?<\/table>/gi);
  if (!tables) throw new Error("No table in this HTML file");
  const anchor = /<a\s(?:[^>]*?\s)?href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>/gi;
  const withLinks = tables.join("").replace(anchor, (_tag, double?: string, single?: string, bare?: string) => {
    const href = (double ?? single ?? bare ?? "").trim();
    return /^https?:\/\//i.test(href) ? ` ${href.replace(/\s/g, "%20")} ` : " ";
  });
  return readText(`<html>${withLinks}</html>`);
}

/** SheetJS returns the UTF-8 bytes of SYLK and DIF text as characters; decode them. */
function repairUtf8(workbook: XLSX.WorkBook): XLSX.WorkBook {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const repair = (cell: XLSX.CellObject | undefined): void => {
    if (typeof cell?.v !== "string" || !/^[\x00-\xff]*[\x80-\xff][\x00-\xff]*$/.test(cell.v)) return;
    try {
      cell.v = decoder.decode(Uint8Array.from(cell.v, (char) => char.charCodeAt(0)));
    } catch {
      // Already correct text.
    }
  };
  for (const sheet of Object.values(workbook.Sheets)) {
    const rows: unknown = Array.isArray(sheet) ? sheet : sheet["!data"];
    if (Array.isArray(rows)) {
      for (const row of rows as (XLSX.CellObject | undefined)[][]) row?.forEach(repair);
    } else {
      for (const key of Object.keys(sheet)) if (!key.startsWith("!")) repair(sheet[key] as XLSX.CellObject);
    }
  }
  return workbook;
}

const SEPARATORS = ["\t", ";", "|", ","] as const;

/** First records of a delimited text, without splitting inside quotes. */
function sampleRecords(text: string): string[] {
  const records = text.slice(0, 65_536).match(/(?:"(?:[^"]|"")*"|[^"\r\n]|")+/g) ?? [];
  return records.filter((record) => record.trim() !== "").slice(0, 30);
}

/** Picks the separator that splits the most records like the header row. */
function guessSeparator(text: string): string {
  const records = sampleRecords(text).map((record) => record.replace(/"(?:[^"]|"")*"/g, "x"));
  let best = ",";
  let bestScore = 0;
  for (const separator of SEPARATORS) {
    const counts = records.map((record) => record.split(separator).length - 1);
    const header = counts[0] ?? 0;
    // A title line above the table has no separators: use the widest line instead.
    const expected = header > 0 ? header : Math.max(0, ...counts);
    if (expected === 0) continue;
    const onlyUrlLists = records.every((record, index) => {
      const parts = record.split(separator).map((part) => part.trim());
      return counts[index] === 0 || parts.every((part) => part === "" || /^https?:\/\//i.test(part));
    });
    // Several URLs in the only column, not several columns.
    if (header === 0 && onlyUrlLists) continue;
    const same = counts.filter((value) => value === expected).length / counts.length;
    const score = same + (header > 0 ? 1 : 0);
    if (score > bestScore) {
      best = separator;
      bestScore = score;
    }
  }
  // Nothing splits this text into columns: keep each line in one cell.
  return bestScore === 0 ? "\u0001" : best;
}

function readDelimited(text: string): XLSX.WorkBook {
  const declared = /^sep=(.)\r?\n?/i.exec(text);
  const body = declared ? text.slice(declared[0].length) : text;
  // The "sep=" line also stops SheetJS from taking a header such as "ID" or "TABLE" for another format.
  return readText(`sep=${declared?.[1] ?? guessSeparator(body)}\n${body}`);
}

function readTextFile(bytes: Uint8Array): XLSX.WorkBook {
  const text = decodeText(bytes).replace(/^\ufeff/, "");
  const start = text.slice(0, 65_536);
  if (text.trim() === "" || BINARY_CHARACTERS.test(start) || /^(?:%PDF-|\{\\rtf)/.test(start)) {
    throw new Error("Not a text table");
  }
  if (/^\s*<[!?a-z]/i.test(start)) {
    if (/<(?:\w+:)?(?:workbook|document)[\s>]/i.test(start) && !/<html/i.test(start)) return readText(text.trim());
    if (/<(?:html|table|head|body|!doctype html)/i.test(start)) return readHtml(text);
    if (start.trimStart().startsWith("<?xml")) throw new Error("Not a spreadsheet XML file");
  }
  if (/^ID;P/.test(start) && /[\r\n]C;[^\r\n]*[XY]\d+/.test(start)) return repairUtf8(readText(text));
  if (/^TABLE\s*[\r\n]+0,1\s*[\r\n]/.test(start) && /[\r\n]BOT\s*[\r\n]/.test(text)) return repairUtf8(readText(text));
  return readDelimited(text);
}

function openWorkbook(bytes: Uint8Array): XLSX.WorkBook {
  if (startsWith(bytes, ZIP_MAGIC)) {
    if (!hasZipEnd(bytes)) throw new Error("The ZIP file is not complete");
    return XLSX.read(bytes, { ...READ_OPTIONS, type: "array" });
  }
  const oldBiff = bytes[0] === 0x09 && (bytes[1] ?? 99) <= 8;
  if (startsWith(bytes, OLE_MAGIC) || oldBiff || isDbf(bytes)) {
    return XLSX.read(bytes, { ...READ_OPTIONS, type: "array" });
  }
  return readTextFile(bytes);
}

function isEncrypted(bytes: Uint8Array, error: unknown): boolean {
  if (error instanceof Error && /password|encrypt/i.test(error.message)) return true;
  if (startsWith(bytes, OLE_MAGIC)) return isEncryptedOle(bytes);
  return startsWith(bytes, ZIP_MAGIC) && isEncryptedZip(bytes);
}

/** Reads any supported spreadsheet and returns its links. Throws an Error with a message for the user. */
export function readWorkbook(data: ArrayBuffer): ParsedWorkbook {
  const bytes = new Uint8Array(data);
  let workbook: XLSX.WorkBook;
  let parsed: ParsedWorkbook;
  try {
    workbook = openWorkbook(bytes);
    parsed = extractLinks(workbook);
  } catch (error) {
    throw new Error(isEncrypted(bytes, error) ? PASSWORD_MESSAGE : DAMAGED_MESSAGE, { cause: error });
  }
  if (parsed.links.length > 0) return parsed;
  if (isEncrypted(bytes, null)) throw new Error(PASSWORD_MESSAGE);
  // SheetJS leaves out sheets that it could not read.
  const unreadable = workbook.SheetNames.length === 0 || workbook.SheetNames.some((name) => !workbook.Sheets[name]);
  throw new Error(unreadable ? DAMAGED_MESSAGE : NO_LINKS_MESSAGE);
}
