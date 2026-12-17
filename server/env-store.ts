import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export interface EnvEntry {
  key: string;
  value: string;
  masked: string;
}

const ENV_PATH = resolve(process.cwd(), '.env');

function normalizedKey(rawKey: string): string {
  const key = rawKey.trim().toUpperCase();
  if (!/^[A-Z_][A-Z0-9_]{1,63}$/.test(key)) {
    throw new Error('Tên biến môi trường phải bắt đầu bằng chữ hoặc dấu gạch dưới (2–64 ký tự).');
  }
  return key;
}

function writeEnvAtomic(content: string) {
  const temporary = `${ENV_PATH}.${randomUUID()}.tmp`;
  writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600 });
  chmodSync(temporary, 0o600);
  renameSync(temporary, ENV_PATH);
}

function serializeValue(value: string): string {
  // Prefer single quotes or backticks first so Bun preserves backslashes (\n, \t, \\) literally.
  // Only $ needs escaping as \$ across Bun's quoted .env delimiters; if double quotes are used, also escape \ and ".
  const quote = ["'", '`', '"'].find((candidate) => !value.includes(candidate));
  if (!quote) {
    throw new Error('Giá trị không được chứa đồng thời cả ba kiểu dấu nháy. Hãy cấu hình trực tiếp trên máy chủ.');
  }
  if (quote === '"') {
    const escaped = value
      .replaceAll('\\', '\\\\')
      .replaceAll('"', '\\"')
      .replaceAll('$', '\\$');
    return `"${escaped}"`;
  }
  return `${quote}${value.replaceAll('$', '\\$')}${quote}`;
}

function unserializeValue(raw: string): string {
  for (const quote of ["'", '`', '"'] as const) {
    if (raw.length >= 2 && raw.startsWith(quote) && raw.endsWith(quote)) {
      const inner = raw.slice(1, -1);
      if (quote === '"') {
        return inner.replace(/\\([\\"$nrt])/g, (_, ch: string) => {
          if (ch === 'n') return '\n';
          if (ch === 'r') return '\r';
          if (ch === 't') return '\t';
          return ch;
        });
      }
      return inner.replaceAll('\\$', '$');
    }
  }
  return raw;
}

function maskValue(val: string): string {
  if (!val) return '';
  return '•'.repeat(Math.min(16, Math.max(8, val.length)));
}

export function readEnvEntries(): EnvEntry[] {
  if (!existsSync(ENV_PATH)) return [];
  const raw = readFileSync(ENV_PATH, 'utf8');
  const entries: EnvEntry[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    if (!/^[A-Z_][A-Z0-9_]*$/i.test(key)) continue;
    const rawVal = trimmed.slice(eqIdx + 1).trim();
    const value = unserializeValue(rawVal);
    entries.push({ key, value, masked: maskValue(value) });
  }
  return entries;
}

export function upsertEnvEntry(rawKey: string, rawValue: string) {
  const key = normalizedKey(rawKey);
  if (rawValue.length > 8192 || /[\r\n\0]/.test(rawValue)) {
    throw new Error('Giá trị tối đa 8192 ký tự và không chứa xuống dòng hoặc ký tự NUL.');
  }
  const value = rawValue;
  const serialized = serializeValue(value);
  const lines = existsSync(ENV_PATH) ? readFileSync(ENV_PATH, 'utf8').split(/\r?\n/) : [];
  let updated = false;
  const nextLines = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return line;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) return line;
    const lineKey = trimmed.slice(0, eqIdx).trim().toUpperCase();
    if (lineKey === key) {
      updated = true;
      return `${key}=${serialized}`;
    }
    return line;
  });
  if (!updated) {
    nextLines.push(`${key}=${serialized}`);
  }
  const finalContent = nextLines.filter((l, i, arr) => !(i === arr.length - 1 && l === '')).join('\n') + '\n';
  writeEnvAtomic(finalContent);
  process.env[key] = value;
}

export function deleteEnvEntry(rawKey: string) {
  const key = normalizedKey(rawKey);
  if (!existsSync(ENV_PATH)) {
    delete process.env[key];
    return;
  }
  const lines = readFileSync(ENV_PATH, 'utf8').split(/\r?\n/);
  const nextLines = lines.filter((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return true;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) return true;
    return trimmed.slice(0, eqIdx).trim().toUpperCase() !== key;
  });
  const trimmedBody = nextLines.join('\n').trimEnd();
  writeEnvAtomic(trimmedBody ? `${trimmedBody}\n` : '');
  delete process.env[key];
}
