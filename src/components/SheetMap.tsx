import { memo } from "react";
import type { MapCell, SheetMapData } from "../state/selectors";
import styles from "./SheetMap.module.css";

function describe(data: SheetMapData): string {
  const cells = data.rows.flatMap((row) => row.cells).filter((cell) => cell.hasLink);
  const failed = cells.filter((cell) => cell.failed).length;
  const done = cells.filter((cell) => !cell.failed && cell.progress >= 1).length;
  const parts = [`${cells.length} ${cells.length === 1 ? "cell" : "cells"} with links shown`];
  if (done > 0) parts.push(`${done} downloaded`);
  if (failed > 0) parts.push(`${failed} failed`);
  return `Map of the sheet showing which cells hold links: ${parts.join(", ")}`;
}

function Cell({ cell }: { cell: MapCell }) {
  if (!cell.hasLink) return <div className={styles.cell} />;
  if (cell.failed) {
    return (
      <div className={`${styles.cell} ${styles.failed}`} data-state="failed">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
          <path d="M8 3v6M8 12.9v.1" />
        </svg>
      </div>
    );
  }
  const progress = Math.min(1, Math.max(0, cell.progress));
  return (
    <div className={`${styles.cell} ${styles.link}`} data-state="link">
      <div className={styles.fill} style={{ transform: `scaleY(${progress})` }} />
    </div>
  );
}

export const SheetMap = memo(function SheetMap({ data }: { data: SheetMapData }) {
  if (data.columns.length === 0) return null;
  return (
    <div
      role="img"
      aria-label={describe(data)}
      className={styles.map}
      style={{
        gridTemplateColumns: `minmax(16px, max-content) repeat(${data.columns.length}, minmax(0, 1fr))`,
      }}
    >
      <div className={styles.label} />
      {data.columns.map((column) => (
        <div key={column.key} className={styles.label} title={column.title}>
          {column.label}
        </div>
      ))}
      {data.rows.map((row) => (
        <div key={row.key} className={styles.row}>
          <div className={styles.rowLabel} title={row.title}>{row.label}</div>
          {row.cells.map((cell) => (
            <Cell key={cell.key} cell={cell} />
          ))}
        </div>
      ))}
    </div>
  );
});
