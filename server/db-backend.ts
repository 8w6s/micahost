import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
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
  /** Delete one key; absent key is not an error. Optional so older
   *  adapters still typecheck — mirror then reports verified=false
   *  when stale keys exist it cannot remove. */
  delete?(namespace: string, key: string): void;
  backup(destination: string): void;
  close(): void;
}

const MODE_KEY = 'db_backend_mode';
const MIRROR_KEY = 'db_backend_last_mirror';
const META_NAMESPACE = '_mica_meta';

/* Sec round4: anchor relative paths to the project root like
   databasePath() does. cwd-relative resolution meant a CLI (or a
   process started from an attacker-writable directory) mirrored to a
   different file — or dlopen'ed vendor/shibadb/libshibadb.so from
   that directory. */
function anchored(path: string): string {
  return isAbsolute(path) ? path : resolve(import.meta.dir, '..', path);
}

export function shibadbLibraryPath(): string | null {
  const candidates = [
    process.env.MICAHOST_SHIBADB_LIB ? anchored(process.env.MICAHOST_SHIBADB_LIB) : null,
    anchored('vendor/shibadb/libshibadb.so'),
    anchored('vendor/shibadb/libshibadb.dylib'),
    '/usr/local/lib/libshibadb.so',
  ].filter((value): value is string => Boolean(value));
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

export function shibadbMirrorPath(): string {
  return anchored(process.env.MICAHOST_SHIBADB_PATH ?? 'data/micahost.shiba');
}

/** Table namespace, escaped so a (crafted) table named _mica_meta or
 *  _mica_* cannot collide with mirror metadata (sec round4). */
function tableNamespace(table: string): string {
  return table.startsWith('_mica_') ? `_mica_table:${table}` : table;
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
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<MirrorReport>;
      if (typeof parsed.at === 'number' && typeof parsed.totalRows === 'number'
        && typeof parsed.checksum === 'string' && /^[0-9a-f]{64}$/.test(parsed.checksum)
        && parsed.tables && typeof parsed.tables === 'object'
        && Object.values(parsed.tables).every((n) => typeof n === 'number')) {
        lastMirror = parsed as MirrorReport;
      }
    }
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
    sdb_kv_delete: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
    sdb_kv_get_alloc: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    sdb_kv_count: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
    sdb_free: { args: [FFIType.ptr], returns: FFIType.void },
  }) as unknown as { symbols: Record<string, (...args: any[]) => any> };
  const enc = (value: string) => new TextEncoder().encode(value);
  const options = new Uint8Array(128);
  lib.symbols.sdb_database_options_init(ptr(options));
  const password = process.env.MICAHOST_SHIBADB_PASSWORD ?? '';
  /* Sec round4: keep the password bytes in this closure (referenced by
     the returned adapter) instead of globalThis, where any later code
     in the process could read the mirror password back out. */
  let passwordBytes: Uint8Array | null = null;
  if (password) {
    // sdb_database_options layout (64-bit): struct_size@0, page_size@4,
    // kdf_iterations@8, password ptr@16, password_size@24, cache@32...
    passwordBytes = enc(password);
    const view = new DataView(options.buffer);
    view.setBigUint64(16, BigInt(ptr(passwordBytes)), true);
    view.setBigUint64(24, BigInt(passwordBytes.length), true);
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
      /* Sec round4: only SDB_E_NOT_FOUND (10) means "absent". Corrupt /
         IO / auth failures used to masquerade as a missing key, so a
         damaged mirror verified as merely incomplete. */
      if (code === 10) return null;
      check(code, 'kv_get');
      const bytes = new Uint8Array(toArrayBuffer(Number(valueOut[0]), 0, Number(sizeOut[0])));
      const text = new TextDecoder().decode(bytes);
      lib.symbols.sdb_free(Number(valueOut[0]));
      return text;
    },
    delete(namespace, key) {
      const ns = enc(namespace); const k = enc(key);
      const code = lib.symbols.sdb_kv_delete(handle, ptr(ns), ns.length, ptr(k), k.length);
      if (code !== 0 && code !== 10) check(code, 'kv_delete');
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
    close() {
      void passwordBytes; // keep alive until close (see open above)
      lib.symbols.sdb_database_close(handle);
    },
  };
}

interface TableColumn { name: string; pk: number }

/**
 * Canonical JSON document for one row, built from .values() arrays
 * (value, typeof) pairs. Sec round4 fixes over the object-row version:
 * a real column named __rowid was silently dropped by the rowid alias
 * collision; int64 values beyond 2^53 lost precision through JS
 * numbers (now CAST to text in SQL and tagged $bigint); blobs were
 * tagged with a "b64:" string prefix a text value could impersonate
 * (now a $blob object no text value can collide with).
 */
function canonicalDocument(columns: TableColumn[], pairs: unknown[]): string {
  const document: Record<string, unknown> = {};
  columns.forEach((column, index) => {
    const value = pairs[index * 2];
    const type = pairs[index * 2 + 1];
    if (type === 'blob' && value instanceof Uint8Array) {
      document[column.name] = { $blob: Buffer.from(value).toString('base64') };
    } else if (type === 'integer' && typeof value === 'string') {
      document[column.name] = { $bigint: value };
    } else {
      document[column.name] = value;
    }
  });
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(document).sort()) sorted[key] = document[key];
  return JSON.stringify(sorted);
}

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Read one table's rows as [key, document] in deterministic key order.
 *  Rowid tables key by rowid; WITHOUT ROWID tables (which used to
 *  crash the whole mirror with "no such column: rowid") key by their
 *  primary-key values. */
function readTableRows(
  db: ReturnType<typeof database>, table: string, sql: string,
): Array<[string, string]> {
  const columns = db.query<TableColumn, []>(`PRAGMA table_info(${quoteIdent(table)})`).all();
  const withoutRowid = /WITHOUT\s+ROWID/i.test(sql);
  const pkColumns = columns.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
  const exprs = columns.map((column) => {
    const ident = quoteIdent(column.name);
    return `CASE WHEN typeof(${ident}) = 'integer' AND (${ident} > 9007199254740991 OR ${ident} < -9007199254740991) `
      + `THEN CAST(${ident} AS TEXT) ELSE ${ident} END, typeof(${ident})`;
  }).join(', ');
  const orderBy = withoutRowid
    ? pkColumns.map((c) => quoteIdent(c.name)).join(', ')
    : 'rowid';
  const select = withoutRowid ? exprs : `rowid, ${exprs}`;
  const rows = db.query<unknown, []>(
    `SELECT ${select} FROM ${quoteIdent(table)} ORDER BY ${orderBy}`,
  ).values() as unknown[][];
  return rows.map((row) => {
    const pairs = withoutRowid ? row : row.slice(1);
    const document = canonicalDocument(columns, pairs);
    if (!withoutRowid) return [String(row[0]), document] as [string, string];
    const pkValues = pkColumns.map((column) => {
      const index = columns.indexOf(column);
      return [pairs[index * 2 + 1], pairs[index * 2]];
    });
    return [JSON.stringify(pkValues), document] as [string, string];
  });
}

function readManifest(kv: KvAdapter, table: string): string[] | null {
  try {
    const raw = kv.get(META_NAMESPACE, `manifest:${table}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) && parsed.every((k) => typeof k === 'string') ? parsed : null;
  } catch { return null; }
}

/**
 * Mirror every SQLite table into the KV adapter and verify by reading
 * every document back and recomputing the checksum. Table names come
 * from sqlite_master (allowlist), never from input; row reads use a
 * quoted identifier from that allowlist only.
 *
 * Sec round4: the old mirror was put-only — deleted accounts/sessions
 * (password and token hashes) stayed in shibadb forever while verify
 * still passed on a >= count. Each table now stores a key manifest in
 * the meta namespace; keys from the previous manifest that are gone
 * from SQLite are deleted, counts must match exactly, and the
 * checksum is over the documents as stored, so verify can recompute
 * it from the mirror alone and anchor it to the report kept in
 * SQLite (meta inside the mirror is no longer trusted by itself).
 */
export function mirrorSqliteToShibadb(adapter?: KvAdapter): MirrorReport {
  const db = database();
  const tables = db.query<{ name: string; sql: string }, []>(
    "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all();
  const kv = adapter ?? openNativeShibadb();
  const hash = createHash('sha256');
  const counts: Record<string, number> = {};
  let totalRows = 0;
  let staleRemaining = false;
  try {
    for (const { name: table, sql } of tables) {
      const namespace = tableNamespace(table);
      const rows = readTableRows(db, table, sql ?? '');
      counts[table] = rows.length;
      totalRows += rows.length;
      const previousKeys = readManifest(kv, table) ?? [];
      const currentKeys = new Set(rows.map(([key]) => key));
      for (const staleKey of previousKeys) {
        if (currentKeys.has(staleKey)) continue;
        if (kv.delete) kv.delete(namespace, staleKey);
        else staleRemaining = true;
      }
      // Marker so empty tables still create the namespace: counting an
      // absent long-named namespace returns BUFFER_TOO_SMALL upstream.
      kv.put(namespace, '_mica_table', JSON.stringify({ table }));
      for (const [key, document] of rows) {
        hash.update(`${table}\0${key}\0${document}\n`);
        kv.put(namespace, key, document);
      }
      kv.put(META_NAMESPACE, `manifest:${table}`, JSON.stringify(rows.map(([key]) => key)));
    }
    const checksum = hash.digest('hex');
    /* Readback verification: exact counts (marker + rows, nothing
       stale) and the checksum recomputed from stored documents. */
    const readback = createHash('sha256');
    let readbackOk = !staleRemaining;
    for (const { name: table } of tables) {
      const namespace = tableNamespace(table);
      if (kv.count(namespace) !== counts[table] + 1) readbackOk = false;
      const keys = readManifest(kv, table);
      if (!keys || keys.length !== counts[table]) { readbackOk = false; continue; }
      for (const key of keys) {
        const document = kv.get(namespace, key);
        if (document === null) { readbackOk = false; continue; }
        readback.update(`${table}\0${key}\0${document}\n`);
      }
    }
    if (readback.digest('hex') !== checksum) readbackOk = false;
    const report: MirrorReport = {
      at: Date.now(), tables: counts, totalRows, checksum, backupPath: null, verified: readbackOk,
    };
    kv.put(META_NAMESPACE, 'last_mirror', JSON.stringify(report));
    if (!adapter) {
      /* Random suffix: the old second-resolution timestamp name let a
         same-second re-mirror silently overwrite the previous backup
         (native backup overwrites). */
      const backupPath = `${shibadbMirrorPath()}.backup-${new Date(report.at).toISOString().replaceAll(':', '-')}-${randomBytes(4).toString('hex')}`;
      kv.backup(backupPath);
      try { chmodSync(backupPath, 0o600); } catch { /* non-POSIX fs */ }
      report.backupPath = backupPath;
      kv.put(META_NAMESPACE, 'last_mirror', JSON.stringify(report));
    }
    writeSetting(MIRROR_KEY, JSON.stringify(report));
    return report;
  } finally {
    kv.close();
  }
}

/**
 * Verify the existing mirror: exact per-table counts and the checksum
 * recomputed from the stored documents, anchored to the report kept
 * in SQLite. Sec round4: the old verify trusted the meta document
 * inside the mirror itself and only checked counts with >=, so editing
 * a mirrored row (or the meta counts) still verified ok.
 */
export function verifyShibadbMirror(adapter?: KvAdapter): { ok: boolean; detail: string } {
  const state = getDbBackendState();
  if (!state.lastMirror) return { ok: false, detail: 'Chưa có bản mirror nào.' };
  const expected = state.lastMirror;
  const kv = adapter ?? openNativeShibadb();
  try {
    const meta = kv.get(META_NAMESPACE, 'last_mirror');
    if (!meta) return { ok: false, detail: 'Mirror thiếu metadata.' };
    let parsed: MirrorReport;
    try { parsed = JSON.parse(meta) as MirrorReport; } catch {
      return { ok: false, detail: 'Metadata mirror hỏng (JSON không đọc được).' };
    }
    if (parsed.checksum !== expected.checksum || parsed.totalRows !== expected.totalRows
      || parsed.at !== expected.at) {
      return { ok: false, detail: 'Metadata trong mirror không khớp báo cáo mirror lưu ở SQLite (có thể đã bị sửa).' };
    }
    const hash = createHash('sha256');
    let total = 0;
    for (const table of Object.keys(expected.tables).sort()) {
      const namespace = tableNamespace(table);
      const count = expected.tables[table];
      if (kv.count(namespace) !== count + 1) {
        return { ok: false, detail: `Số dòng mirror của ${table} không khớp (thừa/thiếu so với báo cáo).` };
      }
      const keys = readManifest(kv, table);
      if (!keys || keys.length !== count) {
        return { ok: false, detail: `Manifest mirror của ${table} thiếu hoặc không khớp số dòng.` };
      }
      for (const key of keys) {
        const document = kv.get(namespace, key);
        if (document === null) return { ok: false, detail: `Mirror thiếu dòng ${table}/${key}.` };
        hash.update(`${table}\0${key}\0${document}\n`);
        total += 1;
      }
    }
    if (total !== expected.totalRows || hash.digest('hex') !== expected.checksum) {
      return { ok: false, detail: 'Checksum mirror không khớp báo cáo ở SQLite (nội dung mirror đã thay đổi).' };
    }
    return { ok: true, detail: `${expected.totalRows} dòng, checksum ${expected.checksum.slice(0, 12)}…` };
  } finally {
    kv.close();
  }
}
