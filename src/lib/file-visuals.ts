export type FileIcon = 'folder' | 'image' | 'box' | 'console' | 'code' | 'database' | 'archive-file' | 'text' | 'file';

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
  if (isDir) return { color: '#7c93ff', icon: 'folder' };

  const ext = fileExt(name);
  if (mime?.startsWith('image/') || IMAGE_EXTS.has(ext)) return { color: '#34d399', icon: 'image' };
  if (ext === 'docker' || ext === 'dockerfile') return { color: '#38bdf8', icon: 'box' };
  if (['sh', 'bash', 'zsh', 'ps1', 'bat'].includes(ext)) return { color: '#4ade80', icon: 'console' };
  if (['sql', 'db', 'sqlite', 'sqlite3'].includes(ext)) return { color: '#a78bfa', icon: 'database' };
  if (['zip', 'tar', 'gz', 'tgz', 'rar', '7z', 'jar'].includes(ext)) return { color: '#fb923c', icon: 'archive-file' };
  if (TEXT_EXTS.has(ext)) return { color: '#94a3b8', icon: 'text' };
  if (CODE_EXTS.has(ext) || ['env', 'conf', 'ini', 'cfg', 'toml', 'properties', 'json', 'yml', 'yaml', 'xml', 'mcmeta'].includes(ext)) {
    return { color: '#60a5fa', icon: 'code' };
  }
  return { color: '#94a3b8', icon: 'file' };
}
