import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

export interface EnvEntry {
  key: string;
  value: string;
  masked: string;
}

const ENV_PATH = resolve(process.cwd(), '.env');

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
    if (!/^[A-Z0-9_]+$/i.test(key)) continue;
    let value = trimmed.slice(eqIdx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    entries.push({ key, value, masked: maskValue(value) });
  }
  return entries;
}

export function upsertEnvEntry(rawKey: string, rawValue: string) {
  const key = rawKey.trim().toUpperCase();
  if (!/^[A-Z0-9_]{2,64}$/.test(key)) {
    throw new Error('Tên biến môi trường chỉ gồm chữ hoa, số và dấu gạch dưới.');
  }
  const value = rawValue.replace(/[\r\n]/g, '').trim();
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
      return `${key}=${value}`;
    }
    return line;
  });
  if (!updated) {
    nextLines.push(`${key}=${value}`);
  }
  const finalContent = nextLines.filter((l, i, arr) => !(i === arr.length - 1 && l === '')).join('\n') + '\n';
  writeFileSync(ENV_PATH, finalContent, 'utf8');
  process.env[key] = value;
}

export function deleteEnvEntry(rawKey: string) {
  const key = rawKey.trim().toUpperCase();
  if (!existsSync(ENV_PATH)) return;
  const lines = readFileSync(ENV_PATH, 'utf8').split(/\r?\n/);
  const nextLines = lines.filter((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return true;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) return true;
    return trimmed.slice(0, eqIdx).trim().toUpperCase() !== key;
  });
  writeFileSync(ENV_PATH, nextLines.join('\n').trimEnd() + '\n', 'utf8');
  delete process.env[key];
}
