// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { pickFolder, saveFolder } from "../lib/tauri";
import { SettingsDialog } from "./SettingsDialog";

vi.mock("../lib/tauri", () => ({
  pickFolder: vi.fn(),
  saveFolder: vi.fn(),
  errorOf: (e: unknown) => e,
}));

const pick = vi.mocked(pickFolder);
const save = vi.mocked(saveFolder);
const missing = { kind: "folderMissing", message: "This folder does not exist" };

function setup(running = false) {
  const onClose = vi.fn();
  const onSaved = vi.fn();
  render(<SettingsDialog folder={"C:\\Files"} onClose={onClose} onSaved={onSaved} running={running} />);
  return { onClose, onSaved, user: userEvent.setup(), input: screen.getByLabelText<HTMLInputElement>("Download folder") };
}
const button = (name: string) => screen.getByRole<HTMLButtonElement>("button", { name });

beforeEach(() => {
  pick.mockReset();
  save.mockReset();
});
afterEach(cleanup);

test("focuses the input and traps Tab in both directions", async () => {
  const { user, input } = setup();
  expect(document.activeElement).toBe(input);
  await user.tab({ shift: true });
  expect(document.activeElement).toBe(button("Save"));
  await user.tab();
  expect(document.activeElement).toBe(input);
});

test("Escape and Cancel close without saving", async () => {
  const { user, onClose } = setup();
  await user.keyboard("{Escape}");
  expect(onClose).toHaveBeenCalledTimes(1);
  await user.click(button("Cancel"));
  expect(onClose).toHaveBeenCalledTimes(2);
  expect(save).not.toHaveBeenCalled();
});

test("Enter saves the trimmed path and reports the stored one", async () => {
  save.mockResolvedValue("D:\\Stored");
  const { user, input, onSaved, onClose } = setup();
  await user.clear(input);
  await user.type(input, " D:\\New {Enter}");
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith("D:\\Stored"));
  expect(save).toHaveBeenCalledWith("D:\\New", false);
  expect(onClose).toHaveBeenCalledOnce();
});

test("buttons are disabled and Escape is ignored while saving", async () => {
  let finish: (path: string) => void = () => {};
  save.mockReturnValue(new Promise((resolve) => (finish = resolve)));
  const { user, onClose, onSaved } = setup();
  await user.click(button("Save"));
  for (const name of ["Browse", "Cancel", "Save"]) expect(button(name).disabled).toBe(true);
  await user.keyboard("{Escape}");
  expect(onClose).not.toHaveBeenCalled();
  finish("C:\\Files");
  await waitFor(() => expect(onSaved).toHaveBeenCalled());
});

test("offers to create a missing folder", async () => {
  save.mockRejectedValueOnce(missing).mockResolvedValueOnce("C:\\Files");
  const { user, onSaved } = setup();
  await user.click(button("Save"));
  expect((await screen.findByRole("alert")).textContent).toBe(missing.message);
  expect(onSaved).not.toHaveBeenCalled();
  await user.click(button("Create folder"));
  expect(save).toHaveBeenLastCalledWith("C:\\Files", true);
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith("C:\\Files"));
});

test("typing clears the error; other errors have no create button", async () => {
  save.mockRejectedValue({ kind: "cannotWrite", message: "Cannot write to this folder" });
  const { user, input } = setup();
  await user.click(button("Save"));
  await screen.findByRole("alert");
  expect(screen.queryByRole("button", { name: "Create folder" })).toBeNull();
  await user.type(input, "x");
  expect(screen.queryByRole("alert")).toBeNull();
});

test("Browse fills the input and canceling keeps it", async () => {
  pick.mockResolvedValueOnce("E:\\Picked").mockResolvedValueOnce(null);
  const { user, input } = setup();
  await user.click(button("Browse"));
  await waitFor(() => expect(input.value).toBe("E:\\Picked"));
  await user.click(button("Browse"));
  expect(pick).toHaveBeenLastCalledWith("E:\\Picked");
  expect(input.value).toBe("E:\\Picked");
});

test("shows the next-run note only while downloads run", () => {
  setup();
  expect(screen.queryByText(/next run/)).toBeNull();
  cleanup();
  setup(true);
  expect(screen.getByText(/next run/)).toBeTruthy();
});
