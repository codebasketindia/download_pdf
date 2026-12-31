// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TitleBar } from "./TitleBar";

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(),
  getCurrentWindow: vi.fn(),
  appWindow: {
    minimize: vi.fn(),
    toggleMaximize: vi.fn(),
    close: vi.fn(),
    isMaximized: vi.fn(),
    onResized: vi.fn(),
  },
  unlisten: vi.fn(),
}));

vi.mock("../lib/tauri", () => ({ isTauri: mocks.isTauri }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: mocks.getCurrentWindow }));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.isTauri.mockReturnValue(true);
  mocks.getCurrentWindow.mockReturnValue(mocks.appWindow);
  mocks.appWindow.minimize.mockResolvedValue(undefined);
  mocks.appWindow.toggleMaximize.mockResolvedValue(undefined);
  mocks.appWindow.close.mockResolvedValue(undefined);
  mocks.appWindow.isMaximized.mockResolvedValue(false);
  mocks.appWindow.onResized.mockResolvedValue(mocks.unlisten);
});

afterEach(cleanup);

const button = (name: string) => screen.getByRole("button", { name });

it("runs the window actions", async () => {
  render(<TitleBar onOpenSettings={() => {}} />);
  await userEvent.click(button("Minimize"));
  await userEvent.click(button("Maximize"));
  await userEvent.click(button("Close"));
  expect(mocks.appWindow.minimize).toHaveBeenCalledOnce();
  expect(mocks.appWindow.toggleMaximize).toHaveBeenCalledOnce();
  expect(mocks.appWindow.close).toHaveBeenCalledOnce();
});

it("switches between Maximize and Restore when the window is resized", async () => {
  const { unmount } = render(<TitleBar onOpenSettings={() => {}} />);
  await act(async () => {});
  expect(button("Maximize")).toBeTruthy();

  const onResize = mocks.appWindow.onResized.mock.calls[0]?.[0] as () => void;
  mocks.appWindow.isMaximized.mockResolvedValue(true);
  await act(async () => onResize());
  expect(button("Restore")).toBeTruthy();

  unmount();
  expect(mocks.unlisten).toHaveBeenCalledOnce();
});

it("opens the settings and exposes the gear button", async () => {
  const onOpenSettings = vi.fn();
  const ref = { current: null as HTMLButtonElement | null };
  render(<TitleBar onOpenSettings={onOpenSettings} settingsRef={ref} />);
  await userEvent.click(button("Settings"));
  expect(onOpenSettings).toHaveBeenCalledOnce();
  expect(ref.current).toBe(button("Settings"));
});

it("marks the bar and the title as drag regions, not the buttons", () => {
  render(<TitleBar onOpenSettings={() => {}} />);
  expect(screen.getByRole("banner").hasAttribute("data-tauri-drag-region")).toBe(true);
  expect(screen.getByRole("heading").hasAttribute("data-tauri-drag-region")).toBe(true);
  for (const item of screen.getAllByRole("button")) {
    expect(item.hasAttribute("data-tauri-drag-region")).toBe(false);
  }
});

it("works outside Tauri", async () => {
  mocks.isTauri.mockReturnValue(false);
  render(<TitleBar onOpenSettings={() => {}} />);
  await userEvent.click(button("Close"));
  expect(mocks.getCurrentWindow).not.toHaveBeenCalled();
});
