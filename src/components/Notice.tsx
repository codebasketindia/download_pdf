import styles from "./Notice.module.css";

interface NoticeProps {
  message: string;
  onDismiss: () => void;
}

export function Notice({ message, onDismiss }: NoticeProps) {
  return (
    <div className={styles.notice}>
      <svg
        aria-hidden="true"
        className={styles.icon}
        width="16"
        height="16"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      >
        <circle cx="8" cy="8" r="6.4" />
        <path d="M8 4.8v3.7M8 11v.1" />
      </svg>
      <div role="alert" className={styles.message}>
        {message}
      </div>
      <button
        type="button"
        className={styles.dismiss}
        aria-label="Dismiss message"
        title="Dismiss"
        onClick={onDismiss}
      >
        <svg aria-hidden="true" width="10" height="10" viewBox="0 0 10 10" stroke="currentColor">
          <path d="m0 0 10 10M10 0 0 10" />
        </svg>
      </button>
    </div>
  );
}
