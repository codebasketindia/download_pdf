import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useState, type Ref } from "react";
import { isTauri } from "../lib/tauri";
import styles from "./TitleBar.module.css";

interface TitleBarProps {
  onOpenSettings: () => void;
  settingsRef?: Ref<HTMLButtonElement>;
}

type WindowAction = "minimize" | "toggleMaximize" | "close";

function runWindowAction(action: WindowAction): void {
  if (!isTauri()) return;
  getCurrentWindow()
    [action]()
    .catch((error: unknown) => console.error(`Window action "${action}" failed`, error));
}

/** Follows the real window state, also when it changes by snap or double-click. */
function useMaximized(): boolean {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!isTauri()) return;
    const appWindow = getCurrentWindow();
    let active = true;
    let unlisten: (() => void) | undefined;
    let latest = 0;

    const refresh = () => {
      const request = ++latest;
      appWindow
        .isMaximized()
        .then((value) => {
          if (active && request === latest) setMaximized(value);
        })
        .catch((error: unknown) => console.error("Could not read the window state", error));
    };

    refresh();
    appWindow
      .onResized(refresh)
      .then((stop) => {
        if (active) unlisten = stop;
        else stop();
      })
      .catch((error: unknown) => console.error("Could not follow the window size", error));

    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  return maximized;
}

export function TitleBar({ onOpenSettings, settingsRef }: TitleBarProps) {
  const maximized = useMaximized();
  const maximizeLabel = maximized ? "Restore" : "Maximize";

  return (
    // Tauri checks the pressed element itself, so every passive part has the attribute.
    <header className={styles.bar} data-tauri-drag-region>
      <svg className={styles.logo} aria-hidden="true" width="20" height="20" viewBox="0 0 20 20" fill="none">
        <rect x="1" y="1" width="8" height="8" rx="2" fill="var(--accent)" />
        <rect x="11" y="1" width="8" height="8" rx="2" fill="var(--line)" />
        <rect x="1" y="11" width="8" height="8" rx="2" fill="var(--line)" />
        <path
          d="M15 11v6m-3-2.800 3 3 3-3"
          stroke="var(--accent)"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <h1 className={styles.title} data-tauri-drag-region>
        Link Downloader
      </h1>
      <button
        ref={settingsRef}
        type="button"
        className={styles.settings}
        aria-label="Settings"
        title="Settings"
        onClick={onOpenSettings}
      >
        <svg
          aria-hidden="true"
          width="20"
          height="20"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="12" cy="12" r="3.2" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-2.8 1.17V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-2.9-1.1l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0-1.17-2.8H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.1-2.9l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 2.8-1.17V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 2.9 1.1l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0 1.17 2.8H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
        </svg>
      </button>
      <div className={styles.divider} data-tauri-drag-region />
      <div className={styles.controls}>
        <button
          type="button"
          className={styles.control}
          aria-label="Minimize"
          onClick={() => runWindowAction("minimize")}
        >
          <svg aria-hidden="true" width="10" height="10" viewBox="0 0 10 10" stroke="currentColor">
            <path d="M0 5.5h10" />
          </svg>
        </button>
        <button
          type="button"
          className={styles.control}
          aria-label={maximizeLabel}
          onClick={() => runWindowAction("toggleMaximize")}
        >
          <svg aria-hidden="true" width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor">
            {maximized ? (
              <>
                <rect x=".5" y="2.5" width="7" height="7" rx="1.5" />
                <path d="M2.5 .5H8A1.5 1.5 0 0 1 9.5 2v5.5" />
              </>
            ) : (
              <rect x=".5" y=".5" width="9" height="9" rx="2" />
            )}
          </svg>
        </button>
        <button
          type="button"
          className={`${styles.control} ${styles.close}`}
          aria-label="Close"
          onClick={() => runWindowAction("close")}
        >
          <svg aria-hidden="true" width="10" height="10" viewBox="0 0 10 10" stroke="currentColor">
            <path d="m0 0 10 10M10 0 0 10" />
          </svg>
        </button>
      </div>
    </header>
  );
}
