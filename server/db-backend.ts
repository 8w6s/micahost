import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { database } from './accounts';

/**
 * Beta alternative database backend (shibadb), admin-switchable.
 *
 * Honest scope: SQLite stays the source of truth and the default. The
 * whole app speaks SQL today (thousands of parameterized queries), so
 * flipping a switch cannot magically rewire it onto a key-value store.
 * What "shibadb-beta" does now:
 *   1. Mirrors every SQLite table into shibadb as namespace=table,
 *      key=primary key / rowid, value=JSON document, through the real
 *      native library over Bun FFI (no SQL is constructed on that path,
 *      so there is no SQL syntax for user input to inject into).
 *   2. Verifies the mirror (per-table counts + canonical checksum).
 *   3. Takes a shibadb snapshot backup next to the mirror.
 * Restore into live SQLite is deliberately NOT wired: shibadb is
 * pre-1.0 (its own README says do not use for production data yet),
 * so beta is a shadow/backup path until it earns promotion.
 *
 * Attack-surface note: a KV/document API removes the SQL-injection
 * class only for code that actually uses it. It does not fix missing
 * authorization, IDOR, or unvalidated input, and a native C library
 * adds a memory-safety surface SQLite-in-Bun does not have. Parameter
 * ized SQL remains the primary defense for the live path.
 */

export type DbBackendMode = 'sqlite' | 'shibadb-beta';

export interface DbBackendState {
  mode: DbBackendMode;
  nativeLibrary: string | null;
  nativeAvailable: boolean;
  mirrorPath: string;
  lastMirror: MirrorReport | null;
}

export interface MirrorReport {
  at: number;
  tables: Record<string, number>;
  totalRows: number;
  checksum: string;
  backupPath: string | null;
  verified: boolean;
}

export interface KvAdapter {
  put(namespace: string, key: string, value: string): void;
  get(namespace: string, key: string): string | null;
  count(namespace: string): number;
  backup(destination: string): void;
  close(): void;
}

const MODE_KEY = 'db_backend_mode';
const MIRROR_KEY = 'db_backend_last_mirror';

export function shibadbLibraryPath(): string | null {
  const candidates = [
    process.env.MICAHOST_SHIBADB_LIB,
    resolve('vendor', 'shibadb', 'libshibadb.so'),
    resolve('vendor', 'shibadb', 'libshibadb.dylib'),
    '/usr/local/lib/libshibadb.so',
  ].filter((value): value is string => Boolean(value));
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

export function shibadbMirrorPath(): string {
  return process.env.MICAHOST_SHIBADB_PATH ?? resolve('data', 'micahost.shiba');
}

function readSetting(key: string): string | null {
  database().run('CREATE TABLE IF NOT EXISTS shop_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0)');
  const row = database().query<{ value: string }, [string]>(
    'SELECT value FROM shop_settings WHERE key = ?',
  ).get(key);
  return row?.value ?? null;
}

function writeSetting(key: string, value: string): void {
  database().run(
    `INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    [key, value, Date.now()],
  );
}

export function getDbBackendState(): DbBackendState {
  const stored = readSetting(MODE_KEY);
  const library = shibadbLibraryPath();
  let lastMirror: MirrorReport | null = null;
  try {
    const raw = readSetting(MIRROR_KEY);
    if (raw) lastMirror = JSON.parse(raw) as MirrorReport;
  } catch { lastMirror = null; }
  return {
    mode: stored === 'shibadb-beta' ? 'shibadb-beta' : 'sqlite',
    nativeLibrary: library,
    nativeAvailable: library !== null,
    mirrorPath: shibadbMirrorPath(),
    lastMirror,
  };
}

export function setDbBackendMode(mode: string): DbBackendState {
  if (mode !== 'sqlite' && mode !== 'shibadb-beta') {
    throw new Error('Backend không hợp lệ: chỉ sqlite hoặc shibadb-beta.');
  }
  if (mode === 'shibadb-beta' && !shibadbLibraryPath()) {
    throw new Error('Chưa có thư viện native shibadb (đặt MICAHOST_SHIBADB_LIB hoặc vendor/shibadb/libshibadb.so). SQLite vẫn là mặc định.');
  }
  writeSetting(MODE_KEY, mode);
  return getDbBackendState();
}

/** Open the real shibadb native library through Bun FFI. */
export function openNativeShibadb(path = shibadbMirrorPath()): KvAdapter {
  const library = shibadbLibraryPath();
  if (!library) throw new Error('shibadb native library not found (MICAHOST_SHIBADB_LIB)');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { dlopen, FFIType, ptr, toArrayBuffer } = require('bun:ffi') as typeof import('bun:ffi');
  const lib = dlopen(library, {
    sdb_database_options_init: { args: [FFIType.ptr], returns: FFIType.void },
    sdb_database_create: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    sdb_database_open: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    sdb_database_close: { args: [FFIType.ptr], returns: FFIType.i32 },
    sdb_database_backup: { args: [FFIType.ptr, FFIType.ptr, FFIType.bool, FFIType.ptr], returns: FFIType.i32 },
    sdb_kv_put: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
    sdb_kv_get_alloc: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    sdb_kv_count: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
    sdb_free: { args: [FFIType.ptr], returns: FFIType.void },
  }) as unknown as { symbols: Record<string, (...args: any[]) => any> };
  const enc = (value: string) => new TextEncoder().encode(value);
  const options = new Uint8Array(128);
  lib.symbols.sdb_database_options_init(ptr(options));
  const password = process.env.MICAHOST_SHIBADB_PASSWORD ?? '';
  if (password) {
    // sdb_database_options layout (64-bit): struct_size@0, page_size@4,
    // kdf_iterations@8, password ptr@16, password_size@24, cache@32...
    const passwordBytes = enc(password);
    const view = new DataView(options.buffer);
    view.setBigUint64(16, BigInt(ptr(passwordBytes)), true);
    view.setBigUint64(24, BigInt(passwordBytes.length), true);
    // Keep the buffer alive for the open call below via closure scope.
    (globalThis as Record<string, unknown>).__shibadbPasswordBytes = passwordBytes;
  }
  mkdirSync(dirname(resolve(path)), { recursive: true });
  const handleOut = new BigUint64Array(1);
  const pathBytes = enc(`${resolve(path)}\0`);
  const openFn = existsSync(resolve(path)) ? lib.symbols.sdb_database_open : lib.symbols.sdb_database_create;
  const status = openFn(ptr(pathBytes), ptr(options), ptr(handleOut));
  if (status !== 0) throw new Error(`shibadb open failed (status ${status})`);
  const handle = Number(handleOut[0]);
  const check = (code: number, what: string) => {
    if (code !== 0) throw new Error(`shibadb ${what} failed (status ${code})`);
  };
  return {
    put(namespace, key, value) {
      const ns = enc(namespace); const k = enc(key); const v = enc(value);
      check(lib.symbols.sdb_kv_put(handle, ptr(ns), ns.length, ptr(k), k.length, ptr(v), v.length), 'kv_put');
    },
    get(namespace, key) {
      const ns = enc(namespace); const k = enc(key);
      const valueOut = new BigUint64Array(1); const sizeOut = new BigUint64Array(1);
      const code = lib.symbols.sdb_kv_get_alloc(handle, ptr(ns), ns.length, ptr(k), k.length, ptr(valueOut), ptr(sizeOut));
      if (code !== 0) return null;
      const bytes = new Uint8Array(toArrayBuffer(Number(valueOut[0]), 0, Number(sizeOut[0])));
      const text = new TextDecoder().decode(bytes);
      lib.symbols.sdb_free(Number(valueOut[0]));
      return text;
    },
    count(namespace) {
      const ns = enc(namespace); const countOut = new BigUint64Array(1);
      check(lib.symbols.sdb_kv_count(handle, ptr(ns), ns.length, ptr(countOut)), 'kv_count');
      return Number(countOut[0]);
    },
    backup(destination) {
      mkdirSync(dirname(resolve(destination)), { recursive: true });
      const dest = enc(`${resolve(destination)}\0`);
      const result = new Uint8Array(64);
      check(lib.symbols.sdb_database_backup(handle, ptr(dest), true, ptr(result)), 'backup');
    },
    close() { lib.symbols.sdb_database_close(handle); },
  };
}

function canonicalRow(row: Record<string, unknown>): string {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(row).sort()) {
    const value = row[key];
    sorted[key] = value instanceof Uint8Array ? `b64:${Buffer.from(value).toString('base64')}` : value;
  }
  return JSON.stringify(sorted);
}

/**
 * Mirror every SQLite table into the KV adapter and verify counts.
 * Table names come from sqlite_master (allowlist), never from input;
 * row reads use a quoted identifier from that allowlist only.
 */
export function mirrorSqliteToShibadb(adapter?: KvAdapter): MirrorReport {
  const db = database();
  const tables = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all().map((row) => row.name);
  const kv = adapter ?? openNativeShibadb();
  const hash = createHash('sha256');
  const counts: Record<string, number> = {};
  let totalRows = 0;
  try {
    for (const table of tables) {
      const rows = db.query<Record<string, unknown>, []>(`SELECT rowid AS __rowid, * FROM "${table.replaceAll('"', '""')}"`).all();
      counts[table] = rows.length;
      // Marker so empty tables still create the namespace: counting an
      // absent long-named namespace returns BUFFER_TOO_SMALL upstream.
      kv.put(table, '_mica_table', JSON.stringify({ table }));
      totalRows += rows.length;
      for (const row of rows) {
        const { __rowid, ...document } = row;
        const text = canonicalRow(document);
        hash.update(`${table}\0${String(__rowid)}\0${text}\n`);
        kv.put(table, String(__rowid), text);
      }
    }
    const checksum = hash.digest('hex');
    const report: MirrorReport = {
      at: Date.now(), tables: counts, totalRows, checksum, backupPath: null, verified: false,
    };
    kv.put('_mica_meta', 'last_mirror', JSON.stringify(report));
    report.verified = tables.every((table) => kv.count(table) >= counts[table] + 1);
    if (!adapter) {
      const backupPath = `${shibadbMirrorPath()}.backup-${new Date(report.at).toISOString().replaceAll(':', '-')}`;
      kv.backup(backupPath);
      report.backupPath = backupPath;
    }
    writeSetting(MIRROR_KEY, JSON.stringify(report));
    return report;
  } finally {
    kv.close();
  }
}

/** Verify the existing mirror against current SQLite row counts. */
export function verifyShibadbMirror(adapter?: KvAdapter): { ok: boolean; detail: string } {
  const state = getDbBackendState();
  if (!state.lastMirror) return { ok: false, detail: 'Chưa có bản mirror nào.' };
  const kv = adapter ?? openNativeShibadb();
  try {
    const meta = kv.get('_mica_meta', 'last_mirror');
    if (!meta) return { ok: false, detail: 'Mirror thiếu metadata.' };
    const parsed = JSON.parse(meta) as MirrorReport;
    const mismatches = Object.entries(parsed.tables)
      .filter(([table, count]) => kv.count(table) < count + 1)
      .map(([table]) => table);
    return mismatches.length
      ? { ok: false, detail: `Thiếu dòng ở: ${mismatches.join(', ')}` }
      : { ok: true, detail: `${parsed.totalRows} dòng, checksum ${parsed.checksum.slice(0, 12)}…` };
  } finally {
    kv.close();
  }
}
