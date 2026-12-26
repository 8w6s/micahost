/**
 * Filename -> Monaco language id. Kept in its own module (perf
 * 2026-12-27): the game panel needs this for the editor status bar
 * before the editor opens, and importing it from monaco-host pulled
 * that module (and, via its dynamic monaco-editor import, Monaco's
 * editor CSS ~28KB gz) into the panel page's linked assets.
 * monaco-host re-exports it for existing callers/tests.
 */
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

