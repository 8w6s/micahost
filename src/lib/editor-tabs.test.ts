import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import {
  activateTab,
  activeTab,
  closeAllTabs,
  closeTab,
  cycleTab,
  dirtyTabs,
  editorPathBasename,
  emptyEditorTabs,
  hasDirtyTabs,
  joinEditorPath,
  MAX_EDITOR_TABS,
  moveTab,
  normalizeEditorPath,
  openTab,
  removeTabPath,
  renameTabPath,
  setTabDirty,
  setTabError,
  type EditorTabsState,
} from './editor-tabs';

function openAll(...paths: string[]): EditorTabsState {
  let state = emptyEditorTabs;
  for (const path of paths) state = openTab(state, path).state;
  return state;
}

describe('editor path helpers', () => {
  test('normalizes slashes, dots and duplicate separators', () => {
    expect(normalizeEditorPath('plugins//EssentialsX/./config.yml')).toBe('/plugins/EssentialsX/config.yml');
    expect(normalizeEditorPath('/plugins/../server.properties')).toBe('/server.properties');
    expect(normalizeEditorPath('/')).toBe('/');
    expect(normalizeEditorPath('')).toBe('/');
    expect(normalizeEditorPath('\\config\\paper.yml')).toBe('/config/paper.yml');
  });

  test('basename and join handle the root directory', () => {
    expect(editorPathBasename('/plugins/config.yml')).toBe('config.yml');
    expect(editorPathBasename('/server.properties')).toBe('server.properties');
    expect(joinEditorPath('/', 'eula.txt')).toBe('/eula.txt');
    expect(joinEditorPath('/plugins', 'EssentialsX/config.yml')).toBe('/plugins/EssentialsX/config.yml');
    expect(joinEditorPath('/plugins/', '/config.yml')).toBe('/plugins/config.yml');
  });
});

describe('open / activate / close', () => {
  test('opening appends tabs and focuses the newest', () => {
    const state = openAll('/server.properties', '/paper.yml', '/ops.json');
    expect(state.tabs.map((tab) => tab.name)).toEqual(['server.properties', 'paper.yml', 'ops.json']);
    expect(state.activePath).toBe('/ops.json');
    expect(activeTab(state)?.name).toBe('ops.json');
  });

  test('reopening an open file focuses its tab without duplicating or clearing dirty', () => {
    let state = openAll('/server.properties', '/paper.yml');
    state = setTabDirty(state, '/server.properties', true);
    const reopened = openTab(state, '/server.properties');
    expect(reopened.created).toBe(false);
    expect(reopened.state.tabs).toHaveLength(2);
    expect(reopened.state.activePath).toBe('/server.properties');
    expect(reopened.state.tabs[0]?.dirty).toBe(true);
  });

  test('activate ignores unknown paths', () => {
    const state = openAll('/a.yml', '/b.yml');
    expect(activateTab(state, '/missing.yml')).toBe(state);
    expect(activateTab(state, '/a.yml').activePath).toBe('/a.yml');
  });

  test('closing the active tab focuses the next tab, then the previous at the end', () => {
    let state = openAll('/a.yml', '/b.yml', '/c.yml');
    state = activateTab(state, '/b.yml');
    state = closeTab(state, '/b.yml');
    expect(state.tabs.map((tab) => tab.path)).toEqual(['/a.yml', '/c.yml']);
    expect(state.activePath).toBe('/c.yml');
    state = closeTab(state, '/c.yml');
    expect(state.activePath).toBe('/a.yml');
    state = closeTab(state, '/a.yml');
    expect(state.tabs).toHaveLength(0);
    expect(state.activePath).toBeNull();
  });

  test('closing a background tab keeps focus; closing unknown is a no-op', () => {
    const state = openAll('/a.yml', '/b.yml');
    expect(closeTab(state, '/a.yml').activePath).toBe('/b.yml');
    expect(closeTab(state, '/nope.yml')).toBe(state);
    expect(closeAllTabs()).toEqual({ tabs: [], activePath: null });
  });

  test('cycle wraps in both directions', () => {
    let state = openAll('/a.yml', '/b.yml', '/c.yml');
    state = cycleTab(state, 1);
    expect(state.activePath).toBe('/a.yml');
    state = cycleTab(state, -1);
    expect(state.activePath).toBe('/c.yml');
    expect(cycleTab(openAll('/a.yml'), 1).activePath).toBe('/a.yml');
    expect(cycleTab(emptyEditorTabs, 1)).toBe(emptyEditorTabs);
  });

  test('moveTab reorders without changing focus', () => {
    const state = openAll('/a.yml', '/b.yml', '/c.yml');
    const moved = moveTab(state, '/c.yml', '/a.yml');
    expect(moved.tabs.map((tab) => tab.path)).toEqual(['/c.yml', '/a.yml', '/b.yml']);
    expect(moved.activePath).toBe('/c.yml');
    expect(moveTab(state, '/a.yml', '/a.yml')).toBe(state);
    expect(moveTab(state, '/a.yml', '/missing.yml')).toBe(state);
  });
});

describe('dirty and error flags', () => {
  test('dirty tracking is per tab and reports the dirty set', () => {
    let state = openAll('/a.yml', '/b.yml');
    expect(hasDirtyTabs(state)).toBe(false);
    state = setTabDirty(state, '/a.yml', true);
    expect(hasDirtyTabs(state)).toBe(true);
    expect(dirtyTabs(state).map((tab) => tab.path)).toEqual(['/a.yml']);
    state = setTabDirty(state, '/a.yml', false);
    expect(hasDirtyTabs(state)).toBe(false);
    expect(setTabDirty(state, '/missing.yml', true)).toBe(state);
  });

  test('save errors stick to their tab until cleared', () => {
    let state = openAll('/a.yml', '/b.yml');
    state = setTabError(state, '/b.yml', 'Mất kết nối');
    expect(state.tabs[1]?.error).toBe('Mất kết nối');
    expect(state.tabs[0]?.error).toBeNull();
    state = setTabError(state, '/b.yml', null);
    expect(state.tabs[1]?.error).toBeNull();
  });
});

describe('rename / move / delete of open files', () => {
  test('renaming an open file updates path, name and focus, keeping dirty', () => {
    let state = openAll('/server.properties', '/paper.yml');
    state = setTabDirty(state, '/paper.yml', true);
    const { state: next, renamed } = renameTabPath(state, '/paper.yml', '/paper-global.yml');
    expect(renamed).toEqual([{ from: '/paper.yml', to: '/paper-global.yml' }]);
    expect(next.tabs[1]).toMatchObject({ path: '/paper-global.yml', name: 'paper-global.yml', dirty: true });
    expect(next.activePath).toBe('/paper-global.yml');
  });

  test('moving a folder remaps every tab under it but not prefix siblings', () => {
    const state = openAll('/plugins/config.yml', '/plugins/EssentialsX/kits.yml', '/plugins-old/config.yml');
    const { state: next, renamed } = renameTabPath(state, '/plugins', '/addons');
    expect(renamed).toHaveLength(2);
    expect(next.tabs.map((tab) => tab.path)).toEqual([
      '/addons/config.yml',
      '/addons/EssentialsX/kits.yml',
      '/plugins-old/config.yml',
    ]);
  });

  test('renaming onto an already-open path drops the stale tab', () => {
    const state = openAll('/a.yml', '/b.yml');
    const { state: next } = renameTabPath(state, '/a.yml', '/b.yml');
    expect(next.tabs).toHaveLength(1);
    expect(next.tabs[0]?.path).toBe('/b.yml');
  });

  test('rename of an unopened path is a no-op', () => {
    const state = openAll('/a.yml');
    const result = renameTabPath(state, '/other.yml', '/renamed.yml');
    expect(result.state).toBe(state);
    expect(result.renamed).toEqual([]);
  });

  test('deleting an open file closes its tab and refocuses a survivor', () => {
    let state = openAll('/a.yml', '/b.yml', '/c.yml');
    state = activateTab(state, '/b.yml');
    const { state: next, removed } = removeTabPath(state, '/b.yml');
    expect(removed).toEqual(['/b.yml']);
    expect(next.activePath).toBe('/c.yml');
  });

  test('deleting a folder closes nested tabs, focus falls back before the gap', () => {
    let state = openAll('/keep.yml', '/plugins/a.yml', '/plugins/sub/b.yml');
    const { state: next, removed } = removeTabPath(state, '/plugins');
    expect(removed).toEqual(['/plugins/a.yml', '/plugins/sub/b.yml']);
    expect(next.tabs.map((tab) => tab.path)).toEqual(['/keep.yml']);
    expect(next.activePath).toBe('/keep.yml');
    expect(removeTabPath(state, '/unopened').state).toBe(state);
  });
});

test('L2: tab cap blocks new tabs but existing tab still focuses', () => {
  let state = emptyEditorTabs;
  for (let i = 0; i < MAX_EDITOR_TABS; i += 1) {
    state = openTab(state, `/file-${i}.txt`).state;
  }
  expect(state.tabs).toHaveLength(MAX_EDITOR_TABS);
  const capped = openTab(state, '/one-too-many.txt');
  expect(capped.capped).toBe(true);
  expect(capped.state.tabs).toHaveLength(MAX_EDITOR_TABS);
  const focus = openTab(state, '/file-0.txt');
  expect(focus.capped).toBe(false);
  expect(focus.state.activePath).toBe('/file-0.txt');
});
