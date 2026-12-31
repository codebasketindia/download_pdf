// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App";
import { UNSUPPORTED_FILE_MESSAGE } from "./lib/formats";
import type { DownloadEvent, ParsedWorkbook } from "./state/types";

type DropPayload = { type: string; paths?: string[] };
type CloseEvent = { preventDefault: () => void };

const shell = vi.hoisted(() => ({
  drop: new Set<(event: { payload: unknown }) => void>(),
  close: new Set<(event: { preventDefault: () => void }) => unknown>(),
  destroy: vi.fn(async () => undefined),
}));

const api = vi.hoisted(() => ({
  loadFolder: vi.fn(),
  saveFolder: vi.fn(),
  readSpreadsheet: vi.fn(),
  startDownloads: vi.fn(),
  stopDownloads: vi.fn(),
  openFolder: vi.fn(),
  pickExcelFile: vi.fn(),
  pickFolder: vi.fn(),
  confirmClose: vi.fn(),
}));
const parseExcel = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async (handler: (event: { payload: unknown }) => void) => {
      shell.drop.add(handler);
      return () => shell.drop.delete(handler);
    },
  }),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onCloseRequested: async (handler: (event: CloseEvent) => unknown) => {
      shell.close.add(handler);
      return () => shell.close.delete(handler);
    },
    onResized: async () => () => undefined,
    isMaximized: async () => false,
    minimize: async () => undefined,
    toggleMaximize: async () => undefined,
    close: async () => undefined,
    destroy: shell.destroy,
  }),
}));
vi.mock("./lib/parseExcel", () => ({ parseExcel }));
vi.mock("./lib/tauri", () => ({
  ...api,
  isTauri: () => true,
  errorOf: (error: unknown) =>
    error instanceof Error ? { kind: "unknown", message: error.message } : error,
}));

function workbook(names: string[]): ParsedWorkbook {
  return {
    sheets: [{ name: "Sheet1", firstDataRow: 1, lastRow: names.length, lastCol: 3 }],
    columns: [
      { key: "0:D", sheetIndex: 0, col: 3, letter: "D", name: "Invoice", count: names.length },
    ],
    links: names.map((name, i) => ({
      id: i + 1,
      url: `https://example.com/${name}`,
      name,
      sheetName: "Sheet1",
      columnName: "Invoice",
      columnLetter: "D",
      cell: `D${i + 2}`,
      columnKey: "0:D",
      cells: [{ sheetIndex: 0, row: i + 1, col: 3 }],
    })),
  };
}

const drop = (payload: DropPayload) =>
  act(async () => shell.drop.forEach((handler) => handler({ payload })));

async function renderApp() {
  render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
  // StrictMode mounts twice; exactly one listener of each kind must remain.
  await waitFor(() => expect([shell.drop.size, shell.close.size]).toEqual([1, 1]));
}

async function importAndStart() {
  await drop({ type: "drop", paths: ["C:\\files\\Records.xlsx"] });
  fireEvent.click(await screen.findByRole("button", { name: /^Download all/ }));
  await waitFor(() => expect(api.startDownloads).toHaveBeenCalledTimes(1));
  const emit = api.startDownloads.mock.calls[0]?.[2] as (event: DownloadEvent) => void;
  return (...events: DownloadEvent[]) => act(async () => events.forEach(emit));
}

beforeEach(() => {
  vi.resetAllMocks();
  shell.drop.clear();
  shell.close.clear();
  api.loadFolder.mockResolvedValue("C:\\Downloads");
  api.readSpreadsheet.mockResolvedValue(new ArrayBuffer(1));
  api.startDownloads.mockResolvedValue(undefined);
  api.stopDownloads.mockResolvedValue(undefined);
  api.openFolder.mockResolvedValue(undefined);
  parseExcel.mockResolvedValue(workbook(["a.pdf", "b.pdf"]));
});
afterEach(cleanup);

describe("App", () => {
  it("imports the first supported dropped file", async () => {
    await renderApp();
    await drop({ type: "drop", paths: ["C:\\x\\photo.png", "C:\\x\\Records.ods"] });
    expect(api.readSpreadsheet).toHaveBeenCalledExactlyOnceWith("C:\\x\\Records.ods");
    expect(await screen.findByText("Records.ods")).toBeTruthy();
  });

  it("explains an unsupported file and lets the user dismiss it", async () => {
    await renderApp();
    await drop({ type: "drop", paths: ["C:\\x\\photo.png"] });
    expect(screen.getByRole("alert").textContent).toBe(UNSUPPORTED_FILE_MESSAGE);
    expect(api.readSpreadsheet).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss message" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the newest import when an older one finishes last", async () => {
    let finishOld: (value: ParsedWorkbook) => void = () => undefined;
    parseExcel.mockReturnValueOnce(new Promise((resolve) => (finishOld = resolve)));
    await renderApp();
    await drop({ type: "drop", paths: ["C:\\old.xlsx"] });
    await drop({ type: "drop", paths: ["C:\\new.xlsx"] });
    await screen.findByText("new.xlsx");
    await act(async () => finishOld(workbook(["old.pdf"])));
    expect(screen.queryByText("old.xlsx")).toBeNull();
    expect(screen.getByText("new.xlsx")).toBeTruthy();
  });

  it("downloads, retries only the failed link and opens the run folder", async () => {
    await renderApp();
    const send = await importAndStart();
    expect(api.startDownloads.mock.calls[0]?.slice(0, 2)).toEqual([
      "C:\\Downloads",
      [
        { id: 1, url: "https://example.com/a.pdf" },
        { id: 2, url: "https://example.com/b.pdf" },
      ],
    ]);
    await send(
      { type: "started", id: 1 },
      { type: "started", id: 2 },
      { type: "done", id: 1, fileName: "a.pdf", received: 5 },
      { type: "failed", id: 2, error: { kind: "notFound", message: "File not found (404)" } },
      { type: "finished" },
    );
    fireEvent.click(await screen.findByRole("button", { name: "Open folder" }));
    expect(api.openFolder).toHaveBeenCalledWith("C:\\Downloads");
    fireEvent.click(screen.getByRole("button", { name: /^Retry failed/ }));
    await waitFor(() => expect(api.startDownloads).toHaveBeenCalledTimes(2));
    expect(api.startDownloads.mock.calls[1]?.[1]).toEqual([
      { id: 2, url: "https://example.com/b.pdf" },
    ]);
  });

  it("ignores a drop while downloading and stops on request", async () => {
    await renderApp();
    const send = await importAndStart();
    await drop({ type: "drop", paths: ["C:\\other.xlsx"] });
    expect(api.readSpreadsheet).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(api.stopDownloads).toHaveBeenCalledTimes(1);
    await send({ type: "canceled", id: 1 }, { type: "canceled", id: 2 }, { type: "finished" });
    expect(await screen.findByRole("button", { name: /^Download/ })).toBeTruthy();
  });

  it("shows why a run could not start", async () => {
    api.startDownloads.mockRejectedValue({ kind: "folderMissing", message: "This folder does not exist" });
    await renderApp();
    await importAndStart();
    expect((await screen.findByRole("alert")).textContent).toBe("This folder does not exist");
    expect(screen.getByRole("button", { name: /^Download all/ })).toBeTruthy();
  });

  it("asks before closing during a download, and only then", async () => {
    const preventDefault = vi.fn();
    const requestClose = () =>
      act(async () => {
        await Promise.all([...shell.close].map((handler) => handler({ preventDefault })));
      });
    await renderApp();
    await requestClose();
    expect(preventDefault).not.toHaveBeenCalled();

    await importAndStart();
    api.confirmClose.mockResolvedValueOnce(false);
    await requestClose();
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(shell.destroy).not.toHaveBeenCalled();

    api.confirmClose.mockResolvedValueOnce(true);
    await requestClose();
    expect(api.stopDownloads).toHaveBeenCalledTimes(1);
    expect(shell.destroy).toHaveBeenCalledTimes(1);
  });

  it("makes the page inert behind settings and returns focus to the gear", async () => {
    await renderApp();
    const gear = screen.getByRole("button", { name: "Settings" });
    fireEvent.click(gear);
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(document.querySelector("main")?.hasAttribute("inert")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.querySelector("main")?.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(gear);
  });
});
