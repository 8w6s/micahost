// Pure state logic for the multi-file editor tab bar.
//
// The panel component owns the DOM, Monaco models and file contents; this
// module only tracks which files are open, which one is active, and how
// open/close/rename/delete/move operations reshape that list. Keeping it
// pure (every function returns a new state) makes the tricky parts —
// focus-existing-tab, next-tab-after-close, folder-prefix renames —
// unit-testable without a browser.

export interface EditorTab {
  /** Normalized absolute path, e.g. "/plugins/EssentialsX/config.yml". */
  path: string;
  /** Display name (basename of path). */
  name: string;
  dirty: boolean;
  /** Last save error for this tab, cleared on a successful save/edit. */
  error: string | null;
}

export interface EditorTabsState {
  tabs: EditorTab[];
  activePath: string | null;
}

export const emptyEditorTabs: EditorTabsState = { tabs: [], activePath: null };

/** L2: hard cap on open editor tabs (Monaco models + contents in memory). */
export const MAX_EDITOR_TABS = 20;

/** "/a//b/../c" style inputs collapse to a clean absolute path. */
export function normalizeEditorPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.replaceAll('\\', '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts.length ? `/${parts.join('/')}` : '/';
}

export function editorPathBasename(path: string): string {
  const normalized = normalizeEditorPath(path);
  return normalized === '/' ? '/' : normalized.slice(normalized.lastIndexOf('/') + 1);
}

/** Join a directory ("/" or "/plugins") with a child name or sub-path. */
export function joinEditorPath(directory: string, name: string): string {
  return normalizeEditorPath(`${normalizeEditorPath(directory)}/${name}`);
}

export function findTab(state: EditorTabsState, path: string): EditorTab | null {
  const normalized = normalizeEditorPath(path);
  return state.tabs.find((tab) => tab.path === normalized) ?? null;
}

export function activeTab(state: EditorTabsState): EditorTab | null {
  return state.activePath ? findTab(state, state.activePath) : null;
}

/**
 * Open a file, or focus its tab when it is already open (never duplicates,
 * never resets the dirty flag of an existing tab).
 */
export function openTab(
  state: EditorTabsState,
  path: string,
): { state: EditorTabsState; created: boolean; capped: boolean } {
  const normalized = normalizeEditorPath(path);
  if (findTab(state, normalized)) {
    return { state: { tabs: state.tabs, activePath: normalized }, created: false, capped: false };
  }
  if (state.tabs.length >= MAX_EDITOR_TABS) {
    return { state, created: false, capped: true };
  }
  const tab: EditorTab = {
    path: normalized,
    name: editorPathBasename(normalized),
    dirty: false,
    error: null,
  };
  return { state: { tabs: [...state.tabs, tab], activePath: normalized }, created: true, capped: false };
}

export function activateTab(state: EditorTabsState, path: string): EditorTabsState {
  const normalized = normalizeEditorPath(path);
  if (!findTab(state, normalized) || state.activePath === normalized) return state;
  return { tabs: state.tabs, activePath: normalized };
}

/**
 * Close one tab. When the active tab closes, focus moves to the tab that
 * took its place (the next one), or the previous one at the end of the bar.
 */
export function closeTab(state: EditorTabsState, path: string): EditorTabsState {
  const normalized = normalizeEditorPath(path);
  const index = state.tabs.findIndex((tab) => tab.path === normalized);
  if (index === -1) return state;
  const tabs = state.tabs.filter((tab) => tab.path !== normalized);
  let activePath = state.activePath;
  if (activePath === normalized) {
    activePath = tabs[Math.min(index, tabs.length - 1)]?.path ?? null;
  }
  return { tabs, activePath };
}

export function closeAllTabs(): EditorTabsState {
  return { tabs: [], activePath: null };
}

/** Cycle focus by +1 / -1 with wrap-around (Ctrl+Tab / Ctrl+Shift+Tab). */
export function cycleTab(state: EditorTabsState, direction: 1 | -1): EditorTabsState {
  if (state.tabs.length < 2) return state;
  const index = state.tabs.findIndex((tab) => tab.path === state.activePath);
  const next = state.tabs[(index + direction + state.tabs.length) % state.tabs.length];
  return next ? { tabs: state.tabs, activePath: next.path } : state;
}

export function setTabDirty(state: EditorTabsState, path: string, dirty: boolean): EditorTabsState {
  const normalized = normalizeEditorPath(path);
  const tab = findTab(state, normalized);
  if (!tab || tab.dirty === dirty) return state;
  return {
    activePath: state.activePath,
    tabs: state.tabs.map((item) => (item.path === normalized ? { ...item, dirty } : item)),
  };
}

export function setTabError(state: EditorTabsState, path: string, error: string | null): EditorTabsState {
  const normalized = normalizeEditorPath(path);
  const tab = findTab(state, normalized);
  if (!tab || tab.error === error) return state;
  return {
    activePath: state.activePath,
    tabs: state.tabs.map((item) => (item.path === normalized ? { ...item, error } : item)),
  };
}

/** Drag-to-reorder: move the tab at `fromPath` to the slot of `toPath`. */
export function moveTab(state: EditorTabsState, fromPath: string, toPath: string): EditorTabsState {
  const from = normalizeEditorPath(fromPath);
  const to = normalizeEditorPath(toPath);
  const fromIndex = state.tabs.findIndex((tab) => tab.path === from);
  const toIndex = state.tabs.findIndex((tab) => tab.path === to);
  if (fromIndex === -1 || toIndex === -1 || fromIndex === toIndex) return state;
  const tabs = [...state.tabs];
  const [moved] = tabs.splice(fromIndex, 1);
  if (!moved) return state;
  tabs.splice(toIndex, 0, moved);
  return { tabs, activePath: state.activePath };
}

function remapPath(path: string, from: string, to: string): string | null {
  if (path === from) return to;
  if (path.startsWith(`${from}/`)) return `${to}${path.slice(from.length)}`;
  return null;
}

/**
 * A file or folder was renamed/moved: every open tab at or under the old
 * path follows to the new path, keeping dirty/error state and focus.
 * If the destination collides with an already-open tab, the moved tab
 * wins and the stale one is dropped (it pointed at overwritten content).
 */
export function renameTabPath(
  state: EditorTabsState,
  fromPath: string,
  toPath: string,
): { state: EditorTabsState; renamed: Array<{ from: string; to: string }> } {
  const from = normalizeEditorPath(fromPath);
  const to = normalizeEditorPath(toPath);
  if (from === to || from === '/') return { state, renamed: [] };
  const renamed: Array<{ from: string; to: string }> = [];
  const mapped = state.tabs.map((tab) => {
    const next = remapPath(tab.path, from, to);
    if (next === null) return tab;
    renamed.push({ from: tab.path, to: next });
    return { ...tab, path: next, name: editorPathBasename(next) };
  });
  if (!renamed.length) return { state, renamed };
  const renamedTargets = new Set(renamed.map((item) => item.to));
  // Keep renamed tabs; drop a pre-existing tab a renamed tab landed on.
  const tabs = mapped.filter((tab, index) => {
    const original = state.tabs[index];
    const wasRenamed = original !== undefined && remapPath(original.path, from, to) !== null;
    return wasRenamed || !renamedTargets.has(tab.path);
  });
  const activePath = state.activePath
    ? (remapPath(state.activePath, from, to) ?? state.activePath)
    : null;
  return { state: { tabs, activePath }, renamed };
}

/**
 * A file or folder was deleted: close every tab at or under that path.
 * Focus falls to the nearest surviving tab after the closed active one.
 */
export function removeTabPath(
  state: EditorTabsState,
  path: string,
): { state: EditorTabsState; removed: string[] } {
  const target = normalizeEditorPath(path);
  const removed = state.tabs
    .filter((tab) => tab.path === target || tab.path.startsWith(`${target}/`))
    .map((tab) => tab.path);
  if (!removed.length) return { state, removed };
  const removedSet = new Set(removed);
  const tabs = state.tabs.filter((tab) => !removedSet.has(tab.path));
  let activePath = state.activePath;
  if (activePath && removedSet.has(activePath)) {
    const closedIndex = state.tabs.findIndex((tab) => tab.path === activePath);
    const after = state.tabs.slice(closedIndex + 1).find((tab) => !removedSet.has(tab.path));
    const before = [...state.tabs.slice(0, closedIndex)]
      .reverse()
      .find((tab) => !removedSet.has(tab.path));
    activePath = (after ?? before)?.path ?? null;
  }
  return { state: { tabs, activePath }, removed };
}

export function dirtyTabs(state: EditorTabsState): EditorTab[] {
  return state.tabs.filter((tab) => tab.dirty);
}

export function hasDirtyTabs(state: EditorTabsState): boolean {
  return state.tabs.some((tab) => tab.dirty);
}
