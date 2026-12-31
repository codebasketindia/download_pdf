import { ALL_LINKS } from "./types";
import type { CellRef, ColumnInfo, LinkItem, SheetInfo } from "./types";

export interface Summary {
  total: number;
  done: number;
  failed: number;
  /** Whole number from 0 to 100. */
  percent: number;
}

export interface MapCell {
  key: string;
  hasLink: boolean;
  /** 0 to 1, the average over all links in this cell. */
  progress: number;
  failed: boolean;
}

export interface MapColumn {
  key: string;
  label: string;
  title: string;
}

export interface MapRow {
  key: string;
  label: string;
  /** The full row range, because `label` is short. */
  title?: string;
  cells: MapCell[];
}

export interface SheetMapData {
  columns: MapColumn[];
  rows: MapRow[];
}

/** The part of the sheet map that stays the same while files download. */
export interface SheetLayout {
  columns: MapColumn[];
  rows: {
    key: string;
    label: string;
    title: string;
    /** `links` holds positions in the link list, without repeats. */
    cells: { key: string; links: number[] }[];
  }[];
}

const MAP_COLUMNS = 8;
const MAP_ROWS = 4;

export function getSummary(links: LinkItem[]): Summary {
  let done = 0;
  let failed = 0;
  let sum = 0;
  for (const item of links) {
    if (item.status === "done") {
      done += 1;
      sum += 1;
    } else if (item.status === "failed") {
      failed += 1;
    } else {
      sum += item.progress;
    }
  }
  const total = links.length;
  let percent = 0;
  if (total > 0) {
    percent = Math.round((sum / total) * 100);
    // 100% is only true when every file is downloaded.
    percent = done === total ? 100 : Math.min(99, percent);
  }
  return { total, done, failed, percent };
}

export function getVisibleLinks(links: LinkItem[], filter: string): LinkItem[] {
  return filter === ALL_LINKS ? links : links.filter((item) => item.columnKey === filter);
}

/** Links that the next run should download: not started yet, or failed. */
export function pendingIds(links: LinkItem[]): number[] {
  return links
    .filter((item) => item.status === "ready" || item.status === "failed")
    .map((item) => item.id);
}

export function failedIds(links: LinkItem[]): number[] {
  return links.filter((item) => item.status === "failed").map((item) => item.id);
}

/** Short file type for the badge, for example "PDF". */
export function badgeFor(item: Pick<LinkItem, "name" | "savedName">): string {
  const extension = /[^.]\.([a-z0-9]{1,5})$/i.exec((item.savedName ?? item.name).trim())?.[1];
  // Digits alone are a date or a version, not a file type.
  return extension && /[a-z]/i.test(extension) ? extension.toUpperCase() : "FILE";
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  // 1023.95 would be shown as 1024.0, so it already moves to the next unit.
  while (value >= 1023.95 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

function columnLetter(col: number): string {
  let letters = "";
  for (let n = col + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
  }
  return letters;
}

/** Row numbers must fit in a 16px gutter: 2501 becomes "2k". */
function compactRow(row: number): string {
  return row < 1000 ? String(row) : `${Math.floor(row / 1000)}k`;
}

function columnId(sheetIndex: number, col: number): string {
  return `${sheetIndex}:${columnLetter(col)}`;
}

function chooseColumns(
  linkSheets: number[],
  linkColumns: Map<string, { sheetIndex: number; col: number }>,
  sheets: SheetInfo[],
): { sheetIndex: number; col: number }[] {
  const inSheetOrder = (
    a: { sheetIndex: number; col: number },
    b: { sheetIndex: number; col: number },
  ) => a.sheetIndex - b.sheetIndex || a.col - b.col;

  const chosen = new Map([...linkColumns].sort(([, a], [, b]) => inSheetOrder(a, b)).slice(0, MAP_COLUMNS));
  const fill = (sheetIndex: number, from: number, to: number) => {
    for (let col = from; col <= to && chosen.size < MAP_COLUMNS; col++) {
      chosen.set(columnId(sheetIndex, col), { sheetIndex, col });
    }
  };
  for (const sheetIndex of linkSheets) fill(sheetIndex, 0, sheets[sheetIndex]?.lastCol ?? 0);
  // A narrow sheet continues with empty columns, as in Excel.
  const last = linkSheets[linkSheets.length - 1] ?? 0;
  fill(last, 0, Number.POSITIVE_INFINITY);
  return [...chosen.values()].sort(inSheetOrder);
}

/** Decides which columns and row groups are shown and which links each cell holds. */
export function buildSheetLayout(
  links: readonly { cells: CellRef[] }[],
  sheets: SheetInfo[],
  columns: ColumnInfo[],
): SheetLayout {
  const linkColumns = new Map<string, { sheetIndex: number; col: number }>();
  const sheetSet = new Set<number>();
  let lastRow = 0;
  for (const link of links) {
    for (const { sheetIndex, row, col } of link.cells) {
      const id = columnId(sheetIndex, col);
      if (!linkColumns.has(id)) linkColumns.set(id, { sheetIndex, col });
      sheetSet.add(sheetIndex);
      if (row > lastRow) lastRow = row;
    }
  }
  const linkSheets = sheetSet.size > 0 ? [...sheetSet].sort((a, b) => a - b) : [0];

  let firstRow = Number.POSITIVE_INFINITY;
  for (const sheetIndex of linkSheets) {
    const sheet = sheets[sheetIndex];
    firstRow = Math.min(firstRow, sheet?.firstDataRow ?? 1);
    lastRow = Math.max(lastRow, sheet?.lastRow ?? 0);
  }
  const rowCount = Math.max(MAP_ROWS, lastRow - firstRow + 1);
  const starts = Array.from(
    { length: MAP_ROWS },
    (_, i) => firstRow + Math.floor((i * rowCount) / MAP_ROWS),
  );

  const names = new Map(columns.map((column) => [column.key, column.name]));
  const shown = chooseColumns(linkSheets, linkColumns, sheets);
  const mapColumns = shown.map(({ sheetIndex, col }): MapColumn => {
    const key = columnId(sheetIndex, col);
    const label = columnLetter(col);
    const plain = `Column ${label}`;
    const name = names.get(key);
    const title = name && name !== plain ? `${plain}: ${name}` : plain;
    const sheetName = linkSheets.length > 1 ? sheets[sheetIndex]?.name : undefined;
    return { key, label, title: sheetName ? `${sheetName}, ${title}` : title };
  });

  const rows = starts.map((start, i) => {
    const end = (starts[i + 1] ?? firstRow + rowCount) - 1;
    const key = String(start);
    return {
      key,
      label: compactRow(start + 1),
      title: start === end ? `Row ${start + 1}` : `Rows ${start + 1} to ${end + 1}`,
      cells: mapColumns.map((column) => ({
        key: `${column.key}:${key}`,
        links: [] as number[],
      })),
    };
  });

  const positions = new Map(mapColumns.map((column, i) => [column.key, i]));
  links.forEach((link, index) => {
    for (const { sheetIndex, row, col } of link.cells) {
      const position = positions.get(columnId(sheetIndex, col));
      if (position === undefined) continue;
      // Rows above the data, such as the header, belong to the first group.
      let group = MAP_ROWS - 1;
      while (group > 0 && row < (starts[group] ?? 0)) group -= 1;
      const held = rows[group]?.cells[position]?.links;
      // Links are visited in order, so a repeat is always the last entry.
      if (held && held[held.length - 1] !== index) held.push(index);
    }
  });

  return { columns: mapColumns, rows };
}

/** Adds the current progress to a layout made from the same link list. */
export function applySheetProgress(layout: SheetLayout, links: LinkItem[]): SheetMapData {
  return {
    columns: layout.columns,
    rows: layout.rows.map(({ key, label, title, cells }) => ({
      key,
      label,
      title,
      cells: cells.map((cell): MapCell => {
        let sum = 0;
        let failed = false;
        let active = false;
        for (const index of cell.links) {
          const item = links[index];
          if (!item) continue;
          if (item.status === "done") sum += 1;
          else if (item.status === "failed") failed = true;
          else {
            sum += item.progress;
            if (item.status !== "ready") active = true;
          }
        }
        const count = cell.links.length;
        return {
          key: cell.key,
          hasLink: count > 0,
          progress: count > 0 ? sum / count : 0,
          failed: failed && !active,
        };
      }),
    })),
  };
}

interface CachedLayout {
  columns: ColumnInfo[];
  cells: CellRef[][];
  layout: SheetLayout;
}

/** The sheets array is new for every import, so old layouts are released with it. */
const layouts = new WeakMap<SheetInfo[], CachedLayout>();

function cachedLayout(links: LinkItem[], sheets: SheetInfo[], columns: ColumnInfo[]): SheetLayout {
  const cached = layouts.get(sheets);
  if (
    cached &&
    cached.columns === columns &&
    cached.cells.length === links.length &&
    links.every((item, i) => item.cells === cached.cells[i])
  ) {
    return cached.layout;
  }
  const layout = buildSheetLayout(links, sheets, columns);
  layouts.set(sheets, { columns, cells: links.map((item) => item.cells), layout });
  return layout;
}

/** Safe to call on every progress update: the layout is computed once per import. */
export function buildSheetMap(
  links: LinkItem[],
  sheets: SheetInfo[],
  columns: ColumnInfo[],
): SheetMapData {
  return applySheetProgress(cachedLayout(links, sheets, columns), links);
}
