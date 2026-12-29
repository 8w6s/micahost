import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { backupDatabase, restoreDatabase, verifyDatabaseFile } from './db-backup';

const dir = mkdtempSync(join(tmpdir(), 'micahost-backup-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function makeDb(path: string, marker: string) {
  const db = new Database(path, { create: true, strict: true });
  db.run(`
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, email TEXT, password_hash TEXT, role TEXT);
    CREATE TABLE orders (id TEXT PRIMARY KEY, account_id INTEGER, product_id TEXT, amount INTEGER, status TEXT);
    CREATE TABLE invoices (id TEXT PRIMARY KEY, order_id TEXT, account_id INTEGER, number TEXT, amount INTEGER, status TEXT);
    CREATE TABLE services (id TEXT PRIMARY KEY, order_id TEXT, account_id INTEGER, status TEXT, expires_at INTEGER);
    CREATE TABLE catalog_products (id TEXT PRIMARY KEY, kind TEXT, name TEXT, monthly_price INTEGER);
    CREATE TABLE marker (value TEXT);
  `);
  db.query('INSERT INTO marker VALUES (?)').run(marker);
  db.close();
}

function readMarker(path: string): string {
  const db = new Database(path, { readonly: true, strict: true });
  const row = db.query<{ value: string }, []>('SELECT value FROM marker').get();
  db.close();
  return row?.value ?? '';
}

test('backup -> mutate -> restore round-trip on a temp DB', () => {
  const live = join(dir, 'live.sqlite');
  const backup = join(dir, 'backups', 'snap.sqlite');
  makeDb(live, 'before');

  const saved = backupDatabase(live, backup);
  expect(saved.sizeBytes).toBeGreaterThan(0);
  expect(verifyDatabaseFile(backup).tables).toContain('accounts');

  const db = new Database(live, { strict: true });
  db.query("UPDATE marker SET value = 'after'").run();
  db.close();
  expect(readMarker(live)).toBe('after');

  /* Refuses to clobber without force... */
  expect(() => restoreDatabase(backup, live)).toThrow(/--force/);
  expect(readMarker(live)).toBe('after');

  /* ...and with force it snapshots the current DB first. */
  const result = restoreDatabase(backup, live, { force: true });
  expect(readMarker(live)).toBe('before');
  expect(result.preRestoreSnapshot).not.toBeNull();
  expect(existsSync(result.preRestoreSnapshot!)).toBe(true);
  expect(readMarker(result.preRestoreSnapshot!)).toBe('after');
});

test('restore into a fresh path needs no force', () => {
  const live = join(dir, 'fresh-source.sqlite');
  const backup = join(dir, 'fresh-backup.sqlite');
  const target = join(dir, 'restored', 'micahost.sqlite');
  makeDb(live, 'fresh');
  backupDatabase(live, backup);
  const result = restoreDatabase(backup, target);
  expect(result.preRestoreSnapshot).toBeNull();
  expect(readMarker(target)).toBe('fresh');
});

test('backup refuses overwrite, self-copy, and missing source', () => {
  const live = join(dir, 'guard.sqlite');
  makeDb(live, 'guard');
  expect(() => backupDatabase(live, live)).toThrow(/must differ/);
  expect(() => backupDatabase(join(dir, 'nope.sqlite'), join(dir, 'x.sqlite'))).toThrow(/not found/);
  const once = join(dir, 'once.sqlite');
  backupDatabase(live, once);
  expect(() => backupDatabase(live, once)).toThrow(/already exists/);
});

test('corrupt or foreign backups are rejected before touching the target', () => {
  const target = join(dir, 'victim.sqlite');
  makeDb(target, 'victim');

  const corrupt = join(dir, 'corrupt.sqlite');
  writeFileSync(corrupt, 'this is not sqlite at all');
  expect(() => verifyDatabaseFile(corrupt)).toThrow();
  expect(() => restoreDatabase(corrupt, target, { force: true })).toThrow();
  expect(readMarker(target)).toBe('victim');

  const foreign = join(dir, 'foreign.sqlite');
  const db = new Database(foreign, { create: true, strict: true });
  db.run('CREATE TABLE something_else (id INTEGER)');
  db.close();
  expect(() => restoreDatabase(foreign, target, { force: true })).toThrow(/not a micahost database/);
  expect(readMarker(target)).toBe('victim');
});

test('prod3: boot refuses a DB stamped newer than this build (rollback guard)', () => {
  const future = join(dir, 'future.sqlite');
  makeDb(future, 'from-the-future');
  const stamp = new Database(future, { strict: true });
  stamp.run('PRAGMA user_version = 99');
  stamp.close();
  // database() caches per-process, so probe in a subprocess.
  const proc = Bun.spawnSync(
    ['bun', '-e', "import('./server/accounts.ts').then((m) => m.database())"],
    { cwd: join(import.meta.dir, '..'), env: { ...process.env, MICAHOST_DB: future } },
  );
  expect(proc.exitCode).not.toBe(0);
  expect(proc.stderr.toString()).toContain('newer than this build supports');
});

test('A5: restore --force over a corrupt or empty current DB keeps a raw snapshot', () => {
  const source = join(dir, 'a5-source.sqlite');
  const backup = join(dir, 'a5-backup.sqlite');
  makeDb(source, 'good');
  backupDatabase(source, backup);

  // Corrupt current DB with WAL/SHM sidecars: VACUUM/verify cannot
  // snapshot it, but that must not block the fixing restore.
  const corrupt = join(dir, 'a5-corrupt.sqlite');
  writeFileSync(corrupt, 'garbage-not-sqlite');
  writeFileSync(`${corrupt}-wal`, 'wal-bytes');
  writeFileSync(`${corrupt}-shm`, 'shm-bytes');
  const result = restoreDatabase(backup, corrupt, { force: true });
  expect(readMarker(corrupt)).toBe('good');
  expect(result.preRestoreSnapshot).not.toBeNull();
  expect(result.warnings.join(' ')).toContain('raw copy');
  expect(readFileSync(result.preRestoreSnapshot!, 'utf8')).toBe('garbage-not-sqlite');
  expect(readFileSync(`${result.preRestoreSnapshot}-wal`, 'utf8')).toBe('wal-bytes');
  expect(readFileSync(`${result.preRestoreSnapshot}-shm`, 'utf8')).toBe('shm-bytes');

  // Empty (0-byte) current DB: same raw-snapshot path.
  const empty = join(dir, 'a5-empty.sqlite');
  writeFileSync(empty, '');
  const emptyResult = restoreDatabase(backup, empty, { force: true });
  expect(readMarker(empty)).toBe('good');
  expect(emptyResult.preRestoreSnapshot).not.toBeNull();
  expect(existsSync(emptyResult.preRestoreSnapshot!)).toBe(true);
});

test('A5: locked current DB is refused without force, warned with force', () => {
  const source = join(dir, 'a5-lock-source.sqlite');
  const backup = join(dir, 'a5-lock-backup.sqlite');
  makeDb(source, 'unlocked-good');
  backupDatabase(source, backup);
  const live = join(dir, 'a5-locked.sqlite');
  makeDb(live, 'locked-live');
  const holder = new Database(live, { strict: true });
  holder.run('BEGIN EXCLUSIVE');
  holder.query("UPDATE marker SET value = 'locked-live-2'").run();
  try {
    expect(() => restoreDatabase(backup, live)).toThrow(/locked|panel/);
    const result = restoreDatabase(backup, live, { force: true });
    expect(result.warnings.join(' ')).toContain('locked');
  } finally {
    try { holder.run('ROLLBACK'); } catch { /* file replaced under us */ }
    holder.close();
  }
  expect(readMarker(live)).toBe('unlocked-good');
});
