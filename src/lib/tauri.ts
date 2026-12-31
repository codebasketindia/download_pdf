import { Channel, invoke, isTauri as coreIsTauri } from "@tauri-apps/api/core";
import { ask, open } from "@tauri-apps/plugin-dialog";
import type { AppError, DownloadEvent } from "../state/types";
import { SPREADSHEET_EXTENSIONS } from "./formats";

export interface DownloadRequest {
  id: number;
  url: string;
}

const UNKNOWN_ERROR = "Something went wrong. Try again.";

export function isTauri(): boolean {
  return coreIsTauri();
}

export function readSpreadsheet(path: string): Promise<ArrayBuffer> {
  return invoke<ArrayBuffer>("read_spreadsheet", { path });
}

export function loadFolder(): Promise<string> {
  return invoke<string>("load_folder");
}

/** Resolves with the path as it was stored. */
export function saveFolder(path: string, create: boolean): Promise<string> {
  return invoke<string>("save_folder", { path, create });
}

/** Resolves once Rust has accepted the run; results arrive through `onEvent`. */
export function startDownloads(
  folder: string,
  items: DownloadRequest[],
  onEvent: (event: DownloadEvent) => void,
): Promise<void> {
  const channel = new Channel<DownloadEvent>(onEvent);
  return invoke<void>("start_downloads", {
    folder,
    items: items.map(({ id, url }) => ({ id, url })),
    onEvent: channel,
  });
}

/** Resolves after all partial files are removed. */
export function stopDownloads(): Promise<void> {
  return invoke<void>("stop_downloads");
}

export function openFolder(path: string): Promise<void> {
  return invoke<void>("open_folder", { path });
}

export function pickExcelFile(): Promise<string | null> {
  return open({
    title: "Import spreadsheet",
    multiple: false,
    directory: false,
    filters: [{ name: "Spreadsheets", extensions: [...SPREADSHEET_EXTENSIONS] }],
  });
}

export function pickFolder(current: string): Promise<string | null> {
  return open({
    title: "Choose download folder",
    multiple: false,
    directory: true,
    defaultPath: current.trim() || undefined,
  });
}

export function confirmClose(): Promise<boolean> {
  return ask("Downloads are still running. Stop them and close the app?", {
    title: "Link Downloader",
    kind: "warning",
    okLabel: "Stop and close",
    cancelLabel: "Keep downloading",
  });
}

/** Turns any rejected value into an AppError with a message for the user. */
export function errorOf(e: unknown): AppError {
  if (typeof e === "object" && e !== null && "message" in e && typeof e.message === "string" && e.message) {
    const kind = "kind" in e && typeof e.kind === "string" ? e.kind : "unknown";
    return { kind, message: e.message };
  }
  if (typeof e === "string" && e) return { kind: "unknown", message: e };
  return { kind: "unknown", message: UNKNOWN_ERROR };
}
