import { detectMonacoLanguage } from './monaco-language';

export { detectMonacoLanguage };

export type MonacoInstance = {
  /** Value of the given file's model, or of the active model when omitted. */
  getValue(path?: string): string;
  setValue(value: string, path?: string): void;
  setLanguage(filename: string): void;
  setReadOnly(readOnly: boolean): void;
  layout(): void;
  focus(): void;
  dispose(): void;
  // Multi-file tabs: one Monaco model per open file, so content, undo
  // history, cursor and scroll (view state) survive tab switches.
  hasFile(path: string): boolean;
  /** Create a model for a newly opened file. No-op when already open. */
  openFile(path: string, value: string, filename: string): void;
  /** Swap the editor to another file's model, restoring its view state. */
  activateFile(path: string): boolean;
  /** Dispose a closed tab's model and saved view state. */
  closeFile(path: string): void;
  /** Re-key a model after rename/move; content and view state are kept. */
  renameFile(fromPath: string, toPath: string, filename: string): void;
  activePath(): string | null;
};

let workersConfigured = false;

/**
 * Production builds stub Monaco's CSS imports and emit them as a
 * deferred content-hashed /_astro/monaco-editor.<hash>.css asset
 * (see astro.config.mjs
 * deferMonacoCss) so panel pages don't link ~28KB gz of editor CSS
 * before the editor opens. Inject it once, on first mount. In dev
 * Vite serves Monaco CSS through the module graph as before.
 */
let monacoCssState: 'idle' | 'loading' | 'loaded' = 'idle';
let monacoCssPromise: Promise<boolean> | null = null;

/**
 * Inject the deferred Monaco stylesheet and resolve whether it
 * loaded. Bughunt21: the previous fire-and-forget version latched
 * on first attempt — a 404/network failure left every later editor
 * unstyled with no retry, and mounting before the CSS arrived
 * caused an unstyled flash + wrong initial layout. Now concurrent
 * mounts share one load, failure/timeout resolves false (editor
 * still mounts, unstyled fallback) and the next mount retries.
 * Passing `doc` explicitly is a test seam and bypasses the dev gate.
 */
export function ensureMonacoCss(doc?: Document): Promise<boolean> {
  if (monacoCssState === 'loaded') return Promise.resolve(true);
  if (monacoCssPromise) return monacoCssPromise;
  const target = doc ?? (typeof document === 'undefined' ? undefined : document);
  if (!target) return Promise.resolve(false);
  if (!doc && !import.meta.env.PROD) {
    monacoCssState = 'loaded';
    return Promise.resolve(true);
  }
  monacoCssState = 'loading';
  monacoCssPromise = new Promise<boolean>((resolve) => {
    const link = target.createElement('link');
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      monacoCssState = ok ? 'loaded' : 'idle';
      monacoCssPromise = null;
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 8_000);
    link.rel = 'stylesheet';
    // Placeholder rewritten to the hashed asset URL at build time
    // by deferMonacoCss in astro.config.mjs (perf3). In dev this
    // branch is gated off above; the test seam never fetches it.
    link.href = '/__micahost_monaco_css__';
    link.onload = () => { clearTimeout(timer); finish(true); };
    link.onerror = () => {
      clearTimeout(timer);
      link.remove?.();
      finish(false);
    };
    target.head.appendChild(link);
  });
  return monacoCssPromise;
}

function ensureMonacoWorkers(): void {
  if (workersConfigured || typeof self === 'undefined') return;
  workersConfigured = true;
  (self as typeof self & { MonacoEnvironment?: { getWorker: (_: unknown, label: string) => Worker } }).MonacoEnvironment = {
    getWorker(_: unknown, label: string) {
      if (label === 'json') {
        return new Worker(new URL('../../node_modules/monaco-editor/esm/vs/language/json/json.worker.js', import.meta.url), { type: 'module' });
      }
      if (label === 'css' || label === 'scss' || label === 'less') {
        return new Worker(new URL('../../node_modules/monaco-editor/esm/vs/language/css/css.worker.js', import.meta.url), { type: 'module' });
      }
      if (label === 'html' || label === 'handlebars' || label === 'razor') {
        return new Worker(new URL('../../node_modules/monaco-editor/esm/vs/language/html/html.worker.js', import.meta.url), { type: 'module' });
      }
      if (label === 'typescript' || label === 'javascript') {
        return new Worker(new URL('../../node_modules/monaco-editor/esm/vs/language/typescript/ts.worker.js', import.meta.url), { type: 'module' });
      }
      return new Worker(new URL('../../node_modules/monaco-editor/esm/vs/editor/editor.worker.js', import.meta.url), { type: 'module' });
    },
  };
}

export async function mountMonacoEditor(
  container: HTMLElement,
  initialValue: string,
  filename: string,
  options: {
    readOnly?: boolean;
    /** Path key for the initial model (multi-file tabs). */
    initialPath?: string;
    onSave?: () => void;
    onCursor?: (line: number, column: number) => void;
    onChange?: (path: string, lineCount: number) => void;
  } = {},
): Promise<MonacoInstance> {
  ensureMonacoWorkers();
  // Await the deferred CSS (bounded, failure-tolerant) so the editor
  // never mounts unstyled when the asset is reachable.
  const [, monaco] = await Promise.all([ensureMonacoCss(), import('monaco-editor')]);

  monaco.editor.defineTheme('micapanel-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [],
    colors: {
      'editor.background': '#07090d',
      'editor.lineHighlightBackground': '#111622',
      'editorGutter.background': '#07090d',
      'editorLineNumber.foreground': '#475569',
      'editorLineNumber.activeForeground': '#94a3b8',
      'minimap.background': '#0a0d14',
      'scrollbar.shadow': '#00000000',
      'scrollbarSlider.background': '#47556966',
      'scrollbarSlider.hoverBackground': '#64748b99',
      'scrollbarSlider.activeBackground': '#38bdf8aa',
    },
  });

  type Model = ReturnType<typeof monaco.editor.createModel>;
  type ViewState = ReturnType<ReturnType<typeof monaco.editor.create>['saveViewState']>;
  const models = new Map<string, Model>();
  const viewStates = new Map<string, ViewState>();
  const changeListeners = new Map<string, { dispose(): void }>();
  let currentPath: string | null = options.initialPath ?? null;

  const trackModel = (path: string, model: Model) => {
    models.set(path, model);
    changeListeners.set(
      path,
      model.onDidChangeContent(() => options.onChange?.(path, model.getLineCount())),
    );
  };

  const initialModel = monaco.editor.createModel(initialValue, detectMonacoLanguage(filename));
  if (currentPath) trackModel(currentPath, initialModel);
  const editor = monaco.editor.create(container, {
    model: initialModel,
    theme: 'micapanel-dark',
    automaticLayout: true,
    readOnly: Boolean(options.readOnly),
    fontSize: 13,
    lineHeight: 21,
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace",
    minimap: { enabled: false },
    scrollBeyondLastLine: false,
    renderLineHighlight: 'line',
    smoothScrolling: true,
    padding: { top: 12, bottom: 12 },
    tabSize: 2,
    scrollbar: {
      verticalScrollbarSize: 8,
      horizontalScrollbarSize: 8,
      useShadows: false,
      verticalSliderSize: 6,
      horizontalSliderSize: 6,
    },
    quickSuggestions: { other: true, comments: false, strings: true },
    suggestOnTriggerCharacters: true,
    parameterHints: { enabled: true },
    wordBasedSuggestions: 'currentDocument',
  });

  if (options.onSave) {
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => options.onSave?.());
  }
  if (options.onCursor) {
    editor.onDidChangeCursorPosition((ev) => {
      options.onCursor?.(ev.position.lineNumber, ev.position.column);
    });
  }
  const saveCurrentViewState = () => {
    if (currentPath && models.has(currentPath)) {
      viewStates.set(currentPath, editor.saveViewState());
    }
  };

  return {
    getValue: (path?: string) => {
      if (path && path !== currentPath) return models.get(path)?.getValue() ?? '';
      return editor.getValue();
    },
    setValue: (value: string, path?: string) => {
      if (path && path !== currentPath) models.get(path)?.setValue(value);
      else editor.setValue(value);
    },
    setLanguage: (name: string) => {
      const m = editor.getModel();
      if (m) monaco.editor.setModelLanguage(m, detectMonacoLanguage(name));
    },
    setReadOnly: (readOnly: boolean) => editor.updateOptions({ readOnly }),
    layout: () => editor.layout(),
    focus: () => editor.focus(),
    dispose: () => {
      editor.dispose();
      for (const listener of changeListeners.values()) listener.dispose();
      for (const model of models.values()) model.dispose();
      if (!currentPath || !models.has(currentPath)) initialModel.dispose();
      models.clear();
      viewStates.clear();
      changeListeners.clear();
    },
    hasFile: (path: string) => models.has(path),
    openFile: (path: string, value: string, name: string) => {
      if (models.has(path)) return;
      trackModel(path, monaco.editor.createModel(value, detectMonacoLanguage(name)));
    },
    activateFile: (path: string) => {
      const model = models.get(path);
      if (!model) return false;
      if (path !== currentPath) {
        saveCurrentViewState();
        currentPath = path;
        editor.setModel(model);
        const viewState = viewStates.get(path);
        if (viewState) editor.restoreViewState(viewState);
      }
      editor.layout();
      return true;
    },
    closeFile: (path: string) => {
      const model = models.get(path);
      if (!model) return;
      changeListeners.get(path)?.dispose();
      changeListeners.delete(path);
      viewStates.delete(path);
      models.delete(path);
      if (currentPath === path) {
        currentPath = null;
        editor.setModel(null);
      }
      model.dispose();
    },
    renameFile: (fromPath: string, toPath: string, name: string) => {
      const model = models.get(fromPath);
      if (!model || fromPath === toPath) return;
      // A tab already open at the destination is overwritten by the move.
      if (models.has(toPath)) {
        changeListeners.get(toPath)?.dispose();
        changeListeners.delete(toPath);
        viewStates.delete(toPath);
        models.get(toPath)?.dispose();
        models.delete(toPath);
      }
      changeListeners.get(fromPath)?.dispose();
      changeListeners.delete(fromPath);
      models.delete(fromPath);
      trackModel(toPath, model);
      const viewState = viewStates.get(fromPath);
      viewStates.delete(fromPath);
      if (viewState) viewStates.set(toPath, viewState);
      if (currentPath === fromPath) currentPath = toPath;
      monaco.editor.setModelLanguage(model, detectMonacoLanguage(name));
    },
    activePath: () => currentPath,
  };
}
