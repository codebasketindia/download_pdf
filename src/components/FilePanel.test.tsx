// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { AppState, LinkItem, LinkStatus } from "../state/types";
import { FilePanel } from "./FilePanel";

afterEach(cleanup);

const link = (id: number, status: LinkStatus): LinkItem => ({
  id,
  url: `https://example.com/${id}.pdf`,
  name: `${id}.pdf`,
  sheetName: "Sheet1",
  columnName: "Link",
  columnLetter: "B",
  cell: `B${id + 2}`,
  columnKey: "0:B",
  cells: [{ sheetIndex: 0, row: id + 1, col: 1 }],
  status,
  received: 0,
  total: null,
  progress: status === "done" ? 1 : 0,
  savedName: null,
  error: status === "failed" ? "No response" : null,
});

function setup(statuses: LinkStatus[], part: Partial<AppState> = {}) {
  const state: AppState = {
    phase: "ready",
    importing: false,
    stopping: false,
    fileName: "Book.xlsx",
    links: statuses.map((status, id) => link(id, status)),
    sheets: [{ name: "Sheet1", firstDataRow: 1, lastRow: statuses.length, lastCol: 1 }],
    columns: [{ key: "0:B", sheetIndex: 0, col: 1, letter: "B", name: "Link", count: statuses.length }],
    filter: "all",
    folder: "C:\\Files",
    runFolder: null,
    settingsOpen: false,
    notice: null,
    ...part,
  };
  const handlers = {
    onImport: vi.fn(),
    onOpenSettings: vi.fn(),
    onDownload: vi.fn(),
    onStop: vi.fn(),
    onRetry: vi.fn(),
    onOpenFolder: vi.fn(),
  };
  render(<FilePanel state={state} {...handlers} />);
  return handlers;
}

const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>("button", { name });
const status = () => screen.getByRole("status").textContent;

it("offers all files after an import", () => {
  const handlers = setup(["ready", "ready"]);
  expect(screen.getByRole("heading", { name: "Book.xlsx" })).toBeTruthy();
  expect(screen.getByText("2 links in 1 column")).toBeTruthy();
  expect(status()).toBe("2 files ready to download");
  fireEvent.click(button("Download all 2 files"));
  fireEvent.click(button(/Download folder/));
  fireEvent.click(button("Change file"));
  expect(handlers.onDownload).toHaveBeenCalledOnce();
  expect(handlers.onOpenSettings).toHaveBeenCalledOnce();
  expect(handlers.onImport).toHaveBeenCalledOnce();
});

it("uses the singular for one file", () => {
  setup(["ready"]);
  expect(screen.getByText("1 link in 1 column")).toBeTruthy();
  expect(status()).toBe("1 file ready to download");
  expect(button("Download 1 file")).toBeTruthy();
});

it("offers the remaining files after Stop", () => {
  setup(["done", "failed", "ready"]);
  expect(status()).toBe("1 downloaded, 1 failed");
  expect(button("Download remaining 2")).toBeTruthy();
});

it("shows Stop and keeps the percentage out of the live region", () => {
  const handlers = setup(["done", "waiting"], { phase: "downloading" });
  expect(status()).toBe("1 of 2 files downloaded");
  expect(screen.getByText("50%")).toBeTruthy();
  expect(button("Change file").disabled).toBe(true);
  fireEvent.click(button("Stop"));
  expect(handlers.onStop).toHaveBeenCalledOnce();
});

it("disables the button while stopping", () => {
  setup(["waiting"], { phase: "downloading", stopping: true });
  expect(button("Stopping…").disabled).toBe(true);
});

it("offers Retry failed and Open folder when finished", () => {
  const handlers = setup(["done", "failed"], { phase: "finished" });
  expect(status()).toBe("1 downloaded, 1 failed");
  fireEvent.click(button("Retry failed"));
  fireEvent.click(button("Open folder"));
  expect(handlers.onRetry).toHaveBeenCalledOnce();
  expect(handlers.onOpenFolder).toHaveBeenCalledOnce();
});

it("hides Retry failed when everything downloaded", () => {
  setup(["done", "done"], { phase: "finished" });
  expect(status()).toBe("2 of 2 files downloaded");
  expect(screen.getByText("100%")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Retry failed" })).toBeNull();
});

it("blocks file actions while importing", () => {
  setup(["ready"], { importing: true });
  expect(button("Change file").disabled).toBe(true);
  expect(button("Download 1 file").disabled).toBe(true);
});
