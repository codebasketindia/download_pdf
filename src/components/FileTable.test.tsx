// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ALL_LINKS, type ColumnInfo, type LinkItem } from "../state/types";
import { FileTable } from "./FileTable";

function makeLink(id: number, over: Partial<LinkItem> = {}): LinkItem {
  return {
    id,
    url: `https://example.com/files/doc-${id}.pdf`,
    name: `doc-${id}.pdf`,
    sheetName: "Orders",
    columnName: "Invoice",
    columnLetter: "D",
    cell: `D${id + 2}`,
    columnKey: "0:D",
    cells: [{ sheetIndex: 0, row: id + 1, col: 3 }],
    status: "ready",
    received: 0,
    total: null,
    progress: 0,
    savedName: null,
    error: null,
    ...over,
  };
}

function makeColumn(over: Partial<ColumnInfo> = {}): ColumnInfo {
  return { key: "0:D", sheetIndex: 0, col: 3, letter: "D", name: "Invoice", count: 1, ...over };
}

interface Options {
  columns?: ColumnInfo[];
  filter?: string;
  running?: boolean;
  onFilter?: (filter: string) => void;
}

function table(links: LinkItem[], options: Options = {}) {
  return (
    <FileTable
      links={links}
      columns={options.columns ?? COLUMNS}
      filter={options.filter ?? ALL_LINKS}
      running={options.running ?? false}
      onFilter={options.onFilter ?? (() => undefined)}
    />
  );
}

const COLUMNS = [makeColumn()];
const region = () => screen.getByRole("region", { name: "List of files" });

beforeEach(() => {
  // jsdom has no layout, so the virtualizer needs a size.
  vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(560);
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(700);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

test("renders only the rows near the view of 10,000 links", () => {
  const errors = vi.spyOn(console, "error");
  render(table(Array.from({ length: 10_000 }, (_, id) => makeLink(id))));
  const grid = screen.getByRole("table");
  expect(grid.getAttribute("aria-rowcount")).toBe("10001");
  const rows = within(grid).getAllByRole("row");
  expect(rows.length).toBeGreaterThan(10);
  expect(rows.length).toBeLessThan(40);
  expect(rows[1]?.getAttribute("aria-rowindex")).toBe("2");

  region().scrollTop = 56 * 5000;
  fireEvent.scroll(region());
  expect(screen.getByText("doc-5000.pdf").closest("tr")?.getAttribute("aria-rowindex")).toBe("5002");
  expect(screen.queryByText("doc-0.pdf")).toBeNull();
  const heights = [...grid.querySelectorAll<HTMLElement>("tr[aria-hidden] td")].map((td) =>
    parseFloat(td.style.height),
  );
  const shown = within(grid).getAllByRole("row").length - 1;
  expect(heights.reduce((sum, height) => sum + height, shown * 56)).toBe(560_000);
  expect(errors).not.toHaveBeenCalled();
});

test("filters by column and goes back to the top", () => {
  const onFilter = vi.fn();
  const columns = [makeColumn({ count: 40 }), makeColumn({ key: "0:F", letter: "F", name: "Photo" })];
  const links = [
    ...Array.from({ length: 40 }, (_, id) => makeLink(id)),
    makeLink(40, { columnKey: "0:F", columnName: "Photo" }),
  ];
  const view = render(table(links, { columns, onFilter }));
  expect(screen.getByRole("button", { name: "All links 41" }).getAttribute("aria-pressed")).toBe("true");
  region().scrollTop = 500;
  fireEvent.click(screen.getByRole("button", { name: "Photo 1" }));
  expect(onFilter).toHaveBeenCalledWith("0:F");

  view.rerender(table(links, { columns, onFilter, filter: "0:F" }));
  expect(region().scrollTop).toBe(0);
  expect(screen.getByRole("button", { name: "Photo 1" }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByText("doc-40.pdf")).toBeTruthy();
  expect(screen.queryByText("doc-0.pdf")).toBeNull();
});

test("tells columns with the same name apart", () => {
  const columns = [
    makeColumn({ key: "0:D" }),
    makeColumn({ key: "1:D", sheetIndex: 1 }),
    makeColumn({ key: "1:E", sheetIndex: 1, letter: "E" }),
    makeColumn({ key: "0:G", letter: "G", name: "Photo" }),
    makeColumn({ key: "0:H", letter: "H", name: "Photo" }),
    makeColumn({ key: "0:I", letter: "I", name: "Note" }),
  ];
  const links = columns.map((column, id) =>
    makeLink(id, { columnKey: column.key, sheetName: column.sheetIndex === 0 ? "Orders" : "Returns" }),
  );
  render(table(links, { columns }));
  for (const name of [
    "Invoice (Orders) 1",
    "Invoice (Returns, D) 1",
    "Invoice (Returns, E) 1",
    "Photo (G) 1",
    "Photo (H) 1",
    "Note 1",
  ]) {
    expect(screen.getByRole("button", { name })).toBeTruthy();
  }
});

test("shows the cell count, the full URL and every status", () => {
  const cells = [1, 2, 3, 4].map((row) => ({ sheetIndex: 0, row, col: 3 }));
  render(
    table(
      [
        makeLink(0, { cells }),
        makeLink(1, { status: "waiting" }),
        makeLink(2, { status: "downloading", received: 459, total: 1000, progress: 0.459 }),
        makeLink(3, { status: "downloading", received: 2048 }),
        makeLink(4, { status: "done", progress: 1, savedName: "doc (1).pdf" }),
        makeLink(5, { status: "failed", error: "File not found" }),
      ],
      { running: true },
    ),
  );
  expect(screen.getByText("D2 +3").title).toContain("4 cells");
  expect(screen.getByText("doc-0.pdf").title).toBe("https://example.com/files/doc-0.pdf");
  expect(screen.getByText("Ready")).toBeTruthy();
  expect(screen.getByText("Waiting")).toBeTruthy();
  const known = screen.getByRole("progressbar", { name: "Downloading doc-2.pdf" });
  expect(known.getAttribute("aria-valuenow")).toBe("45");
  expect(screen.getByText("45%")).toBeTruthy();
  const unknown = screen.getByRole("progressbar", { name: "Downloading doc-3.pdf" });
  expect(unknown.hasAttribute("aria-valuenow")).toBe(false);
  expect(unknown.getAttribute("aria-valuetext")).toMatch(/2.*KB downloaded/);
  expect(screen.getByText("doc (1).pdf")).toBeTruthy();
  expect(screen.getByText("Downloaded")).toBeTruthy();
  expect(screen.getByText("Failed: File not found").title).toBe("Failed: File not found");
});
