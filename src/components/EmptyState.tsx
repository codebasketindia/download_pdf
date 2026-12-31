import styles from "./EmptyState.module.css";

interface EmptyStateProps {
  dragging: boolean;
  importing: boolean;
  onImport: () => void;
}

const CELL_COUNT = 42;

/** Decoration only: cells drawn as links, by position in the grid. */
const LIT_CELLS: Readonly<Record<number, string>> = {
  2: "PDF",
  7: "JPG",
  10: "PDF",
  15: "DOCX",
  19: "PNG",
  23: "ZIP",
  26: "PDF",
  30: "JPG",
  34: "XLSX",
  39: "PDF",
};

const CELLS = Array.from({ length: CELL_COUNT }, (_, index) => LIT_CELLS[index] ?? "");

export function EmptyState({ dragging, importing, onImport }: EmptyStateProps) {
  return (
    <div className={styles.area}>
      <div className={dragging ? `${styles.drop} ${styles.dragging}` : styles.drop}>
        <div className={styles.intro}>
          <h2 className={styles.headline}>{dragging ? "Drop to import" : "Drop your Excel file here"}</h2>
          <p className={styles.text}>
            Every column is checked for links. All the linked files then download into one folder.
          </p>
          <button type="button" className={styles.import} disabled={importing} onClick={onImport}>
            {importing ? (
              "Reading file…"
            ) : (
              <>
                <svg
                  aria-hidden="true"
                  width="20"
                  height="20"
                  viewBox="0 0 20 20"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                >
                  <path d="M10 3v14M3 10h14" />
                </svg>
                Import Excel file
              </>
            )}
          </button>
          <div className={styles.formats}>.xlsx, .xls, .csv, .ods and more</div>
        </div>
        <div className={styles.grid} aria-hidden="true">
          {CELLS.map((label, index) => (
            <div key={index} className={label ? `${styles.cell} ${styles.lit}` : styles.cell}>
              {label}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
