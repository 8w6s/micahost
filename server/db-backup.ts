import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Database } from 'bun:sqlite';

/**
 * SQLite backup / restore primitives shared by `db:backup` and
 * `db:restore` (server/backup.ts, server/restore.ts) and their tests.
 *
 * Backup uses VACUUM INTO: a consistent snapshot including committed WAL
 * pages, safe while the panel is running. Restore verifies the backup
 * before touching the live DB, refuses to overwrite without `force`, and
 * keeps a pre-restore snapshot of the current DB when forced.
 */

/** Tables a micahost DB must contain for a restore to be considered valid. */
export const REQUIRED_TABLES = ['accounts', 'orders', 'invoices', 'services', 'catalog_products'] as const;

export function verifyDatabaseFile(path: string): { sizeBytes: number; tables: string[] } {
  const resolved = resolve(path);
  if (!existsSync(resolved)) throw new Error(`database file not found: ${resolved}`);
  let db: Database | undefined;
  try {
    db = new Database(resolved, { readonly: true, strict: true });
    const integrity = db.query('PRAGMA integrity_check').get() as { integrity_check: string } | null;
    if (integrity?.integrity_check !== 'ok') {
      throw new Error(`integrity check failed for ${resolved}: ${integrity?.integrity_check ?? 'no result'}`);
    }
    const tables = db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table'",
    ).all().map((row) => row.name);
    const missing = REQUIRED_TABLES.filter((table) => !tables.includes(table));
    if (missing.length) {
      throw new Error(`${resolved} is not a micahost database (missing tables: ${missing.join(', ')})`);
    }
    return { sizeBytes: statSync(resolved).size, tables };
  } finally {
    db?.close();
  }
}

export function backupDatabase(source: string, target: string): { target: string; sizeBytes: number } {
  if (source === ':memory:') throw new Error('cannot back up an in-memory database');
  const resolvedSource = resolve(source);
  const resolvedTarget = resolve(target);
  if (resolvedSource.toLowerCase() === resolvedTarget.toLowerCase()) {
    throw new Error('backup destination must differ from the database');
  }
  if (!existsSync(resolvedSource)) throw new Error(`database file not found: ${resolvedSource}`);
  if (existsSync(resolvedTarget)) throw new Error(`backup destination already exists: ${resolvedTarget}`);

  mkdirSync(dirname(resolvedTarget), { recursive: true });
  let db: Database | undefined;
  try {
    db = new Database(resolvedSource, { strict: true });
    /* VACUUM INTO reads a consistent snapshot, including committed WAL pages.
       It refuses to write into an existing file, which also guards races. */
    db.query('VACUUM INTO ?').run(resolvedTarget);
  } catch (error) {
    rmSync(resolvedTarget, { force: true });
    throw error;
  } finally {
    db?.close();
  }

  try {
    const { sizeBytes } = verifyDatabaseFile(resolvedTarget);
    return { target: resolvedTarget, sizeBytes };
  } catch (error) {
    rmSync(resolvedTarget, { force: true });
    throw error;
  }
}

export interface RestoreResult {
  target: string;
  sizeBytes: number;
  /** Snapshot of the previous live DB, when one existed and force was used. */
  preRestoreSnapshot: string | null;
}

export function restoreDatabase(
  backupPath: string,
  target: string,
  options: { force?: boolean; now?: Date } = {},
): RestoreResult {
  if (target === ':memory:') throw new Error('cannot restore into an in-memory database');
  const resolvedBackup = resolve(backupPath);
  const resolvedTarget = resolve(target);
  if (resolvedBackup.toLowerCase() === resolvedTarget.toLowerCase()) {
    throw new Error('backup source and restore target must differ');
  }
  /* Verify first: never clobber the live DB with a corrupt/foreign file. */
  verifyDatabaseFile(resolvedBackup);

  const targetExists = existsSync(resolvedTarget);
  if (targetExists && !options.force) {
    throw new Error(
      `refusing to overwrite existing database ${resolvedTarget} — stop the panel, ` +
      'then re-run with --force (a pre-restore snapshot is kept automatically).',
    );
  }

  mkdirSync(dirname(resolvedTarget), { recursive: true });

  let preRestoreSnapshot: string | null = null;
  if (targetExists) {
    const stamp = (options.now ?? new Date()).toISOString().replace(/[:.]/g, '-');
    preRestoreSnapshot = `${resolvedTarget}.pre-restore-${stamp}`;
    backupDatabase(resolvedTarget, preRestoreSnapshot);
  }

  /* Copy via a temp file in the same directory, then rename over the
     target so a crash mid-copy cannot leave a half-written live DB. */
  const temp = `${resolvedTarget}.restore-tmp-${process.pid}`;
  try {
    copyFileSync(resolvedBackup, temp);
    verifyDatabaseFile(temp);
    /* Stale WAL/SHM from the old DB would corrupt reads of the new file. */
    rmSync(`${resolvedTarget}-wal`, { force: true });
    rmSync(`${resolvedTarget}-shm`, { force: true });
    renameSync(temp, resolvedTarget);
  } finally {
    rmSync(temp, { force: true });
  }

  const { sizeBytes } = verifyDatabaseFile(resolvedTarget);
  return { target: resolvedTarget, sizeBytes, preRestoreSnapshot };
}
