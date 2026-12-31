/**
 * Visual check of the production frontend with a fake Tauri backend.
 *
 *   node e2e/visual.cjs [output folder]
 *
 * Builds the frontend, imports a real .xlsx file, walks through every state and
 * saves screenshots. Needs Playwright with Chromium, which is not a project
 * dependency. Exits with an error on any failed check or page error.
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const XLSX = require("xlsx");
const { chromium } = require("playwright");

const root = path.resolve(__dirname, "..");
const output = path.resolve(process.argv[2] ?? fs.mkdtempSync(path.join(os.tmpdir(), "visual-")));
const BASE = "https://files.example.com/";

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = net.createServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });

const toBytes = (sheet) => {
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, "Purchases");
  return XLSX.write(book, { type: "buffer", bookType: "xlsx" });
};

/** Links as text in D, behind "View" in F and in HYPERLINK() formulas in H. */
function purchaseRecords() {
  const sheet = XLSX.utils.aoa_to_sheet([
    ["Order", "Date", "Supplier", "Invoice link", "Item", "Product photo", "Price", "Delivery note"],
    [1041, "2026-01-05", "Northwind", `${BASE}invoice-1041.pdf`, "Desk", "View", 240, null],
    [1042, "2026-01-06", "Contoso", `${BASE}invoice-1042.pdf`, "Lamp", "View", 35, null],
    [1043, "2026-01-07", "Fabrikam", `${BASE}invoice-1043.pdf`, "Chair", null, 120, null],
    [1044, "2026-01-08", "Northwind", `${BASE}invoice-1044.pdf`, "Shelf", "View", 80, null],
  ]);
  sheet.F2.l = { Target: `${BASE}item-photo-1041.jpg` };
  sheet.F3.l = { Target: `${BASE}item-photo-1042.jpg` };
  sheet.F5.l = { Target: `${BASE}item-photo-1044.png` };
  const formula = (name) => ({ t: "s", v: "Open", f: `HYPERLINK("${BASE}${name}","Open")` });
  sheet.H2 = formula("delivery-note-1041.pdf");
  sheet.H4 = formula("delivery-note-1043.docx");
  sheet.H5 = formula("delivery-note-1044.pdf");
  return toBytes(sheet);
}

const manyLinks = (count) =>
  toBytes(
    XLSX.utils.aoa_to_sheet([
      ["Number", "Document"],
      ...Array.from({ length: count }, (_, i) => [i + 1, `${BASE}document-${i + 1}.pdf`]),
    ]),
  );

/** Runs in the page before the app: the parts of Tauri's IPC that the app uses. */
function installFakeTauri({ files }) {
  let nextId = 1;
  const callbacks = new Map();
  const listeners = new Map();
  const fake = {
    pick: null,
    calls: [],
    channel: null,
    index: 0,
    send(...events) {
      for (const message of events) callbacks.get(fake.channel)?.({ index: fake.index++, message });
    },
    emit(event, payload) {
      for (const [id, item] of listeners) {
        if (item.event === event) callbacks.get(item.handler)?.({ event, id, payload });
      }
    },
  };
  const commands = {
    load_folder: () => "C:\\Users\\Office\\Downloads",
    save_folder: ({ path }) => path,
    read_spreadsheet: ({ path }) => {
      const encoded = files[path];
      if (!encoded) throw { kind: "cannotRead", message: "Cannot read this file" };
      return Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0)).buffer;
    },
    start_downloads: ({ onEvent }) => {
      fake.channel = onEvent.id;
      fake.index = 0;
    },
    stop_downloads: () => fake.send({ type: "finished" }),
    open_folder: () => undefined,
    "plugin:dialog|open": () => fake.pick,
    "plugin:window|is_maximized": () => false,
    "plugin:event|listen": ({ event, handler }) => {
      const id = nextId++;
      listeners.set(id, { event, handler });
      return id;
    },
    "plugin:event|unlisten": ({ eventId }) => void listeners.delete(eventId),
  };
  window.isTauri = true;
  window.__fake = fake;
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => undefined };
  window.__TAURI_INTERNALS__ = {
    metadata: {
      currentWindow: { label: "main" },
      currentWebview: { windowLabel: "main", label: "main" },
    },
    transformCallback(callback) {
      const id = nextId++;
      callbacks.set(id, callback);
      return id;
    },
    unregisterCallback: (id) => callbacks.delete(id),
    async invoke(command, args) {
      fake.calls.push(command);
      if (!(command in commands)) throw new Error(`Unexpected command: ${command}`);
      return commands[command](args ?? {});
    },
  };
}

/** Settings from tauri.conf.json, so anything they block shows up as an error here. */
const { csp, freezePrototype } = JSON.parse(
  fs.readFileSync(path.join(root, "src-tauri/tauri.conf.json"), "utf8"),
).app.security;
const cspHeader = Object.entries(csp)
  .map(([name, value]) => `${name} ${value}`)
  .join("; ");

async function main() {
  fs.mkdirSync(output, { recursive: true });
  const { build, preview } = await import("vite");
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "link-downloader-dist-"));
  const port = await freePort();
  await build({ root, logLevel: "warn", build: { outDir, emptyOutDir: true } });
  const server = await preview({
    root,
    logLevel: "warn",
    build: { outDir },
    preview: {
      host: "127.0.0.1",
      port,
      strictPort: true,
      headers: { "Content-Security-Policy": cspHeader },
    },
  });
  const browser = await chromium.launch();
  const files = {
    "C:\\Files\\Purchase records.xlsx": purchaseRecords().toString("base64"),
    "C:\\Files\\Large.xlsx": manyLinks(10_000).toString("base64"),
  };

  try {
    for (const [width, height] of [
      [1180, 760],
      [900, 640],
    ]) {
      const page = await browser.newPage({ viewport: { width, height } });
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
      await page.addInitScript(installFakeTauri, { files });
      if (freezePrototype) await page.addInitScript(() => void Object.freeze(Object.prototype));
      const response = await page.goto(`http://127.0.0.1:${port}/`);
      assert.equal(response.headers()["content-security-policy"], cspHeader);
      await page.evaluate(() => document.fonts.ready);

      const shot = async (name) => {
        await page.mouse.move(0, 0);
        await page.evaluate(() => document.activeElement?.blur());
        await page.waitForTimeout(350);
        await page.screenshot({ path: path.join(output, `app-${name}-${width}.png`) });
      };
      const send = (...events) => page.evaluate((list) => window.__fake.send(...list), events);
      const emit = (event, payload) =>
        page.evaluate(([e, p]) => window.__fake.emit(e, p), [event, payload]);
      const drop = (file) =>
        emit("tauri://drag-drop", { paths: [file], position: { x: 1, y: 1 } });
      const button = (name) => page.getByRole("button", { name });

      await button("Import Excel file").waitFor();
      await shot("empty");
      const dragged = { paths: ["C:\\Files\\Purchase records.xlsx"], position: { x: 1, y: 1 } };
      await emit("tauri://drag-enter", dragged);
      await shot("empty-dragging");
      await emit("tauri://drag-leave", null);
      await drop("C:\\Files\\photo.png");
      await page.getByRole("alert").waitFor();
      await shot("empty-notice");

      await page.evaluate(() => (window.__fake.pick = "C:\\Files\\Purchase records.xlsx"));
      await button("Import Excel file").click();
      await button("Download all 10 files").waitFor();
      assert.equal(await page.getByText("10 links in 3 columns").count(), 1);
      await shot("ready");

      await emit("tauri://drag-enter", dragged);
      await shot("ready-dragging");
      await emit("tauri://drag-leave", null);
      await drop("C:\\Files\\photo.png");
      await page.getByRole("alert").waitFor();
      await shot("ready-notice");
      await button("Dismiss message").click();

      await button("Settings").click();
      await page.getByRole("dialog").waitFor();
      await shot("settings");
      await page.keyboard.press("Escape");
      assert.equal(
        await page.evaluate(() => document.activeElement?.getAttribute("aria-label")),
        "Settings",
        "focus returns to the gear",
      );

      const ids = Array.from({ length: 10 }, (_, i) => i);
      const names = await page.evaluate(() =>
        [...document.querySelectorAll("tbody th span[title]")].map((e) => e.textContent),
      );
      assert.equal(names.length, 10);
      const done = (i) => ({ type: "done", id: firstId + i, fileName: names[i], received: 1000 });
      let firstId = 0;
      await page.evaluate(() => {
        const { invoke } = window.__TAURI_INTERNALS__;
        window.__TAURI_INTERNALS__.invoke = (command, args) => {
          if (command === "start_downloads") window.__fake.items = args.items;
          return invoke(command, args);
        };
      });
      await button("Download all 10 files").click();
      await button("Stop").waitFor();
      firstId = await page.evaluate(() => window.__fake.items[0].id);

      await send(...ids.slice(0, 7).map((i) => ({ type: "started", id: firstId + i })));
      await send(...[0, 1, 2, 3].map(done));
      await send(
        ...[720, 450, 180].map((received, i) => ({
          type: "progress",
          id: firstId + 4 + i,
          received,
          total: 1000,
        })),
      );
      await shot("downloading");
      await send(...[4, 5, 6, 7, 9].map(done));
      await send(
        {
          type: "failed",
          id: firstId + 8,
          error: { kind: "noResponse", message: "No response from server" },
        },
        { type: "finished" },
      );
      await button("Open folder").waitFor();
      await button("Retry failed").waitFor();
      await shot("finished");

      await drop("C:\\Files\\Large.xlsx");
      await button("Download all 10000 files").waitFor();
      await shot("large");
      const scroll = await page.evaluate(async () => {
        const area = document.querySelector("table").parentElement;
        const gaps = [];
        let rows = 0;
        let previous = await new Promise(requestAnimationFrame);
        for (let i = 0; i < 120; i++) {
          area.scrollTop += 400;
          const now = await new Promise(requestAnimationFrame);
          gaps.push(now - previous);
          previous = now;
          rows = Math.max(rows, document.querySelectorAll("tbody tr").length);
        }
        area.scrollTop = area.scrollHeight;
        await new Promise((resolve) => setTimeout(resolve, 200));
        gaps.sort((a, b) => a - b);
        const box = area.getBoundingClientRect();
        const names = [...area.querySelectorAll("tbody th")]
          .filter((e) => e.getBoundingClientRect().top < box.bottom)
          .map((e) => e.textContent);
        return { p95: gaps[Math.floor(gaps.length * 0.95)], max: gaps.at(-1), rows, last: names.at(-1) };
      });
      console.log(`${width}x${height} 10,000 links:`, scroll);
      assert.ok(scroll.rows < 100, "only visible rows are rendered");
      assert.ok(scroll.p95 < 50, "scrolling stays smooth");
      assert.match(scroll.last, /document-10000\.pdf/);
      await shot("large-end");

      assert.deepEqual(errors, [], "no page errors");
      await page.close();
    }
    console.log(`Screenshots: ${output}`);
  } finally {
    await browser.close();
    await new Promise((resolve) => server.httpServer.close(resolve));
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
