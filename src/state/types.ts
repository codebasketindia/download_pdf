/** Error sent by every Rust command and by failed downloads. */
export interface AppError {
  kind: string;
  message: string;
}

export interface CellRef {
  sheetIndex: number;
  /** Zero-based sheet row. */
  row: number;
  /** Zero-based sheet column. */
  col: number;
}

/** One unique URL as found in the workbook. */
export interface ParsedLink {
  id: number;
  url: string;
  /** Name guessed from the URL, shown until the server gives a better one. */
  name: string;
  sheetName: string;
  columnName: string;
  columnLetter: string;
  /** Address of the first cell, for example "D2". */
  cell: string;
  /** Key of the ColumnInfo that holds the first cell. */
  columnKey: string;
  /** Every distinct cell with this URL. The first entry is `cell`. */
  cells: CellRef[];
}

export interface SheetInfo {
  name: string;
  /** Zero-based first row below the header row. */
  firstDataRow: number;
  /** Zero-based last used row. */
  lastRow: number;
  /** Zero-based last used column. */
  lastCol: number;
}

/** A column that holds the first cell of at least one link. */
export interface ColumnInfo {
  /** `${sheetIndex}:${columnLetter}` */
  key: string;
  sheetIndex: number;
  col: number;
  letter: string;
  name: string;
  count: number;
}

export interface ParsedWorkbook {
  links: ParsedLink[];
  sheets: SheetInfo[];
  columns: ColumnInfo[];
}

/** "ready" = not in a run, "waiting" = queued in the current run. */
export type LinkStatus = "ready" | "waiting" | "downloading" | "done" | "failed";

export interface LinkItem extends ParsedLink {
  status: LinkStatus;
  received: number;
  /** Null while the size is unknown. */
  total: number | null;
  /** 0 to 1. Stays 0 while the size is unknown, 1 when done. */
  progress: number;
  savedName: string | null;
  error: string | null;
}

export type Phase = "empty" | "ready" | "downloading" | "finished";

/** Filter value for "All links"; other values are ColumnInfo keys. */
export const ALL_LINKS = "all";

export interface AppState {
  phase: Phase;
  importing: boolean;
  /** True between pressing Stop and the end of the run. */
  stopping: boolean;
  fileName: string | null;
  links: LinkItem[];
  sheets: SheetInfo[];
  columns: ColumnInfo[];
  filter: string;
  folder: string;
  /** Folder used by the latest run; "Open folder" opens this one. */
  runFolder: string | null;
  settingsOpen: boolean;
  /** Message shown to the user, for example an import error. */
  notice: string | null;
}

/** Messages sent by Rust over the channel given to `start_downloads`. */
export type DownloadEvent =
  | { type: "started"; id: number }
  | { type: "name"; id: number; fileName: string }
  | { type: "progress"; id: number; received: number; total: number | null }
  | { type: "done"; id: number; fileName: string; received: number }
  | { type: "failed"; id: number; error: AppError }
  | { type: "canceled"; id: number }
  | { type: "finished" };

export type Action =
  | { type: "folderLoaded"; folder: string }
  | { type: "importStarted" }
  | { type: "importSucceeded"; fileName: string; workbook: ParsedWorkbook }
  | { type: "importFailed"; message: string }
  | { type: "filterChanged"; filter: string }
  /** The links with these ids go to "waiting". */
  | { type: "runStarted"; ids: number[] }
  /** Events are batched, so one render handles many of them. */
  | { type: "downloadEvents"; events: DownloadEvent[] }
  | { type: "runRejected"; message: string }
  | { type: "stopRequested" }
  | { type: "settingsOpened" }
  | { type: "settingsClosed" }
  | { type: "noticeShown"; message: string }
  | { type: "noticeDismissed" };
