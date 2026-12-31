import { describe, expect, it } from "vitest";
import {
  badgeFor,
  buildSheetLayout,
  buildSheetMap,
  failedIds,
  formatBytes,
  getSummary,
  getVisibleLinks,
  pendingIds,
} from "./selectors";
import type { SheetMapData } from "./selectors";
import { ALL_LINKS } from "./types";
import type { CellRef, ColumnInfo, LinkItem, LinkStatus, SheetInfo } from "./types";

/** Cells are [row, col, sheetIndex], all zero-based. */
type At = [row: number, col: number, sheetIndex?: number];

function item(id: number, status: LinkStatus = "ready", progress = 0, ...at: At[]): LinkItem {
  const cells: CellRef[] = at.map(([row, col, sheetIndex = 0]) => ({ sheetIndex, row, col }));
  return {
    id,
    url: `https://example.com/${id}`,
    name: `${id}.pdf`,
    sheetName: "S",
    columnName: "Link",
    columnLetter: "A",
    cell: "A2",
    columnKey: "0:A",
    cells,
    status,
    received: 0,
    total: null,
    progress: status === "done" ? 1 : progress,
    savedName: null,
    error: null,
  };
}

const sheet = (lastRow: number, lastCol: number, name = "S", firstDataRow = 1): SheetInfo => ({
  name,
  firstDataRow,
  lastRow,
  lastCol,
});
const labels = (map: SheetMapData) => map.columns.map((column) => column.label).join("");
/** One string per row, "x" for a cell with a link. */
const picture = (map: SheetMapData) =>
  map.rows.map((row) => row.cells.map((cell) => (cell.hasLink ? "x" : ".")).join(""));

describe("getSummary", () => {
  it("averages over all links and counts failed as 0", () => {
    const links = [item(0, "done"), item(1, "downloading", 0.5), item(2, "failed", 0.9)];
    expect(getSummary(links)).toEqual({ total: 3, done: 1, failed: 1, percent: 50 });
  });

  it("rounds to the nearest number", () => {
    const links = [item(0, "done"), item(1, "done"), item(2, "failed")];
    expect(getSummary(links).percent).toBe(67);
  });

  it("shows 100 only when everything is downloaded", () => {
    const done = Array.from({ length: 299 }, (_, i) => item(i, "done"));
    expect(getSummary(done).percent).toBe(100);
    expect(getSummary([...done, item(299, "failed")]).percent).toBe(99);
    expect(getSummary([item(0, "downloading", 1)]).percent).toBe(99);
  });

  it("handles an empty list", () => {
    expect(getSummary([])).toEqual({ total: 0, done: 0, failed: 0, percent: 0 });
  });
});

it("filters links and collects ids", () => {
  const links = [
    item(0, "ready"),
    { ...item(1, "failed"), columnKey: "1:B" },
    item(2, "done"),
    item(3, "waiting"),
  ];
  expect(getVisibleLinks(links, ALL_LINKS)).toBe(links);
  expect(getVisibleLinks(links, "1:B").map((l) => l.id)).toEqual([1]);
  expect(pendingIds(links)).toEqual([0, 1]);
  expect(failedIds(links)).toEqual([1]);
});

it.each([
  ["invoice.pdf", null, "PDF"],
  ["download", "photo.jpeg", "JPEG"],
  ["a.pdf", "b.XLSX", "XLSX"],
  ["a.tar.gz", null, "GZ"],
  ["song.mp3", null, "MP3"],
  ["file", null, "FILE"],
  ["report.2026", null, "FILE"],
  ["page.something", null, "FILE"],
  [".env", null, "FILE"],
  ["name.", null, "FILE"],
  ["v1.2 final", null, "FILE"],
])("badgeFor %s / %s is %s", (name, savedName, badge) => {
  expect(badgeFor({ name, savedName })).toBe(badge);
});

it.each([
  [0, "0 B"],
  [-1, "0 B"],
  [Number.NaN, "0 B"],
  [512, "512 B"],
  [1024, "1.0 KB"],
  [1.4 * 1024 ** 2, "1.4 MB"],
  [1024 ** 2 - 1, "1.0 MB"],
  [2.5 * 1024 ** 3, "2.5 GB"],
])("formatBytes %d is %s", (bytes, text) => {
  expect(formatBytes(bytes)).toBe(text);
});

describe("buildSheetMap", () => {
  it("pads a small sheet to 8 columns and 4 rows", () => {
    const columns: ColumnInfo[] = [
      { key: "0:B", sheetIndex: 0, col: 1, letter: "B", name: "Invoice", count: 2 },
    ];
    const map = buildSheetMap([item(0, "ready", 0, [1, 1]), item(1, "ready", 0, [2, 1])], [sheet(2, 2)], columns);
    expect(labels(map)).toBe("ABCDEFGH");
    expect(map.columns[1]).toEqual({ key: "0:B", label: "B", title: "Column B: Invoice" });
    expect(map.columns[0]?.title).toBe("Column A");
    expect(map.rows.map((row) => row.label)).toEqual(["2", "3", "4", "5"]);
    expect(map.rows[0]?.title).toBe("Row 2");
    expect(picture(map)).toEqual([".x......", ".x......", "........", "........"]);
  });

  it("shows link columns first in a wide sheet, in sheet order", () => {
    const map = buildSheetMap(
      [item(0, "ready", 0, [1, 27]), item(1, "ready", 0, [1, 10])],
      [sheet(4, 30)],
      [],
    );
    expect(map.columns.map((column) => column.label)).toEqual(["A", "B", "C", "D", "E", "F", "K", "AB"]);
    expect(picture(map)[0]).toBe("......xx");
  });

  it("limits the map to 8 columns when more of them have links", () => {
    const links = Array.from({ length: 12 }, (_, col) => item(col, "ready", 0, [1, col]));
    expect(labels(buildSheetMap(links, [sheet(1, 11)], []))).toBe("ABCDEFGH");
  });

  it("groups rows when there are more than 4", () => {
    const at = (row: number) => item(row, "ready", 0, [row, 0]);
    const map = buildSheetMap([at(1), at(3), at(10)], [sheet(10, 0)], []);
    expect(map.rows.map((row) => row.title)).toEqual([
      "Rows 2 to 3",
      "Rows 4 to 6",
      "Rows 7 to 8",
      "Rows 9 to 11",
    ]);
    expect(map.rows.map((row) => row.label)).toEqual(["2", "4", "7", "9"]);
    expect(picture(map).map((row) => row[0])).toEqual(["x", "x", ".", "x"]);
  });

  it("uses short labels for large row numbers", () => {
    const map = buildSheetMap([item(0, "ready", 0, [1, 0])], [sheet(10000, 0)], []);
    expect(map.rows.map((row) => row.label)).toEqual(["2", "2k", "5k", "7k"]);
    expect(map.rows[1]?.title).toBe("Rows 2502 to 5001");
  });

  it("keeps links in the header row visible", () => {
    const map = buildSheetMap([item(0, "ready", 0, [0, 2])], [sheet(3, 2)], []);
    expect(picture(map)[0]).toBe("..x.....");
  });

  it("lights every cell of a repeated URL and counts it once per cell group", () => {
    const links = [
      item(0, "done", 1, [1, 0], [2, 0], [8, 3]),
      item(1, "ready", 0, [2, 0]),
    ];
    const map = buildSheetMap(links, [sheet(8, 3)], []);
    expect(picture(map)).toEqual(["x.......", "........", "........", "...x...."]);
    expect(map.rows[0]?.cells[0]?.progress).toBe(0.5);
    expect(map.rows[3]?.cells[3]?.progress).toBe(1);
  });

  it("combines several sheets and skips sheets without links", () => {
    const sheets = [sheet(2, 1, "One"), sheet(50, 20, "Empty"), sheet(4, 2, "Three")];
    const map = buildSheetMap(
      [item(0, "ready", 0, [1, 1, 0]), item(1, "ready", 0, [4, 2, 2])],
      sheets,
      [{ key: "2:C", sheetIndex: 2, col: 2, letter: "C", name: "Photo", count: 1 }],
    );
    expect(map.columns.map((column) => column.key)).toEqual([
      "0:A", "0:B", "2:A", "2:B", "2:C", "2:D", "2:E", "2:F",
    ]);
    expect(map.columns[1]?.title).toBe("One, Column B");
    expect(map.columns[4]?.title).toBe("Three, Column C: Photo");
    expect(map.rows.map((row) => row.label)).toEqual(["2", "3", "4", "5"]);
    expect(picture(map)).toEqual([".x......", "........", "........", "....x..."]);
  });

  it("marks a cell as failed only when nothing in it is active", () => {
    const cellFor = (...links: LinkItem[]) => buildSheetMap(links, [sheet(1, 0)], []).rows[0]?.cells[0];
    const failed = item(0, "failed", 0, [1, 0]);
    expect(cellFor(failed, item(1, "done", 1, [1, 0]))).toMatchObject({ failed: true, progress: 0.5 });
    expect(cellFor(failed, item(1, "ready", 0, [1, 0]))?.failed).toBe(true);
    expect(cellFor(failed, item(1, "waiting", 0, [1, 0]))?.failed).toBe(false);
    expect(cellFor(failed, item(1, "downloading", 0.5, [1, 0]))).toMatchObject({
      failed: false,
      progress: 0.25,
    });
  });

  it("reuses the layout for progress but not for other links", () => {
    const sheets = [sheet(4, 0)];
    const columns: ColumnInfo[] = [];
    const first = item(0, "waiting", 0, [1, 0]);
    const before = buildSheetMap([first], sheets, columns);
    const after = buildSheetMap([{ ...first, status: "downloading", progress: 0.5 }], sheets, columns);
    expect(after.columns).toBe(before.columns);
    expect(after.rows[0]?.cells[0]?.progress).toBe(0.5);
    const other = buildSheetMap([item(0, "ready", 0, [2, 0])], sheets, columns);
    expect(picture(other).map((row) => row[0])).toEqual([".", "x", ".", "."]);
  });

  it("handles an empty list", () => {
    const map = buildSheetMap([], [], []);
    expect(labels(map)).toBe("ABCDEFGH");
    expect(map.rows).toHaveLength(4);
    expect(map.rows.flatMap((row) => row.cells).some((cell) => cell.hasLink)).toBe(false);
  });

  it("places all of 10,000 links", () => {
    const links = Array.from({ length: 10_000 }, (_, i) => item(i, "ready", 0, [i + 1, i % 3]));
    const layout = buildSheetLayout(links, [sheet(10_000, 2)], []);
    const placed = layout.rows.flatMap((row) => row.cells.flatMap((cell) => cell.links));
    expect(new Set(placed).size).toBe(10_000);
    expect(placed).toHaveLength(10_000);
  });
});
