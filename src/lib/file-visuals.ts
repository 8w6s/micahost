export type FileIcon =
  | 'folder'
  | 'image'
  | 'box'
  | 'console'
  | 'code'
  | 'database'
  | 'archive-file'
  | 'text'
  | 'file'
  | 'lang-ts'
  | 'lang-js'
  | 'lang-json'
  | 'lang-py'
  | 'lang-go'
  | 'lang-rs'
  | 'lang-html'
  | 'lang-css'
  | 'lang-md'
  | 'lang-yml'
  | 'lang-env'
  | 'lang-log';

export type FileVisual = {
  color: string;
  icon: FileIcon;
};

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico']);
const TEXT_EXTS = new Set(['txt', 'md', 'markdown', 'log']);
const CODE_EXTS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'go', 'rs', 'java',
  'php', 'rb', 'c', 'cpp', 'cs', 'html', 'css', 'scss', 'astro', 'vue', 'svelte', 'mcfunction',
]);

export function fileExt(name: string): string {
  const lower = name.toLowerCase();
  if (lower === 'dockerfile') return 'dockerfile';
  if (lower === 'docker-compose.yml' || lower === 'docker-compose.yaml') return 'docker';
  if (lower.startsWith('.env')) return 'env';
  const dot = lower.lastIndexOf('.');
  return dot > 0 ? lower.slice(dot + 1) : '';
}

export function getFileVisual(name: string, isDir: boolean, mime?: string): FileVisual {
  if (isDir) return { color: '#eab308', icon: 'folder' };

  const ext = fileExt(name);
  if (mime?.startsWith('image/') || IMAGE_EXTS.has(ext)) return { color: '#a78bfa', icon: 'image' };
  if (ext === 'docker' || ext === 'dockerfile') return { color: '#38bdf8', icon: 'box' };
  if (['sh', 'bash', 'zsh', 'ps1', 'bat'].includes(ext)) return { color: '#34d399', icon: 'console' };
  if (['sql', 'db', 'sqlite', 'sqlite3'].includes(ext)) return { color: '#60a5fa', icon: 'database' };
  if (['zip', 'tar', 'gz', 'tgz', 'rar', '7z', 'jar'].includes(ext)) return { color: '#fb923c', icon: 'archive-file' };
  if (ext === 'log') return { color: '#34d399', icon: 'lang-log' };
  if (ext === 'md' || ext === 'markdown') return { color: '#94a3b8', icon: 'lang-md' };
  if (TEXT_EXTS.has(ext)) return { color: '#94a3b8', icon: 'text' };
  if (ext === 'ts' || ext === 'tsx') return { color: '#3178c6', icon: 'lang-ts' };
  if (ext === 'js' || ext === 'jsx' || ext === 'mjs' || ext === 'cjs') return { color: '#f7df1e', icon: 'lang-js' };
  if (ext === 'json' || ext === 'mcmeta') return { color: '#f59e0b', icon: 'lang-json' };
  if (ext === 'py') return { color: '#3776ab', icon: 'lang-py' };
  if (ext === 'go') return { color: '#00add8', icon: 'lang-go' };
  if (ext === 'rs') return { color: '#dea584', icon: 'lang-rs' };
  if (ext === 'html' || ext === 'htm' || ext === 'astro') return { color: '#e34f26', icon: 'lang-html' };
  if (ext === 'css' || ext === 'scss') return { color: '#38bdf8', icon: 'lang-css' };
  if (ext === 'yml' || ext === 'yaml') return { color: '#f43f5e', icon: 'lang-yml' };
  if (ext === 'env') return { color: '#eab308', icon: 'lang-env' };
  if (CODE_EXTS.has(ext) || ['conf', 'ini', 'cfg', 'toml', 'properties', 'xml'].includes(ext)) {
    return { color: '#60a5fa', icon: 'code' };
  }
  return { color: '#64748b', icon: 'file' };
}
