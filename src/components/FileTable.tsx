import { useVirtualizer } from "@tanstack/react-virtual";
import { memo, useLayoutEffect, useMemo, useRef } from "react";
import { badgeFor, formatBytes, getVisibleLinks } from "../state/selectors";
import { ALL_LINKS, type ColumnInfo, type LinkItem } from "../state/types";
import styles from "./FileTable.module.css";

/** 55px of content and a 1px line, as set in FileTable.module.css. */
const ROW_HEIGHT = 56;

interface FileTableProps {
  /** Every link in the file, not only those that match the filter. */
  links: LinkItem[];
  columns: ColumnInfo[];
  filter: string;
  onFilter: (filter: string) => void;
  running: boolean;
}

/** Adds the sheet name, the column letter or both where columns share a name. */
function columnLabels(columns: ColumnInfo[], links: LinkItem[]): Map<string, string> {
  const byName = new Map<string, ColumnInfo[]>();
  for (const column of columns) {
    const group = byName.get(column.name);
    if (group) group.push(column);
    else byName.set(column.name, [column]);
  }
  const labels = new Map<string, string>();
  if (byName.size === columns.length) {
    for (const column of columns) labels.set(column.key, column.name);
    return labels;
  }

  const sheetNames = new Map(links.map((link) => [link.columnKey, link.sheetName]));
  for (const [name, group] of byName) {
    for (const column of group) {
      const onSheet = group.filter((other) => other.sheetIndex === column.sheetIndex).length;
      const extra: string[] = [];
      if (onSheet < group.length) {
        extra.push(sheetNames.get(column.key) ?? `Sheet ${column.sheetIndex + 1}`);
      }
      if (onSheet > 1) extra.push(column.letter);
      labels.set(column.key, extra.length > 0 ? `${name} (${extra.join(", ")})` : name);
    }
  }
  return labels;
}

interface FilterButtonProps {
  label: string;
  count: number;
  pressed: boolean;
  onPick: () => void;
}

function FilterButton({ label, count, pressed, onPick }: FilterButtonProps) {
  return (
    <button
      type="button"
      className={styles.filter}
      aria-pressed={pressed}
      title={label}
      onClick={onPick}
    >
      <span className={styles.filterName}>{label}</span>{" "}
      <span className={styles.filterCount}>{count}</span>
    </button>
  );
}

function Status({ link, name, running }: { link: LinkItem; name: string; running: boolean }) {
  switch (link.status) {
    case "ready":
    case "waiting":
      return (
        <span className={styles.muted}>
          {running && link.status === "waiting" ? "Waiting" : "Ready"}
        </span>
      );
    case "downloading": {
      if (link.total === null) {
        const size = formatBytes(link.received);
        return (
          <div className={styles.live}>
            <div
              className={styles.track}
              role="progressbar"
              aria-label={`Downloading ${name}`}
              aria-valuetext={`${size} downloaded, total size unknown`}
            >
              <div className={styles.unknown} />
            </div>
            <span className={styles.amount}>{size}</span>
          </div>
        );
      }
      const percent = Math.floor(Math.min(1, Math.max(0, link.progress)) * 100);
      return (
        <div className={styles.live}>
          <div
            className={styles.track}
            role="progressbar"
            aria-label={`Downloading ${name}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
          >
            <div className={styles.fill} style={{ width: `${percent}%` }} />
          </div>
          <span className={styles.amount}>{percent}%</span>
        </div>
      );
    }
    case "done":
      return (
        <div className={styles.done}>
          <svg
            aria-hidden="true"
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="m3 8.5 3.2 3.2L13 4.8" />
          </svg>
          Downloaded
        </div>
      );
    case "failed": {
      const reason = link.error ? `Failed: ${link.error}` : "Failed";
      return (
        <div className={styles.failed}>
          <svg
            aria-hidden="true"
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          >
            <circle cx="8" cy="8" r="6.4" />
            <path d="M8 4.800v3.700M8 11v.1" />
          </svg>
          <span className={styles.reason} title={reason}>
            {reason}
          </span>
        </div>
      );
    }
  }
}

interface FileRowProps {
  link: LinkItem;
  /** One-based position in the whole table; the header is row 1. */
  rowIndex: number;
  running: boolean;
}

const FileRow = memo(function FileRow({ link, rowIndex, running }: FileRowProps) {
  const name = link.savedName ?? link.name;
  const more = link.cells.length - 1;
  return (
    <tr className={styles.row} aria-rowindex={rowIndex}>
      <th scope="row" className={styles.file}>
        <div className={styles.fileInner}>
          <span className={styles.badge}>{badgeFor(link)}</span>
          <span className={styles.name} title={link.url}>
            {name}
          </span>
        </div>
      </th>
      <td className={styles.muted}>
        <div
          className={styles.ellipsis}
          title={`${link.columnName} (${link.sheetName}, column ${link.columnLetter})`}
        >
          {link.columnName}
        </div>
      </td>
      <td className={styles.muted}>
        <div
          className={styles.address}
          title={
            more > 0
              ? `${link.sheetName}, ${link.cell}. Found in ${more + 1} cells.`
              : `${link.sheetName}, ${link.cell}`
          }
        >
          {more > 0 ? `${link.cell} +${more}` : link.cell}
        </div>
      </td>
      <td className={styles.status}>
        <Status link={link} name={name} running={running} />
      </td>
    </tr>
  );
});

/** Stands in for the rows that are scrolled out of view. */
function Spacer({ height }: { height: number }) {
  if (height <= 0) return null;
  return (
    <tr className={styles.spacer} aria-hidden="true">
      <td colSpan={4} style={{ height }} />
    </tr>
  );
}

export function FileTable({ links, columns, filter, onFilter, running }: FileTableProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const visible = useMemo(() => getVisibleLinks(links, filter), [links, filter]);
  const labels = useMemo(() => columnLabels(columns, links), [columns, links]);

  const virtualizer = useVirtualizer<HTMLDivElement, HTMLTableRowElement>({
    count: visible.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 10,
  });

  // `columns` changes only when a new file is imported.
  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [filter, columns]);

  const items = virtualizer.getVirtualItems();
  const before = items[0]?.start ?? 0;
  const after = virtualizer.getTotalSize() - (items[items.length - 1]?.end ?? 0);

  return (
    <section aria-label="Files" className={styles.panel}>
      <div role="group" aria-label="Show links by column" className={styles.filters}>
        <FilterButton
          label="All links"
          count={links.length}
          pressed={filter === ALL_LINKS}
          onPick={() => onFilter(ALL_LINKS)}
        />
        {columns.map((column) => (
          <FilterButton
            key={column.key}
            label={labels.get(column.key) ?? column.name}
            count={column.count}
            pressed={filter === column.key}
            onPick={() => onFilter(column.key)}
          />
        ))}
      </div>
      <div
        ref={scrollRef}
        className={styles.scroll}
        role="region"
        aria-label="List of files"
        tabIndex={0}
      >
        <table className={styles.table} aria-label="Files" aria-rowcount={visible.length + 1}>
          <thead>
            <tr aria-rowindex={1}>
              <th scope="col" className={styles.fileHead}>
                File
              </th>
              <th scope="col" className={styles.columnHead}>
                Excel column
              </th>
              <th scope="col" className={styles.cellHead}>
                Cell
              </th>
              <th scope="col" className={styles.statusHead}>
                Status
              </th>
            </tr>
          </thead>
          <tbody>
            <Spacer height={before} />
            {items.map((item) => {
              const link = visible[item.index];
              return link ? (
                <FileRow key={link.id} link={link} rowIndex={item.index + 2} running={running} />
              ) : null;
            })}
            <Spacer height={after} />
          </tbody>
        </table>
      </div>
    </section>
  );
}
