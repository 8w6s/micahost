import {
  chmodSync, constants, copyFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { DB_SCHEMA_VERSION } from './db-schema';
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

export function verifyDatabaseFile(path: string): { sizeBytes: number; tables: string[]; schemaVersion: number } {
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
    // L8: refuse backups stamped by a newer schema than this build reads.
    const schemaVersion = db.query<{ user_version: number }, []>('PRAGMA user_version')
      .get()?.user_version ?? 0;
    if (schemaVersion > DB_SCHEMA_VERSION) {
      throw new Error(
        `${resolved} uses schema version ${schemaVersion}, newer than this build supports (${DB_SCHEMA_VERSION}); upgrade Micahost before restoring it`,
      );
    }
    return { sizeBytes: statSync(resolved).size, tables, schemaVersion };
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
  // L8: backups contain password/session hashes — create 0600 from the
  // start (umask around the synchronous VACUUM INTO), not world-readable.
  const previousUmask = process.umask(0o077);
  try {
    db = new Database(resolvedSource, { strict: true });
    /* VACUUM INTO reads a consistent snapshot, including committed WAL pages.
       It refuses to write into an existing file, which also guards races. */
    db.query('VACUUM INTO ?').run(resolvedTarget);
  } catch (error) {
    rmSync(resolvedTarget, { force: true });
    throw error;
  } finally {
    process.umask(previousUmask);
    db?.close();
  }
  try { chmodSync(resolvedTarget, 0o600); } catch { /* non-POSIX fs */ }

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
     target so a crash mid-copy cannot leave a half-written live DB.
     L8: unpredictable temp name + O_EXCL copy (no symlink following),
     0600, and WAL/SHM are moved aside (not deleted) until the rename
     lands, so a crash cannot strand the old DB without its WAL. */
  const suffix = randomBytes(8).toString('hex');
  const temp = `${resolvedTarget}.restore-tmp-${process.pid}-${suffix}`;
  const movedAside: Array<{ from: string; to: string }> = [];
  try {
    copyFileSync(resolvedBackup, temp, constants.COPYFILE_EXCL);
    try { chmodSync(temp, 0o600); } catch { /* non-POSIX fs */ }
    verifyDatabaseFile(temp);
    for (const ext of ['-wal', '-shm']) {
      const from = `${resolvedTarget}${ext}`;
      if (existsSync(from)) {
        const to = `${from}.pre-restore-${suffix}`;
        renameSync(from, to);
        movedAside.push({ from, to });
      }
    }
    try {
      renameSync(temp, resolvedTarget);
    } catch (error) {
      for (const { from, to } of movedAside) {
        try { renameSync(to, from); } catch { /* best effort */ }
      }
      throw error;
    }
    for (const { to } of movedAside) rmSync(to, { force: true });
  } finally {
    rmSync(temp, { force: true });
  }
  try { chmodSync(resolvedTarget, 0o600); } catch { /* non-POSIX fs */ }

  const { sizeBytes } = verifyDatabaseFile(resolvedTarget);
  return { target: resolvedTarget, sizeBytes, preRestoreSnapshot };
}
