import { useMemo } from "react";
import { buildSheetMap, getSummary } from "../state/selectors";
import type { AppState } from "../state/types";
import { SheetMap } from "./SheetMap";
import styles from "./FilePanel.module.css";

interface FilePanelProps {
  state: AppState;
  onImport: () => void;
  onOpenSettings: () => void;
  onDownload: () => void;
  onStop: () => void;
  onRetry: () => void;
  onOpenFolder: () => void;
}

const plural = (count: number, word: string) => (count === 1 ? word : `${word}s`);

/** Keeps long counts inside the narrowest panel. */
function sizeClass(text: string): string {
  if (text.length <= 4) return "";
  if (text.length === 5) return styles.big5 ?? "";
  if (text.length === 6) return styles.big6 ?? "";
  return styles.big7 ?? "";
}

export function FilePanel({
  state,
  onImport,
  onOpenSettings,
  onDownload,
  onStop,
  onRetry,
  onOpenFolder,
}: FilePanelProps) {
  const { phase, links, sheets, columns, importing, stopping } = state;
  const { total, done, failed, percent } = useMemo(() => getSummary(links), [links]);
  const map = useMemo(() => buildSheetMap(links, sheets, columns), [links, sheets, columns]);

  const running = phase === "downloading";
  const untouched = phase === "ready" && done === 0 && failed === 0;
  const big = untouched ? String(total) : `${percent}%`;

  let summary = `${done} of ${total} ${plural(total, "file")} downloaded`;
  if (untouched) summary = `${plural(total, "file")} ready to download`;
  else if (failed > 0 && !running) summary = `${done} downloaded, ${failed} failed`;

  let main = {
    label: total === 1 ? "Download 1 file" : `Download all ${total} files`,
    onClick: onDownload,
    disabled: importing || total === 0,
  };
  if (running) {
    main = { label: stopping ? "Stopping…" : "Stop", onClick: onStop, disabled: stopping };
  } else if (phase === "finished") {
    main = { label: "Open folder", onClick: onOpenFolder, disabled: false };
  } else if (!untouched) {
    main = {
      label: `Download remaining ${total - done}`,
      onClick: onDownload,
      disabled: importing || total === done,
    };
  }

  const small = phase === "finished" ? styles.actionSmall : "";

  return (
    <section aria-label="Excel file and download" className={styles.panel}>
      <div className={styles.header}>
        <div className={styles.file}>
          <h2 className={styles.name}>{state.fileName}</h2>
          <div className={styles.muted}>
            {total} {plural(total, "link")} in {columns.length} {plural(columns.length, "column")}
          </div>
        </div>
        <button type="button" className={styles.change} onClick={onImport} disabled={running || importing}>
          Change file
        </button>
      </div>

      <SheetMap data={map} />

      <div className={styles.progress}>
        {/* The count is part of the status text below, so it is read only once. */}
        <div className={`${styles.big} ${sizeClass(big)}`} aria-hidden={untouched || undefined}>
          {big}
        </div>
        <div role="status" aria-atomic="true" className={styles.summary}>
          {untouched && <span className="sr-only">{total} </span>}
          {summary}
        </div>
      </div>

      <button type="button" className={styles.folder} onClick={onOpenSettings}>
        <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" className={styles.folderIcon}>
          <path d="M3 6.5A1.5 1.5 0 0 1 4.500 5H9l2 2.500h8.500A1.500 1.500 0 0 1 21 9v9a1.500 1.500 0 0 1-1.500 1.500h-15A1.500 1.500 0 0 1 3 18z" />
        </svg>
        <span className={styles.folderText}>
          <span className={styles.folderLabel}>Download folder</span>
          <span className={styles.folderPath}>{state.folder || "Choose a folder"}</span>
        </span>
      </button>

      <div className={styles.actions}>
        {phase === "finished" && failed > 0 && (
          <button
            type="button"
            className={`${styles.action} ${styles.secondary} ${small}`}
            onClick={onRetry}
            disabled={importing}
          >
            Retry failed
          </button>
        )}
        {/* One element for every phase, so keyboard focus is kept when the label changes. */}
        <button
          key="main"
          type="button"
          className={`${styles.action} ${running ? styles.secondary : styles.primary} ${small}`}
          onClick={main.onClick}
          disabled={main.disabled}
        >
          {main.label}
        </button>
      </div>
    </section>
  );
}
