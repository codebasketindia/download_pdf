// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { EmptyState } from "./EmptyState";

afterEach(cleanup);

it("imports a file from the button", async () => {
  const onImport = vi.fn();
  render(<EmptyState dragging={false} importing={false} onImport={onImport} />);
  expect(screen.getByRole("heading", { name: "Drop your Excel file here" })).toBeTruthy();
  expect(screen.getByText(".xlsx, .xls, .csv, .ods and more")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Import Excel file" }));
  expect(onImport).toHaveBeenCalledOnce();
});

it("disables the button while a file is read", async () => {
  const onImport = vi.fn();
  render(<EmptyState dragging={false} importing onImport={onImport} />);
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "Reading file…" });
  expect(button.disabled).toBe(true);
  await userEvent.click(button);
  expect(onImport).not.toHaveBeenCalled();
});

it("says that the file can be dropped while dragging", () => {
  render(<EmptyState dragging importing={false} onImport={() => {}} />);
  expect(screen.getByRole("heading", { name: "Drop to import" })).toBeTruthy();
});

it("draws 42 decorative cells hidden from assistive technology", () => {
  const { container } = render(<EmptyState dragging={false} importing={false} onImport={() => {}} />);
  const grid = container.querySelector("div[aria-hidden='true']");
  expect(grid?.children).toHaveLength(42);
  expect(grid?.children[2]?.textContent).toBe("PDF");
  expect(grid?.children[34]?.textContent).toBe("XLSX");
});
