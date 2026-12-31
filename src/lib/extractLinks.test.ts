import * as XLSX from "xlsx";
import numbersTemplate from "xlsx/dist/xlsx.zahl.mjs";
import { describe, expect, it } from "vitest";
import { extractLinks, findUrls, nameFromUrl } from "./extractLinks";
import { SPREADSHEET_EXTENSIONS } from "./formats";
import { DAMAGED_MESSAGE, NO_LINKS_MESSAGE, PASSWORD_MESSAGE, readWorkbook } from "./readWorkbook";

type Rows = (string | number | null)[][];

function book(sheets: Record<string, XLSX.WorkSheet | Rows>): XLSX.WorkBook {
  const wb = XLSX.utils.book_new();
  for (const [name, sheet] of Object.entries(sheets)) {
    XLSX.utils.book_append_sheet(wb, Array.isArray(sheet) ? XLSX.utils.aoa_to_sheet(sheet) : sheet, name);
  }
  return wb;
}

/** The published SheetJS types leave out some formats that it can write. */
type Format = XLSX.BookType | "xlam" | "biff3" | "biff4" | "numbers";

function write(wb: XLSX.WorkBook, format: Format = "xlsx", options: XLSX.WritingOptions = {}): ArrayBuffer {
  return XLSX.write(wb, { ...options, bookType: format as XLSX.BookType, type: "array" }) as ArrayBuffer;
}

function parse(sheets: Record<string, XLSX.WorkSheet | Rows>) {
  return readWorkbook(write(book(sheets)));
}

function utf8(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer;
}

function utf16(text: string, littleEndian: boolean): ArrayBuffer {
  const view = new DataView(new ArrayBuffer(text.length * 2 + 2));
  [..."\ufeff" + text].forEach((char, index) => view.setUint16(index * 2, char.charCodeAt(0), littleEndian));
  return view.buffer;
}

const urlsOf = (data: ArrayBuffer): string[] => readWorkbook(data).links.map((link) => link.url);

describe("findUrls", () => {
  it.each<[string, string[]]>([
    ["  https://a.com/x.pdf  ", ["https://a.com/x.pdf"]],
    ["See https://a.com/x.pdf. Or http://b.com/y.pdf!", ["https://a.com/x.pdf", "http://b.com/y.pdf"]],
    ["https://a.com/1,https://a.com/2;https://a.com/3|https://a.com/4", [1, 2, 3, 4].map((n) => `https://a.com/${n}`)],
    ["https://a.com/1\nhttps://a.com/2", ["https://a.com/1", "https://a.com/2"]],
    ["(https://a.com/f_(1).pdf)", ["https://a.com/f_(1).pdf"]],
    ["(https://en.wikipedia.org/wiki/A_(b))", ["https://en.wikipedia.org/wiki/A_(b)"]],
    ["<https://a.com/x>", ["https://a.com/x"]],
    ["https://a.com/go?next=https://b.com/x", ["https://a.com/go?next=https://b.com/x"]],
    ["https://a.com/x?a=1&amp;b=2", ["https://a.com/x?a=1&b=2"]],
    ["https://a.com https://a.com/", ["https://a.com"]],
    ["HTTPS://A.com/X", ["HTTPS://A.com/X"]],
    ["https://a.com/चालान.pdf।", ["https://a.com/चालान.pdf"]],
    ["mailto:a@b.com file:///c:/x javascript:alert(1) ftp://a.com/x https:// www.a.com", []],
  ])("%s", (text, expected) => {
    expect(findUrls(text)).toEqual(expected);
  });
});

describe("nameFromUrl", () => {
  it.each([
    ["https://a.com/docs/My%20File.pdf?x=1#p", "My File.pdf"],
    ["https://a.com/%E0%A4%9A.pdf", "च.pdf"],
    ["https://a.com/bad%ZZ.pdf", "bad%ZZ.pdf"],
    ["https://a.com/..%2F..%2Fx.pdf", "x.pdf"],
    ["https://a.com/", "file"],
    ["nonsense", "file"],
  ])("%s", (url, expected) => {
    expect(nameFromUrl(url)).toBe(expected);
  });
});

describe("link sources", () => {
  it("reads text in three columns", () => {
    const { links, columns, sheets } = parse({
      Data: [
        ["Invoice", "Note", "Photo", "Report"],
        ["https://a.com/1.pdf", "none", "https://a.com/1.jpg", "https://a.com/1.doc"],
        ["https://a.com/2.pdf", 5, null, null],
      ],
    });
    expect(links.map((l) => [l.id, l.cell, l.columnName])).toEqual([
      [0, "A2", "Invoice"],
      [1, "A3", "Invoice"],
      [2, "C2", "Photo"],
      [3, "D2", "Report"],
    ]);
    expect(columns.map((c) => [c.key, c.name, c.count])).toEqual([
      ["0:A", "Invoice", 2],
      ["0:C", "Photo", 1],
      ["0:D", "Report", 1],
    ]);
    expect(sheets).toEqual([{ name: "Data", firstDataRow: 1, lastRow: 2, lastCol: 3 }]);
  });

  it("reads a hidden hyperlink and ignores other link types", () => {
    const sheet = XLSX.utils.aoa_to_sheet([["Doc"], ["View"], ["Mail"], ["Local"], ["Inside"]]);
    sheet.A2.l = { Target: "https://a.com/x.pdf?a=1&b=2" };
    sheet.A3.l = { Target: "mailto:a@b.com" };
    sheet.A4.l = { Target: "file:///C:/x.pdf" };
    sheet.A5.l = { Target: "#Data!A1" };
    const { links } = parse({ Data: sheet });
    expect(links.map((l) => [l.cell, l.url])).toEqual([["A2", "https://a.com/x.pdf?a=1&b=2"]]);
  });

  it("reads literal HYPERLINK formulas, also nested", () => {
    const sheet = XLSX.utils.aoa_to_sheet([["Doc"], ["a"], ["b"], ["c"], ["d"], ["e"]]);
    sheet.A2.f = 'HYPERLINK("https://a.com/1.pdf","View")';
    sheet.A3.f = 'IF(B1="x",hyperlink( "https://a.com/2.pdf" ),HYPERLINK("https://a.com/3.pdf?q=""z""","v"))';
    sheet.A4.f = "HYPERLINK(B4)";
    sheet.A5.f = '"HYPERLINK(""https://no.com/x"")"';
    sheet.A6.f = 'HYPERLINK("https://no.com/"&B6)';
    expect(parse({ Data: sheet }).links.map((l) => l.url)).toEqual([
      "https://a.com/1.pdf",
      "https://a.com/2.pdf",
      'https://a.com/3.pdf?q="z"',
    ]);
  });

  it("reads several URLs in one cell", () => {
    const { links } = parse({ Data: [["Docs"], ["https://a.com/1.pdf, https://a.com/2.pdf\nhttps://a.com/1.pdf"]] });
    expect(links.map((l) => [l.cell, l.url, l.cells.length])).toEqual([
      ["A2", "https://a.com/1.pdf", 1],
      ["A2", "https://a.com/2.pdf", 1],
    ]);
  });

  it("counts the text and the hyperlink of one cell once", () => {
    const sheet = XLSX.utils.aoa_to_sheet([["Doc"], ["https://a.com"], ["https://a.com/long/na..."]]);
    sheet.A2.l = { Target: "https://a.com/" };
    sheet.A3.l = { Target: "https://a.com/long/name.pdf" };
    const { links } = parse({ Data: sheet });
    expect(links.map((l) => [l.url, l.cells.length])).toEqual([
      ["https://a.com", 1],
      ["https://a.com/long/name.pdf", 1],
    ]);
  });

  it("joins the same URL from several cells and sheets", () => {
    const { links } = parse({
      One: [["A"], ["https://a.com/x"], ["https://a.com/x"]],
      Two: [["B", "C"], [null, "https://a.com/x"]],
    });
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ cell: "A2", sheetName: "One" });
    expect(links[0]?.cells).toEqual([
      { sheetIndex: 0, row: 1, col: 0 },
      { sheetIndex: 0, row: 2, col: 0 },
      { sheetIndex: 1, row: 1, col: 1 },
    ]);
  });

  it("reads every sheet, also hidden and empty ones", () => {
    const wb = book({ One: [["A"], ["https://a.com/1"]], Empty: [], Hidden: [["B"], ["https://a.com/2"]] });
    wb.Workbook = { Sheets: [{ Hidden: 0 }, { Hidden: 0 }, { Hidden: 2 }] };
    const { links, sheets } = readWorkbook(write(wb));
    expect(links.map((l) => [l.sheetName, l.columnKey])).toEqual([["One", "0:A"], ["Hidden", "2:A"]]);
    expect(sheets.map((s) => s.name)).toEqual(["One", "Empty", "Hidden"]);
  });

  it("counts a hyperlink on a merged range once", () => {
    const sheet = XLSX.utils.aoa_to_sheet([["Doc"], ["View"]]);
    const link = { Target: "https://a.com/m.pdf" };
    sheet.A2.l = link;
    sheet.B2 = { t: "z", l: link };
    sheet.C2 = { t: "z", l: link };
    sheet["!ref"] = "A1:C2";
    expect(extractLinks(book({ Data: sheet })).links[0]?.cells).toEqual([{ sheetIndex: 0, row: 1, col: 0 }]);
  });
});

describe("headers", () => {
  it("uses the first non-empty row and falls back to the column letter", () => {
    const { links, sheets } = parse({
      Data: [[], [], ["Name", null, " My \n Files "], ["https://a.com/1", "https://a.com/2", "https://a.com/3"]],
    });
    expect(links.map((l) => l.columnName)).toEqual(["Name", "Column B", "My Files"]);
    expect(sheets[0]?.firstDataRow).toBe(3);
  });

  it("extracts links from a first row without headers", () => {
    const rows: Rows = [[null, null, null, "https://a.com/1"], [null, null, null, "https://a.com/2"]];
    expect(parse({ Data: rows }).links.map((l) => [l.cell, l.columnName])).toEqual([
      ["D1", "Column D"],
      ["D2", "Column D"],
    ]);
  });

  it("names columns after Z", () => {
    const row = (value: string): Rows[number] => [...Array<null>(27).fill(null), value];
    expect(parse({ Data: [row("https://a.com/1")] }).links[0]).toMatchObject({ cell: "AB1", columnName: "Column AB" });
  });
});

describe("formats", () => {
  const URL_TEXT = "https://a.com/text.pdf";
  const URL_LINK = "https://a.com/link.pdf?a=1&b=2";
  const URL_FORMULA = "https://a.com/formula.pdf";

  function sample(): XLSX.WorkBook {
    const sheet = XLSX.utils.aoa_to_sheet([
      ["नाव", "Text", "Hidden", "Formula"],
      ["पहिला", URL_TEXT, "View", "Open"],
    ]);
    sheet.C2.l = { Target: URL_LINK };
    sheet.D2.f = `HYPERLINK("${URL_FORMULA}","Open")`;
    return book({ Data: sheet });
  }

  it.each<[Format, string[]]>([
    ["xlsx", [URL_TEXT, URL_LINK, URL_FORMULA]],
    ["xlsm", [URL_TEXT, URL_LINK, URL_FORMULA]],
    ["xlam", [URL_TEXT, URL_LINK, URL_FORMULA]],
    ["xlsb", [URL_TEXT, URL_LINK]],
    ["biff8", [URL_TEXT, URL_LINK]],
    ["xla", [URL_TEXT, URL_LINK]],
    ["ods", [URL_TEXT, URL_LINK, URL_FORMULA]],
    ["fods", [URL_TEXT, URL_LINK, URL_FORMULA]],
    ["xlml", [URL_TEXT, URL_LINK, URL_FORMULA]],
    ["html", [URL_TEXT, URL_LINK]],
    ["csv", [URL_TEXT]],
    ["txt", [URL_TEXT]],
    ["sylk", [URL_TEXT]],
    ["dif", [URL_TEXT]],
  ])("reads %s", (bookType, expected) => {
    const { links } = readWorkbook(write(sample(), bookType));
    expect(links.map((l) => l.url)).toEqual(expected);
    expect(links[0]).toMatchObject({ cell: "B2", columnName: "Text" });
  });

  it.each<Format>(["biff5", "biff4", "biff3", "biff2"])("reads old Excel %s", (bookType) => {
    expect(urlsOf(write(book({ Data: [["Link"], [URL_TEXT]] }), bookType))).toEqual([URL_TEXT]);
  });

  it("reads a formula in SYLK", () => {
    const text = 'ID;PWXL;N;E\r\nC;Y1;X1;K"Doc"\r\nC;Y2;K"View";EHYPERLINK("https://a.com/1.pdf","View")\r\nE\r\n';
    expect(urlsOf(utf8(text))).toEqual(["https://a.com/1.pdf"]);
  });

  it("reads dbf", () => {
    const { links } = readWorkbook(write(book({ Data: [["NAME", "LINK"], ["one", URL_TEXT]] }), "dbf"));
    expect(links[0]).toMatchObject({ url: URL_TEXT, columnName: "LINK" });
  });

  it("reads numbers", () => {
    const data = write(book({ Data: [["Name", "Link"], ["one", URL_TEXT]] }), "numbers", { numbers: numbersTemplate });
    expect(readWorkbook(data).links[0]).toMatchObject({ url: URL_TEXT, columnName: "Link" });
  });

  it.each<Format>(["fods", "xlml", "html", "csv", "txt", "sylk", "dif", "ods", "biff8", "xlsb"])(
    "keeps Hindi and Marathi column names in %s",
    (bookType) => {
      const data = write(book({ Data: [["कागदपत्र"], ["https://a.com/बिल.pdf"]] }), bookType);
      expect(readWorkbook(data).links[0]).toMatchObject({ columnName: "कागदपत्र", url: "https://a.com/बिल.pdf" });
    },
  );

  it("knows every listed extension", () => {
    expect(SPREADSHEET_EXTENSIONS).toEqual(expect.arrayContaining(["xlsx", "xls", "csv", "ods", "numbers", "dbf"]));
  });

  it("reads all tables and link styles in HTML", () => {
    const html = `<!DOCTYPE html><html><head><style>a{b:c;d:e}</style></head><body>
      <table><tr><th>Doc</th></tr><tr><td><a class="x" href='https://a.com/1?x=1&amp;y=2'>View</a>
      <a href="https://a.com/2">Two</a> <a href="mailto:a@b.c">m</a></td></tr></table>
      <table><tr><th>Other</th></tr><tr><td>https://a.com/3</td></tr></table></body></html>`;
    const { links } = readWorkbook(utf8(html));
    expect(links.map((l) => [l.url, l.columnName, l.cell])).toEqual([
      ["https://a.com/1?x=1&y=2", "Doc", "A2"],
      ["https://a.com/2", "Doc", "A2"],
      ["https://a.com/3", "Other", "A2"],
    ]);
  });
});

describe("text files", () => {
  const rows = (separator: string): string =>
    [["नाव", "दस्तऐवज"], ["अ", "https://a.com/1.pdf"], ["ब", "https://a.com/2.pdf"]]
      .map((row) => row.join(separator))
      .join("\r\n");

  it.each(["\t", ";", "|", ","])("splits on %j", (separator) => {
    for (const data of [utf8(rows(separator)), utf8("\ufeff" + rows(separator))]) {
      expect(readWorkbook(data).links.map((l) => [l.cell, l.columnName])).toEqual([
        ["B2", "दस्तऐवज"],
        ["B3", "दस्तऐवज"],
      ]);
    }
  });

  it.each([true, false])("reads UTF-16 with a BOM, little endian %s", (littleEndian) => {
    expect(readWorkbook(utf16(rows("\t"), littleEndian)).links[1]).toMatchObject({ cell: "B3", columnName: "दस्तऐवज" });
  });

  it("reads Windows-1252", () => {
    const bytes = Uint8Array.from("Datei;Größe\r\nx;https://a.com/1.pdf", (char) => char.charCodeAt(0));
    expect(readWorkbook(bytes.buffer).links[0]).toMatchObject({ columnName: "Größe", cell: "B2" });
  });

  it("keeps quoted cells and lists of URLs together", () => {
    expect(readWorkbook(utf8('Name,Docs\n"a, b","https://a.com/1,https://a.com/2"')).links.map((l) => l.cell)).toEqual([
      "B2",
      "B2",
    ]);
    expect(readWorkbook(utf8("Docs\nhttps://a.com/1,https://a.com/2")).links.map((l) => l.cell)).toEqual(["A2", "A2"]);
    expect(readWorkbook(utf8("N\tDocs\n1\thttps://a.com/1, https://a.com/2, https://a.com/3")).links[2]?.cell).toBe("B2");
  });

  it("reads formulas and a declared separator", () => {
    expect(urlsOf(utf8('Name,Doc\nx,"=HYPERLINK(""https://a.com/1.pdf"",""View"")"'))).toEqual(["https://a.com/1.pdf"]);
    expect(readWorkbook(utf8("sep=;\r\nA;B,C\r\n1;https://a.com/1")).links[0]).toMatchObject({ columnName: "B,C" });
  });

  it.each(["ID;PRICE;Link", "TABLE;X;Link", "PK;X;Link", "0;1;Link", "<b>;X;Link"])("is not confused by %s", (header) => {
    expect(readWorkbook(utf8(`${header}\n1;2;https://a.com/1`)).links[0]).toMatchObject({ cell: "C2", columnName: "Link" });
  });

  it("reads a plain list of links", () => {
    expect(readWorkbook(utf8("https://a.com/1\nhttps://a.com/2\n")).links.map((l) => l.cell)).toEqual(["A1", "A2"]);
  });
});

describe("files that cannot be used", () => {
  const zip = (files: Record<string, string>): ArrayBuffer => {
    const container: unknown = XLSX.CFB.utils.cfb_new();
    for (const [name, text] of Object.entries(files)) {
      XLSX.CFB.utils.cfb_add(container, `/${name}`, new TextEncoder().encode(text));
    }
    return Uint8Array.from(XLSX.CFB.write(container, { fileType: "zip", type: "array" }) as number[]).buffer;
  };
  const ole = (stream: string): ArrayBuffer => {
    const container: unknown = XLSX.CFB.utils.cfb_new();
    XLSX.CFB.utils.cfb_add(container, `/${stream}`, new Uint8Array(5000).fill(7));
    return Uint8Array.from(XLSX.CFB.write(container, { type: "array" }) as number[]).buffer;
  };
  const good = write(book({ Data: [["Link"], ["https://a.com/1.pdf"]] }));

  it("reports a file without links", () => {
    expect(() => parse({ Data: [["Name"], ["x"]] })).toThrow(NO_LINKS_MESSAGE);
    expect(() => readWorkbook(utf8("a,b\n1,2"))).toThrow(NO_LINKS_MESSAGE);
  });

  it.each<[string, ArrayBuffer]>([
    ["empty", new ArrayBuffer(0)],
    ["cut xlsx", good.slice(0, good.byteLength / 2)],
    ["cut xls", write(book({ Data: [["https://a.com"]] }), "biff8").slice(0, 700)],
    ["random bytes", Uint8Array.from({ length: 5000 }, (_, i) => (i * 7919) % 251).buffer],
    ["png", Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13]).buffer],
    ["pdf", utf8("%PDF-1.7\nhttps://a.com/x")],
    ["other zip", zip({ "word/document.xml": "<x/>" })],
    ["other ole", ole("WordDocument")],
    ["other xml", utf8('<?xml version="1.0"?><note>https://a.com/x</note>')],
  ])("reports a damaged file: %s", (_name, data) => {
    expect(() => readWorkbook(data)).toThrow(DAMAGED_MESSAGE);
  });

  it("reports password protection", () => {
    expect(() => readWorkbook(ole("EncryptedPackage"))).toThrow(PASSWORD_MESSAGE);
    const manifest = '<manifest:manifest><manifest:file-entry><manifest:encryption-data/></manifest:file-entry></manifest:manifest>';
    expect(() => readWorkbook(zip({ "META-INF/manifest.xml": manifest, "content.xml": "\u0001garbage" }))).toThrow(
      PASSWORD_MESSAGE,
    );
  });
});

describe("large files", () => {
  it("reads 20,000 links quickly", () => {
    const rows: Rows = [["Name", "Link"]];
    for (let i = 0; i < 20_000; i += 1) rows.push([`Row ${i}`, `https://a.com/files/${i}.pdf`]);
    const data = write(book({ Data: rows }));
    const start = performance.now();
    expect(readWorkbook(data).links).toHaveLength(20_000);
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it("does not walk an oversized range", () => {
    const sheet = XLSX.utils.aoa_to_sheet([["Link"], ["https://a.com/1"]]);
    sheet.XFD1048576 = { t: "s", v: "https://a.com/2" };
    sheet["!ref"] = "A1:XFD1048576";
    const start = performance.now();
    expect(extractLinks(book({ Data: sheet })).links.map((l) => l.cell)).toEqual(["A2", "XFD1048576"]);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
