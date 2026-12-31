import { type FormEvent, useEffect, useRef, useState } from "react";
import { errorOf, pickFolder, saveFolder } from "../lib/tauri";
import type { AppError } from "../state/types";
import styles from "./SettingsDialog.module.css";

export interface SettingsDialogProps {
  folder: string;
  onClose: () => void;
  onSaved: (path: string) => void;
  running?: boolean;
}

export function SettingsDialog({ folder, onClose, onSaved, running = false }: SettingsDialogProps) {
  const [draft, setDraft] = useState(folder);
  const [error, setError] = useState<AppError | null>(null);
  const [busy, setBusy] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // On the document, so the keys still work after a click outside the dialog.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (!busy) onClose();
        return;
      }
      const dialog = dialogRef.current;
      if (event.key !== "Tab" || !dialog) return;
      const items = [...dialog.querySelectorAll<HTMLElement>("input, button:not(:disabled)")];
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      const inside = dialog.contains(active);
      if (event.shiftKey && (!inside || active === first)) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && (!inside || active === last)) {
        event.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [busy, onClose]);

  const browse = async () => {
    setBusy(true);
    try {
      const picked = await pickFolder(draft);
      if (picked !== null) {
        setDraft(picked);
        setError(null);
      }
    } catch (e) {
      setError(errorOf(e));
    } finally {
      setBusy(false);
      inputRef.current?.focus();
    }
  };

  const save = async (create: boolean) => {
    if (busy) return;
    setBusy(true);
    try {
      const stored = await saveFolder(draft.trim(), create);
      onSaved(stored);
      onClose();
    } catch (e) {
      setError(errorOf(e));
      setBusy(false);
      inputRef.current?.focus();
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void save(false);
  };

  return (
    <div className={styles.overlay}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby="settings-title" className={styles.dialog}>
        <h2 id="settings-title" className={styles.title}>
          Settings
        </h2>
        <form className={styles.form} onSubmit={submit} aria-busy={busy}>
          <div className={styles.field}>
            <label htmlFor="folder-path" className={styles.label}>
              Download folder
            </label>
            <div className={styles.row}>
              <input
                ref={inputRef}
                id="folder-path"
                type="text"
                className={styles.input}
                value={draft}
                readOnly={busy}
                spellCheck={false}
                autoComplete="off"
                aria-invalid={error !== null}
                aria-describedby={error ? "folder-error folder-help" : "folder-help"}
                onChange={(event) => {
                  setDraft(event.target.value);
                  setError(null);
                }}
              />
              <button type="button" className={styles.browse} disabled={busy} onClick={() => void browse()}>
                Browse
              </button>
            </div>
            {error && (
              <div className={styles.errorRow}>
                <div id="folder-error" role="alert" className={styles.error}>
                  <svg
                    aria-hidden="true"
                    width="18"
                    height="18"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <circle cx="12" cy="12" r="9" />
                    <path d="M12 7.5V13M12 16.5v.01" />
                  </svg>
                  <span>{error.message}</span>
                </div>
                {error.kind === "folderMissing" && (
                  <button type="button" className={styles.create} disabled={busy} onClick={() => void save(true)}>
                    Create folder
                  </button>
                )}
              </div>
            )}
            <div id="folder-help" className={styles.help}>
              All files are saved here. The app remembers this folder for next time.
              {running && <div>Downloads are running. A new folder applies to the next run.</div>}
            </div>
          </div>
          <div className={styles.actions}>
            <button type="button" className={styles.cancel} disabled={busy} onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className={styles.save} disabled={busy}>
              Save
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
