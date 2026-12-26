import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { backupDatabase, restoreDatabase, verifyDatabaseFile } from './db-backup';

const dir = mkdtempSync(join(tmpdir(), 'micahost-backup-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function makeDb(path: string, marker: string) {
  const db = new Database(path, { create: true, strict: true });
  db.run(`
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, email TEXT);
    CREATE TABLE orders (id TEXT PRIMARY KEY);
    CREATE TABLE invoices (id TEXT PRIMARY KEY);
    CREATE TABLE services (id TEXT PRIMARY KEY);
    CREATE TABLE catalog_products (id TEXT PRIMARY KEY);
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
