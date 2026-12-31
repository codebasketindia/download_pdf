import { describe, expect, it } from "vitest";
import { initialState, reducer } from "./reducer";
import { ALL_LINKS } from "./types";
import type { AppState, DownloadEvent, ParsedLink, ParsedWorkbook } from "./types";

function link(id: number): ParsedLink {
  return {
    id,
    url: `https://example.com/${id}.pdf`,
    name: `${id}.pdf`,
    sheetName: "S",
    columnName: "Link",
    columnLetter: "A",
    cell: `A${id + 2}`,
    columnKey: "0:A",
    cells: [{ sheetIndex: 0, row: id + 1, col: 0 }],
  };
}

function workbook(count: number): ParsedWorkbook {
  return {
    links: Array.from({ length: count }, (_, i) => link(i)),
    sheets: [{ name: "S", firstDataRow: 1, lastRow: count, lastCol: 0 }],
    columns: [{ key: "0:A", sheetIndex: 0, col: 0, letter: "A", name: "Link", count }],
  };
}

const imported = (count: number): AppState =>
  reducer(
    { ...initialState, folder: "C:\\Files" },
    { type: "importSucceeded", fileName: "a.xlsx", workbook: workbook(count) },
  );
const running = (count: number): AppState =>
  reducer(imported(count), { type: "runStarted", ids: Array.from({ length: count }, (_, i) => i) });
const send = (state: AppState, ...events: DownloadEvent[]): AppState =>
  reducer(state, { type: "downloadEvents", events });
const error = { kind: "http", message: "Not found (404)" };
const statuses = (state: AppState) => state.links.map((item) => item.status);

describe("import", () => {
  it("replaces the list and resets the view", () => {
    const before = { ...imported(3), filter: "0:A", notice: "old", importing: true };
    const state = reducer(before, {
      type: "importSucceeded",
      fileName: "b.xlsx",
      workbook: workbook(1),
    });
    expect(state).toMatchObject({
      phase: "ready",
      importing: false,
      fileName: "b.xlsx",
      filter: ALL_LINKS,
      notice: null,
      folder: "C:\\Files",
    });
    expect(state.links).toEqual([
      { ...link(0), status: "ready", received: 0, total: null, progress: 0, savedName: null, error: null },
    ]);
  });

  it("keeps the previous list when an import fails", () => {
    const before = reducer(imported(2), { type: "importStarted" });
    expect(before.importing).toBe(true);
    const state = reducer(before, { type: "importFailed", message: "Bad file" });
    expect(state).toEqual({ ...before, importing: false, notice: "Bad file" });
    expect(state.links).toBe(before.links);
  });

  it("does not replace the list during a run", () => {
    const before = running(2);
    expect(reducer(before, { type: "importStarted" })).toBe(before);
    const state = reducer(
      { ...before, importing: true },
      { type: "importSucceeded", fileName: "b.xlsx", workbook: workbook(1) },
    );
    expect(state).toEqual(before);
  });
});

describe("run", () => {
  it("queues only the given ids and keeps the other rows", () => {
    const before = send(
      running(3),
      { type: "done", id: 0, fileName: "0.pdf", received: 5 },
      { type: "failed", id: 1, error },
      { type: "failed", id: 2, error },
      { type: "finished" },
    );
    expect(before.phase).toBe("finished");
    const state = reducer({ ...before, folder: "D:\\New" }, { type: "runStarted", ids: [1] });
    expect(state).toMatchObject({ phase: "downloading", runFolder: "D:\\New" });
    expect(statuses(state)).toEqual(["done", "waiting", "failed"]);
    expect(state.links[1]).toMatchObject({ received: 0, total: null, progress: 0, error: null });
    expect(state.links[0]).toBe(before.links[0]);
    expect(state.links[2]).toBe(before.links[2]);
  });

  it("ignores a run without known ids and a second run", () => {
    const ready = imported(1);
    expect(reducer(ready, { type: "runStarted", ids: [] })).toBe(ready);
    expect(reducer(ready, { type: "runStarted", ids: [9] })).toBe(ready);
    const active = running(2);
    expect(reducer(active, { type: "runStarted", ids: [0] })).toBe(active);
  });

  it("puts waiting links back when Rust rejects the run", () => {
    const state = reducer(running(2), { type: "runRejected", message: "Folder is missing" });
    expect(state).toMatchObject({ phase: "ready", stopping: false, notice: "Folder is missing" });
    expect(statuses(state)).toEqual(["ready", "ready"]);
  });

  it("marks stopping only during a run", () => {
    expect(reducer(running(1), { type: "stopRequested" }).stopping).toBe(true);
    const ready = imported(1);
    expect(reducer(ready, { type: "stopRequested" })).toBe(ready);
  });
});

describe("download events", () => {
  it("applies a batch and changes only the touched rows", () => {
    const before = running(3);
    const state = send(
      before,
      { type: "started", id: 1 },
      { type: "name", id: 1, fileName: "invoice (1).pdf" },
      { type: "progress", id: 1, received: 25, total: 100 },
      { type: "progress", id: 1, received: 50, total: 100 },
    );
    expect(state.links[1]).toMatchObject({
      status: "downloading",
      savedName: "invoice (1).pdf",
      received: 50,
      total: 100,
      progress: 0.5,
    });
    expect(state.links[0]).toBe(before.links[0]);
    expect(state.links[2]).toBe(before.links[2]);
    expect(before.links[1]?.status).toBe("waiting");
  });

  it("clamps progress and uses 0 while the size is unknown", () => {
    const progressFor = (received: number, total: number | null) =>
      send(running(1), { type: "progress", id: 0, received, total }).links[0]?.progress;
    expect(progressFor(150, 100)).toBe(1);
    expect(progressFor(150, null)).toBe(0);
    expect(progressFor(0, 0)).toBe(0);
  });

  it("returns the same state when nothing changed", () => {
    const before = send(running(1), { type: "progress", id: 0, received: 5, total: 10 });
    expect(send(before, { type: "progress", id: 0, received: 5, total: 10 })).toBe(before);
    expect(send(before, { type: "started", id: 99 })).toBe(before);
    expect(send(before)).toBe(before);
  });

  it("resets progress when a download restarts", () => {
    const state = send(
      running(1),
      { type: "started", id: 0 },
      { type: "progress", id: 0, received: 5, total: 10 },
      { type: "started", id: 0 },
    );
    expect(state.links[0]).toMatchObject({
      status: "downloading",
      received: 0,
      total: null,
      progress: 0,
    });
  });

  it("stores done and failed results", () => {
    const state = send(
      running(2),
      { type: "done", id: 0, fileName: "x.pdf", received: 7 },
      { type: "progress", id: 1, received: 5, total: 10 },
      { type: "failed", id: 1, error },
    );
    expect(state.links[0]).toMatchObject({
      status: "done",
      progress: 1,
      received: 7,
      total: 7,
      savedName: "x.pdf",
    });
    expect(state.links[1]).toMatchObject({ status: "failed", progress: 0, error: error.message });
    expect(state.phase).toBe("downloading");
  });

  it("goes back to ready after Stop", () => {
    const stopping = reducer(running(3), { type: "stopRequested" });
    const state = send(
      stopping,
      { type: "done", id: 0, fileName: "0.pdf", received: 1 },
      { type: "name", id: 1, fileName: "1.pdf" },
      { type: "progress", id: 1, received: 5, total: 10 },
      { type: "canceled", id: 1 },
      { type: "finished" },
    );
    expect(state).toMatchObject({ phase: "ready", stopping: false });
    expect(statuses(state)).toEqual(["done", "ready", "ready"]);
    expect(state.links[1]).toMatchObject({ savedName: null, received: 0, total: null, progress: 0 });
  });

  it("is finished when nothing is left, even with failures", () => {
    const state = send(
      running(2),
      { type: "done", id: 0, fileName: "0.pdf", received: 1 },
      { type: "failed", id: 1, error },
      { type: "finished" },
    );
    expect(state.phase).toBe("finished");
  });

  it("ignores late events", () => {
    const state = send(
      running(1),
      { type: "done", id: 0, fileName: "0.pdf", received: 1 },
      { type: "progress", id: 0, received: 0, total: 1 },
      { type: "finished" },
      { type: "failed", id: 0, error },
    );
    expect(statuses(state)).toEqual(["done"]);
    expect(send(state, { type: "started", id: 0 }, { type: "finished" })).toBe(state);
  });

  it("finds links whose id is not their position", () => {
    const base = running(3);
    const reversed = { ...base, links: base.links.slice().reverse() };
    const state = send(reversed, { type: "started", id: 0 });
    expect(statuses(state)).toEqual(["waiting", "waiting", "downloading"]);
  });
});

it("handles settings, folder, filter and notice", () => {
  let state = reducer(initialState, { type: "settingsOpened" });
  expect(state.settingsOpen).toBe(true);
  state = reducer(state, { type: "settingsClosed" });
  state = reducer(state, { type: "folderLoaded", folder: "D:\\X" });
  state = reducer(state, { type: "filterChanged", filter: "0:B" });
  state = reducer(state, { type: "noticeShown", message: "Hi" });
  expect(state).toEqual({ ...initialState, folder: "D:\\X", filter: "0:B", notice: "Hi" });
  expect(reducer(state, { type: "noticeDismissed" }).notice).toBeNull();
});
