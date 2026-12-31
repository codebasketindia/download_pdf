import { ALL_LINKS } from "./types";
import type { Action, AppState, DownloadEvent, LinkItem, ParsedLink } from "./types";

export const initialState: AppState = {
  phase: "empty",
  importing: false,
  stopping: false,
  fileName: null,
  links: [],
  sheets: [],
  columns: [],
  filter: ALL_LINKS,
  folder: "",
  runFolder: null,
  settingsOpen: false,
  notice: null,
};

const IDLE = {
  status: "ready",
  received: 0,
  total: null,
  progress: 0,
  savedName: null,
  error: null,
} as const;

function toItem(link: ParsedLink): LinkItem {
  return { ...link, ...IDLE };
}

function isActive(item: LinkItem): boolean {
  return item.status === "waiting" || item.status === "downloading";
}

function releaseActive(links: LinkItem[]): LinkItem[] {
  return links.map((item) => (isActive(item) ? { ...item, ...IDLE } : item));
}

function phaseAfterRun(links: LinkItem[]): "ready" | "finished" {
  return links.some((item) => item.status === "ready") ? "ready" : "finished";
}

/** An id is normally the index in the list; the search is only a fallback. */
function indexOfId(links: LinkItem[], id: number): number {
  return links[id]?.id === id ? id : links.findIndex((item) => item.id === id);
}

function applyToItem(
  item: LinkItem,
  event: Exclude<DownloadEvent, { type: "finished" }>,
): LinkItem {
  switch (event.type) {
    case "started":
      // Also sent when a download restarts after an automatic retry.
      return { ...item, status: "downloading", received: 0, total: null, progress: 0, error: null };
    case "name":
      return item.savedName === event.fileName ? item : { ...item, savedName: event.fileName };
    case "progress": {
      const { received, total } = event;
      if (item.status === "downloading" && item.received === received && item.total === total) {
        return item;
      }
      const progress =
        total !== null && total > 0 ? Math.min(1, Math.max(0, received / total)) : 0;
      return { ...item, status: "downloading", received, total, progress };
    }
    case "done":
      return {
        ...item,
        status: "done",
        received: event.received,
        total: event.received,
        progress: 1,
        savedName: event.fileName,
        error: null,
      };
    case "failed":
      return { ...item, status: "failed", progress: 0, error: event.error.message };
    case "canceled":
      return { ...item, ...IDLE };
  }
}

function applyEvents(state: AppState, events: DownloadEvent[]): AppState {
  // Outside a run every event is a late one.
  if (state.phase !== "downloading") return state;

  let links = state.links;
  for (const event of events) {
    if (event.type === "finished") {
      links = releaseActive(links);
      return { ...state, links, stopping: false, phase: phaseAfterRun(links) };
    }
    const index = indexOfId(links, event.id);
    const item = links[index];
    if (!item || !isActive(item)) continue;
    const next = applyToItem(item, event);
    if (next === item) continue;
    if (links === state.links) links = links.slice();
    links[index] = next;
  }
  return links === state.links ? state : { ...state, links };
}

export function reducer(state: AppState, action: Action): AppState {
  switch (action.type) {
    case "folderLoaded":
      return { ...state, folder: action.folder };

    case "importStarted":
      if (state.phase === "downloading") return state;
      return { ...state, importing: true, notice: null };

    case "importSucceeded":
      // The list of a running download must not be replaced.
      if (state.phase === "downloading") return { ...state, importing: false };
      return {
        ...state,
        phase: "ready",
        importing: false,
        stopping: false,
        fileName: action.fileName,
        links: action.workbook.links.map(toItem),
        sheets: action.workbook.sheets,
        columns: action.workbook.columns,
        filter: ALL_LINKS,
        runFolder: null,
        notice: null,
      };

    case "importFailed":
      return { ...state, importing: false, notice: action.message };

    case "filterChanged":
      return { ...state, filter: action.filter };

    case "runStarted": {
      if (state.phase === "downloading") return state;
      const ids = new Set(action.ids);
      if (!state.links.some((item) => ids.has(item.id))) return state;
      return {
        ...state,
        phase: "downloading",
        stopping: false,
        runFolder: state.folder,
        notice: null,
        links: state.links.map((item) =>
          ids.has(item.id) ? { ...item, ...IDLE, status: "waiting" } : item,
        ),
      };
    }

    case "downloadEvents":
      return applyEvents(state, action.events);

    case "runRejected": {
      if (state.phase !== "downloading") return { ...state, notice: action.message };
      const links = releaseActive(state.links);
      return {
        ...state,
        links,
        stopping: false,
        phase: phaseAfterRun(links),
        notice: action.message,
      };
    }

    case "stopRequested":
      return state.phase === "downloading" ? { ...state, stopping: true } : state;

    case "settingsOpened":
      return { ...state, settingsOpen: true };

    case "settingsClosed":
      return { ...state, settingsOpen: false };

    case "noticeShown":
      return { ...state, notice: action.message };

    case "noticeDismissed":
      return { ...state, notice: null };
  }
}
