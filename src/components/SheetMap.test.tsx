// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { MapCell, SheetMapData } from "../state/selectors";
import { SheetMap } from "./SheetMap";

afterEach(cleanup);

const cell = (key: string, part: Partial<MapCell>): MapCell => ({
  key,
  hasLink: true,
  progress: 0,
  failed: false,
  ...part,
});

const data: SheetMapData = {
  columns: [
    { key: "a", label: "A", title: "Name" },
    { key: "b", label: "B", title: "Link" },
  ],
  rows: [
    { key: "2", label: "2", cells: [cell("a2", { hasLink: false }), cell("b2", { progress: 0.4 })] },
    { key: "3", label: "12345", cells: [cell("a3", { progress: 1 }), cell("b3", { failed: true })] },
  ],
};

it("summarises the map for screen readers", () => {
  render(<SheetMap data={data} />);
  expect(screen.getByRole("img").getAttribute("aria-label")).toBe(
    "Map of the sheet showing which cells hold links: 3 cells with links shown, 1 downloaded, 1 failed",
  );
});

it("fills link cells and marks failed cells with an icon", () => {
  const { container } = render(<SheetMap data={data} />);
  const fills = [...container.querySelectorAll<HTMLElement>('[data-state="link"] > div')];
  expect(fills.map((el) => el.style.transform)).toEqual(["scaleY(0.4)", "scaleY(1)"]);
  expect(container.querySelectorAll('[data-state="failed"] svg')).toHaveLength(1);
});

it("renders nothing without columns", () => {
  const { container } = render(<SheetMap data={{ columns: [], rows: [] }} />);
  expect(container.childElementCount).toBe(0);
});
