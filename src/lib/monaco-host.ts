export type MonacoInstance = {
  getValue(): string;
  setValue(value: string): void;
  setLanguage(filename: string): void;
  setReadOnly(readOnly: boolean): void;
  layout(): void;
  focus(): void;
  dispose(): void;
};

export function detectMonacoLanguage(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower === 'dockerfile') return 'dockerfile';
  if (lower.startsWith('.env')) return 'ini';
  const ext = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : '';
  const map: Record<string, string> = {
    ts: 'typescript',
    tsx: 'typescript',
    js: 'javascript',
    jsx: 'javascript',
    mjs: 'javascript',
    cjs: 'javascript',
    json: 'json',
    html: 'html',
    htm: 'html',
    astro: 'html',
    css: 'css',
    scss: 'scss',
    md: 'markdown',
    markdown: 'markdown',
    yml: 'yaml',
    yaml: 'yaml',
    xml: 'xml',
    svg: 'xml',
    sql: 'sql',
    sh: 'shell',
    bash: 'shell',
    zsh: 'shell',
    py: 'python',
    go: 'go',
    rs: 'rust',
    java: 'java',
    php: 'php',
    rb: 'ruby',
    c: 'c',
    cpp: 'cpp',
    cs: 'csharp',
    ini: 'ini',
    toml: 'ini',
    conf: 'ini',
    cfg: 'ini',
    properties: 'ini',
  };
  return map[ext] ?? 'plaintext';
}

let workersConfigured = false;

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
    onSave?: () => void;
    onCursor?: (line: number, column: number) => void;
    onChange?: (lineCount: number) => void;
  } = {},
): Promise<MonacoInstance> {
  ensureMonacoWorkers();
  const monaco = await import('monaco-editor');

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

  const model = monaco.editor.createModel(initialValue, detectMonacoLanguage(filename));
  const editor = monaco.editor.create(container, {
    model,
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
  if (options.onChange) {
    editor.onDidChangeModelContent(() => {
      options.onChange?.(editor.getModel()?.getLineCount() ?? 1);
    });
  }

  return {
    getValue: () => editor.getValue(),
    setValue: (value: string) => editor.setValue(value),
    setLanguage: (name: string) => {
      const m = editor.getModel();
      if (m) monaco.editor.setModelLanguage(m, detectMonacoLanguage(name));
    },
    setReadOnly: (readOnly: boolean) => editor.updateOptions({ readOnly }),
    layout: () => editor.layout(),
    focus: () => editor.focus(),
    dispose: () => {
      editor.dispose();
      model.dispose();
    },
  };
}
