import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import styles from "./App.module.css";
import { EmptyState } from "./components/EmptyState";
import { FilePanel } from "./components/FilePanel";
import { FileTable } from "./components/FileTable";
import { Notice } from "./components/Notice";
import { SettingsDialog } from "./components/SettingsDialog";
import { TitleBar } from "./components/TitleBar";
import { isSpreadsheetPath, UNSUPPORTED_FILE_MESSAGE } from "./lib/formats";
import { parseExcel } from "./lib/parseExcel";
import {
  confirmClose,
  errorOf,
  isTauri,
  loadFolder,
  openFolder,
  pickExcelFile,
  readSpreadsheet,
  startDownloads,
  stopDownloads,
} from "./lib/tauri";
import { initialState, reducer } from "./state/reducer";
import { failedIds, pendingIds } from "./state/selectors";
import type { AppState, DownloadEvent } from "./state/types";

/** Used when no animation frame arrives, for example in a minimised window. */
const FLUSH_FALLBACK_MS = 250;

/** A running download or an open dialog must not be disturbed by an import. */
const canImport = (state: AppState) => state.phase !== "downloading" && !state.settingsOpen;

const baseName = (path: string) => path.split(/[\\/]/).pop() || path;

/** Collects download events and hands them over at most once per frame. */
function useEventBatch(onFlush: (events: DownloadEvent[]) => void) {
  const queue = useRef<DownloadEvent[]>([]);
  const frame = useRef(0);
  const timer = useRef(0);

  const cancel = useCallback(() => {
    cancelAnimationFrame(frame.current);
    window.clearTimeout(timer.current);
    frame.current = 0;
    timer.current = 0;
  }, []);

  useEffect(() => cancel, [cancel]);

  return useCallback(
    (event: DownloadEvent) => {
      queue.current.push(event);
      if (timer.current) return;
      const flush = () => {
        cancel();
        const events = queue.current;
        queue.current = [];
        onFlush(events);
      };
      frame.current = requestAnimationFrame(flush);
      timer.current = window.setTimeout(flush, FLUSH_FALLBACK_MS);
    },
    [cancel, onFlush],
  );
}

export function App() {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [dragging, setDragging] = useState(false);
  const settingsRef = useRef<HTMLButtonElement>(null);
  const importNumber = useRef(0);
  const picking = useRef(false);
  const closing = useRef(false);

  // Window listeners and code after an await need the current state.
  const latest = useRef(state);
  useLayoutEffect(() => {
    latest.current = state;
  }, [state]);

  const showError = useCallback(
    (error: unknown) => dispatch({ type: "noticeShown", message: errorOf(error).message }),
    [],
  );

  const pushEvent = useEventBatch(
    useCallback((events: DownloadEvent[]) => dispatch({ type: "downloadEvents", events }), []),
  );

  const importFile = useCallback(async (path: string) => {
    if (!canImport(latest.current)) return;
    const number = ++importNumber.current;
    dispatch({ type: "importStarted" });
    try {
      const workbook = await parseExcel(await readSpreadsheet(path));
      // Only the newest import may change the list.
      if (number !== importNumber.current) return;
      dispatch({ type: "importSucceeded", fileName: baseName(path), workbook });
    } catch (error) {
      if (number !== importNumber.current) return;
      dispatch({ type: "importFailed", message: errorOf(error).message });
    }
  }, []);

  const chooseFile = async () => {
    if (picking.current || !canImport(state)) return;
    picking.current = true;
    try {
      const path = await pickExcelFile();
      if (path) await importFile(path);
    } catch (error) {
      showError(error);
    } finally {
      picking.current = false;
    }
  };

  const run = async (ids: number[]) => {
    if (state.phase === "downloading" || state.importing || ids.length === 0) return;
    const wanted = new Set(ids);
    const items = state.links.filter((l) => wanted.has(l.id)).map(({ id, url }) => ({ id, url }));
    dispatch({ type: "runStarted", ids });
    try {
      await startDownloads(state.folder, items, pushEvent);
    } catch (error) {
      dispatch({ type: "runRejected", message: errorOf(error).message });
    }
  };

  const stop = async () => {
    if (state.phase !== "downloading" || state.stopping) return;
    dispatch({ type: "stopRequested" });
    try {
      await stopDownloads();
    } catch (error) {
      showError(error);
    }
  };

  const showFolder = async () => {
    try {
      await openFolder(state.runFolder ?? state.folder);
    } catch (error) {
      showError(error);
    }
  };

  useEffect(() => {
    let active = true;
    loadFolder().then(
      (folder) => active && dispatch({ type: "folderLoaded", folder }),
      (error: unknown) => active && showError(error),
    );
    return () => {
      active = false;
    };
  }, [showError]);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;

    const dragDrop = getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (!active) return;
      const allowed = canImport(latest.current);
      setDragging(allowed && (payload.type === "enter" || payload.type === "over"));
      if (payload.type !== "drop" || !allowed || payload.paths.length === 0) return;
      const path = payload.paths.find(isSpreadsheetPath);
      if (path) void importFile(path);
      else dispatch({ type: "noticeShown", message: UNSUPPORTED_FILE_MESSAGE });
    });

    const appWindow = getCurrentWindow();
    const closeRequest = appWindow.onCloseRequested(async (event) => {
      if (!active || latest.current.phase !== "downloading") return;
      event.preventDefault();
      if (closing.current) return;
      closing.current = true;
      try {
        if (!(await confirmClose())) return;
        // Remove unfinished files first, but never trap the user in the app.
        await stopDownloads().catch(() => undefined);
        await appWindow.destroy();
      } catch (error) {
        showError(error);
      } finally {
        closing.current = false;
      }
    });

    // Registration is async, so the cleanup waits for it.
    dragDrop.catch(showError);
    closeRequest.catch(showError);
    return () => {
      active = false;
      for (const listener of [dragDrop, closeRequest]) {
        listener.then((unlisten) => unlisten()).catch(() => undefined);
      }
    };
  }, [importFile, showError]);

  // The gear is outside the inert area because the window controls beside it stay usable.
  useEffect(() => {
    const gear = settingsRef.current;
    if (!state.settingsOpen || !gear) return;
    gear.inert = true;
    return () => {
      gear.inert = false;
      gear.focus();
    };
  }, [state.settingsOpen]);

  const openSettings = () => dispatch({ type: "settingsOpened" });
  const closeSettings = () => dispatch({ type: "settingsClosed" });
  const hasFile = state.phase !== "empty";

  return (
    <div className={styles.app}>
      <TitleBar onOpenSettings={openSettings} settingsRef={settingsRef} />

      <main className={styles.main} inert={state.settingsOpen}>
        {state.notice !== null && (
          <Notice message={state.notice} onDismiss={() => dispatch({ type: "noticeDismissed" })} />
        )}

        {hasFile ? (
          <div className={styles.panels}>
            <FilePanel
              state={state}
              onImport={() => void chooseFile()}
              onOpenSettings={openSettings}
              onDownload={() => void run(pendingIds(state.links))}
              onStop={() => void stop()}
              onRetry={() => void run(failedIds(state.links))}
              onOpenFolder={() => void showFolder()}
            />
            <FileTable
              links={state.links}
              columns={state.columns}
              filter={state.filter}
              onFilter={(filter) => dispatch({ type: "filterChanged", filter })}
              running={state.phase === "downloading"}
            />
          </div>
        ) : (
          <EmptyState
            dragging={dragging}
            importing={state.importing}
            onImport={() => void chooseFile()}
          />
        )}

        {hasFile && dragging && (
          <div className={styles.dropOverlay} aria-hidden="true">
            Drop your Excel file here
          </div>
        )}
      </main>

      {state.settingsOpen && (
        <SettingsDialog
          folder={state.folder}
          onClose={closeSettings}
          onSaved={(folder) => dispatch({ type: "folderLoaded", folder })}
          running={state.phase === "downloading"}
        />
      )}
    </div>
  );
}
