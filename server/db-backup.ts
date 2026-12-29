import {
  chmodSync, closeSync, constants, copyFileSync, existsSync, fsyncSync,
  lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync,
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
 * keeps a pre-restore snapshot of the current DB when forced. The
 * snapshot is best-effort raw when the current DB is corrupt/empty
 * (exactly when restore matters most): a VACUUM/verify failure falls
 * back to copying the file plus its -wal/-shm sidecars, and even a
 * raw-copy failure only warns under `force` instead of blocking.
 */

/** Tables a micahost DB must contain for a restore to be considered valid. */
export const REQUIRED_TABLES = ['accounts', 'orders', 'invoices', 'services', 'catalog_products'] as const;

/** Core columns each required table must carry (sec round4): a crafted
 *  file with five empty look-alike tables used to pass verify, restore,
 *  and then boot into a half-broken schema whose CREATE TABLE IF NOT
 *  EXISTS steps silently no-op against the wrong shape. */
const REQUIRED_COLUMNS: Record<string, string[]> = {
  accounts: ['id', 'email', 'password_hash', 'role'],
  orders: ['id', 'account_id', 'product_id', 'amount', 'status'],
  invoices: ['id', 'order_id', 'account_id', 'number', 'amount', 'status'],
  services: ['id', 'order_id', 'account_id', 'status', 'expires_at'],
  catalog_products: ['id', 'kind', 'name', 'monthly_price'],
};

/** True when both paths name the same file (symlink/hardlink alias),
 *  which string comparison cannot see (sec round4). */
function sameFile(a: string, b: string): boolean {
  try {
    const sa = statSync(a); const sb = statSync(b);
    return sa.dev === sb.dev && sa.ino === sb.ino;
  } catch { return false; }
}

/** True when anything (incl. a dangling symlink) sits at the path. */
function pathOccupied(path: string): boolean {
  try { lstatSync(path); return true; } catch { return false; }
}

export function verifyDatabaseFile(
  path: string,
  options: { allowWalSidecar?: boolean } = {},
): { sizeBytes: number; tables: string[]; schemaVersion: number } {
  const resolved = resolve(path);
  if (!existsSync(resolved)) throw new Error(`database file not found: ${resolved}`);
  /* Sec round4: a non-empty -wal sidecar means committed transactions
     live outside the main file. A readonly verify reads them through
     the WAL, but restore copies only the main file — verified state
     and restored state silently differed (money rows lost). Refuse
     and tell the operator to checkpoint / take a VACUUM INTO backup.
     allowWalSidecar is only for the post-restore check of the live
     file, where a running panel may already have opened a fresh WAL. */
  if (!options.allowWalSidecar) {
    const wal = `${resolved}-wal`;
    if (existsSync(wal) && statSync(wal).size > 0) {
      throw new Error(
        `${resolved} has a non-empty WAL sidecar (${wal}); committed data lives outside the main file ` +
        'and would be lost on restore — checkpoint it (PRAGMA wal_checkpoint(TRUNCATE)) or take a fresh `bun run db:backup` snapshot',
      );
    }
  }
  let db: Database | undefined;
  try {
    db = new Database(resolved, { readonly: true, strict: true });
    const integrity = db.query<{ integrity_check: string }, []>('PRAGMA integrity_check(100)').all();
    if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') {
      throw new Error(`integrity check failed for ${resolved}: ${integrity.map((r) => r.integrity_check).join('; ') || 'no result'}`);
    }
    const objects = db.query<{ type: string; name: string; sql: string | null }, []>(
      'SELECT type, name, sql FROM sqlite_master',
    ).all();
    const tables = objects.filter((o) => o.type === 'table').map((o) => o.name);
    const missing = REQUIRED_TABLES.filter((table) => !tables.includes(table));
    if (missing.length) {
      throw new Error(`${resolved} is not a micahost database (missing tables: ${missing.join(', ')})`);
    }
    for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
      const present = db.query<{ name: string }, []>(`PRAGMA table_info("${table}")`)
        .all().map((row) => row.name);
      const absent = columns.filter((column) => !present.includes(column));
      if (absent.length) {
        throw new Error(`${resolved} is not a micahost database (table ${table} missing columns: ${absent.join(', ')})`);
      }
    }
    /* Sec round4: schema objects are code. The app creates no views or
       virtual tables and only money_guard_* triggers; anything else in
       a backup is a planted trigger/view that would fire inside the
       panel after restore (role/balance rewrite on the next insert).
       A newer build adding objects must bump DB_SCHEMA_VERSION, which
       the version check below already refuses on old code. */
    for (const object of objects) {
      if (object.type === 'view') {
        throw new Error(`${resolved} contains unexpected view ${object.name}; refusing to restore a database with schema objects Micahost never creates`);
      }
      if (object.type === 'trigger'
        && !(object.name.startsWith('money_guard_') && /RAISE\s*\(\s*ABORT/i.test(object.sql ?? ''))) {
        throw new Error(`${resolved} contains unexpected trigger ${object.name}; refusing to restore a database with schema objects Micahost never creates`);
      }
      if (object.type === 'table' && /^CREATE VIRTUAL TABLE/i.test(object.sql ?? '')) {
        throw new Error(`${resolved} contains unexpected virtual table ${object.name}; refusing to restore a database with schema objects Micahost never creates`);
      }
    }
    /* FK orphans (orders/sessions pointing at accounts that do not
       exist) pass integrity_check but break money/auth invariants. */
    const fkViolations = db.query<{ table: string; parent: string }, []>(
      'PRAGMA foreign_key_check',
    ).all();
    if (fkViolations.length) {
      const sample = fkViolations.slice(0, 5).map((v) => `${v.table} -> ${v.parent}`).join(', ');
      throw new Error(`${resolved} has ${fkViolations.length} foreign-key violation(s) (${sample}); refusing to restore an inconsistent database`);
    }
    /* Data-shape sanity SQLite flexible typing cannot enforce: TEXT or
       negative money and non-enum roles in a crafted/legacy file. */
    const badRole = db.query<{ n: number }, []>(
      "SELECT COUNT(*) AS n FROM accounts WHERE role NOT IN ('customer', 'admin') OR typeof(email) <> 'text' OR email = ''",
    ).get()?.n ?? 0;
    if (badRole) throw new Error(`${resolved} has ${badRole} account(s) with an invalid role/email; refusing to restore`);
    const dupEmail = db.query<{ n: number }, []>(
      'SELECT COUNT(*) AS n FROM (SELECT 1 FROM accounts GROUP BY LOWER(email) HAVING COUNT(*) > 1)',
    ).get()?.n ?? 0;
    if (dupEmail) throw new Error(`${resolved} has duplicate case-insensitive account emails; resolve them before restoring`);
    for (const table of ['orders', 'invoices'] as const) {
      const badAmount = db.query<{ n: number }, []>(
        `SELECT COUNT(*) AS n FROM ${table} WHERE typeof(amount) <> 'integer' OR amount < 0`,
      ).get()?.n ?? 0;
      if (badAmount) throw new Error(`${resolved} has ${badAmount} ${table} row(s) with a non-integer or negative amount; refusing to restore`);
    }
    const accountColumns = db.query<{ name: string }, []>('PRAGMA table_info("accounts")')
      .all().map((row) => row.name);
    if (accountColumns.includes('balance')) {
      const badBalance = db.query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM accounts WHERE typeof(balance) <> 'integer' OR balance < 0",
      ).get()?.n ?? 0;
      if (badBalance) throw new Error(`${resolved} has ${badBalance} account(s) with a non-integer or negative balance; refusing to restore`);
    }
    // L8: refuse backups stamped by a newer schema than this build reads.
    const schemaVersion = db.query<{ user_version: number }, []>('PRAGMA user_version')
      .get()?.user_version ?? 0;
    if (schemaVersion < 0 || schemaVersion > DB_SCHEMA_VERSION) {
      throw new Error(
        `${resolved} uses schema version ${schemaVersion}, newer than this build supports (${DB_SCHEMA_VERSION}); upgrade Micahost before restoring it`,
      );
    }
    return { sizeBytes: statSync(resolved).size, tables, schemaVersion };
  } finally {
    db?.close();
  }
}

/** fsync a file (best effort on non-POSIX filesystems). */
function fsyncFile(path: string) {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    fsyncSync(fd);
  } catch { /* non-POSIX fs: durability is best-effort there */ }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** fsync a directory so a rename inside it survives a crash. */
function fsyncDir(path: string) {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    fsyncSync(fd);
  } catch { /* non-POSIX fs */ }
  finally { if (fd !== undefined) closeSync(fd); }
}

/** True when another connection holds a write/read lock on the DB
 *  (panel running a transaction). An idle open handle holds no lock
 *  and is not detected — stopping the panel is still required, this
 *  only catches the actively-writing case. Corrupt files report
 *  false: they are the raw-snapshot path's problem, not a lock. */
function databaseInUse(path: string): boolean {
  let db: Database | undefined;
  try {
    db = new Database(path, { strict: true });
    db.run('PRAGMA busy_timeout = 0');
    db.run('BEGIN EXCLUSIVE');
    db.run('ROLLBACK');
    return false;
  } catch (error) {
    return /busy|locked/i.test(error instanceof Error ? error.message : String(error));
  } finally {
    try { db?.close(); } catch { /* already closed */ }
  }
}

/** SQLite magic header check without opening the DB: opening a
 *  corrupt file can make SQLite discard its -wal/-shm sidecars, so
 *  the lock probe (and any open) must not run before the sidecars
 *  are preserved, and never needs to run on a non-SQLite file. */
function hasSqliteHeader(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(16);
    const read = readSync(fd, buf, 0, 16, 0);
    return read === 16 && buf.toString('latin1') === 'SQLite format 3\0';
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Raw byte copy of the DB plus -wal/-shm sidecars, 0600, fsynced.
 *  Used when the current DB cannot VACUUM/verify (corrupt or empty). */
function rawSnapshotDatabase(
  source: string, target: string,
  preservedSidecars?: Map<string, string>,
): void {
  copyFileSync(source, target, constants.COPYFILE_EXCL);
  try { chmodSync(target, 0o600); } catch { /* non-POSIX fs */ }
  fsyncFile(target);
  for (const ext of ['-wal', '-shm']) {
    const from = preservedSidecars?.get(ext) ?? `${source}${ext}`;
    if (!existsSync(from)) continue;
    const to = `${target}${ext}`;
    copyFileSync(from, to, constants.COPYFILE_EXCL);
    try { chmodSync(to, 0o600); } catch { /* non-POSIX fs */ }
    fsyncFile(to);
  }
  fsyncDir(dirname(target));
}

export function backupDatabase(source: string, target: string): { target: string; sizeBytes: number } {
  if (source === ':memory:') throw new Error('cannot back up an in-memory database');
  const resolvedSource = resolve(source);
  const resolvedTarget = resolve(target);
  if (resolvedSource.toLowerCase() === resolvedTarget.toLowerCase()) {
    throw new Error('backup destination must differ from the database');
  }
  if (!existsSync(resolvedSource)) throw new Error(`database file not found: ${resolvedSource}`);
  /* Sec round4: existsSync is false for a dangling symlink, and VACUUM
     INTO would happily write through it to wherever it points. Any
     occupied destination (file, symlink, fifo) is refused. */
  if (pathOccupied(resolvedTarget)) throw new Error(`backup destination already exists: ${resolvedTarget}`);
  if (sameFile(resolvedSource, resolvedTarget)) {
    throw new Error('backup destination must differ from the database');
  }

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
  fsyncFile(resolvedTarget);
  fsyncDir(dirname(resolvedTarget));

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
  /** Non-fatal problems the operator must see (raw/corrupt snapshot,
   *  snapshot failure under force, DB locked by a running panel). */
  warnings: string[];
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
  /* Sec round4: a symlink/hardlink alias of the live DB as the backup
     source passed the string check, then the restore copied the main
     file over itself and deleted the -wal sidecar — losing every
     uncheckpointed transaction. Compare inodes, not spellings. */
  if (sameFile(resolvedBackup, resolvedTarget)) {
    throw new Error('backup source and restore target must differ (same file via symlink/hardlink)');
  }
  /* Renaming over a symlinked target replaces the link, not the file
     the panel has open — the operator would think the DB was restored
     while the panel keeps serving the old one. Refuse and say so. */
  try {
    if (lstatSync(resolvedTarget).isSymbolicLink()) {
      throw new Error(`restore target ${resolvedTarget} is a symlink; restore onto the real database path instead`);
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('is a symlink')) throw error;
    /* target does not exist yet: fine */
  }
  /* Verify first: never clobber the live DB with a corrupt/foreign file. */
  verifyDatabaseFile(resolvedBackup);

  const warnings: string[] = [];
  const targetExists = existsSync(resolvedTarget);
  mkdirSync(dirname(resolvedTarget), { recursive: true });

  /* Preserve -wal/-shm bytes BEFORE any SQLite open of the current
     DB: opening a corrupt database can discard its sidecars, and
     the raw fallback snapshot must contain them. Only under force —
     without force we refuse before copying anything. */
  let snapshotPath: string | null = null;
  const preservedSidecars = new Map<string, string>();
  if (targetExists && options.force) {
    const stamp = (options.now ?? new Date()).toISOString().replace(/[:.]/g, '-');
    snapshotPath = `${resolvedTarget}.pre-restore-${stamp}`;
    if (existsSync(snapshotPath)) {
      snapshotPath = `${snapshotPath}-${randomBytes(4).toString('hex')}`;
    }
    for (const ext of ['-wal', '-shm']) {
      const from = `${resolvedTarget}${ext}`;
      if (!existsSync(from)) continue;
      const preserved = `${snapshotPath}${ext}.preserved`;
      try {
        copyFileSync(from, preserved, constants.COPYFILE_EXCL);
        try { chmodSync(preserved, 0o600); } catch { /* non-POSIX fs */ }
        preservedSidecars.set(ext, preserved);
      } catch { /* best effort; raw copy retries from the source */ }
    }
  }
  const dropPreserved = () => {
    for (const preserved of preservedSidecars.values()) {
      rmSync(preserved, { force: true });
    }
    preservedSidecars.clear();
  };

  const inUse = targetExists && hasSqliteHeader(resolvedTarget)
    && databaseInUse(resolvedTarget);
  if (inUse && !options.force) {
    throw new Error(
      `database ${resolvedTarget} is locked by a running process (panel still up?) — ` +
      'stop the panel first, then re-run with --force.',
    );
  }
  if (inUse && options.force) {
    warnings.push(
      'database was locked by a running process and --force was given: ' +
      'the running panel still holds the old file; stop it before starting again.');
  }
  if (targetExists && !options.force) {
    throw new Error(
      `refusing to overwrite existing database ${resolvedTarget} — stop the panel, ` +
      'then re-run with --force (a pre-restore snapshot is kept automatically).',
    );
  }

  let preRestoreSnapshot: string | null = null;
  if (targetExists && snapshotPath) {
    try {
      backupDatabase(resolvedTarget, snapshotPath);
      preRestoreSnapshot = snapshotPath;
    } catch (vacuumError) {
      /* Current DB corrupt/empty/foreign: VACUUM INTO or its verify
         threw. That must not block the very restore meant to fix it —
         keep a raw copy (with WAL/SHM) for forensics instead. */
      try {
        rawSnapshotDatabase(resolvedTarget, snapshotPath, preservedSidecars);
        preRestoreSnapshot = snapshotPath;
        warnings.push(
          `current database could not be snapshotted cleanly (${vacuumError instanceof Error ? vacuumError.message : String(vacuumError)}); ` +
          `kept a raw copy at ${snapshotPath} (plus -wal/-shm if present).`);
      } catch (rawError) {
        rmSync(snapshotPath, { force: true });
        rmSync(`${snapshotPath}-wal`, { force: true });
        rmSync(`${snapshotPath}-shm`, { force: true });
        warnings.push(
          `WARNING: could not snapshot the current database at all (${rawError instanceof Error ? rawError.message : String(rawError)}); ` +
          'continuing because --force was given. The previous database will be lost.');
      }
    } finally {
      dropPreserved();
    }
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
    fsyncFile(temp);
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
      fsyncDir(dirname(resolvedTarget));
      throw error;
    }
    fsyncFile(resolvedTarget);
    fsyncDir(dirname(resolvedTarget));
    for (const { to } of movedAside) rmSync(to, { force: true });
    if (movedAside.length) fsyncDir(dirname(resolvedTarget));
  } finally {
    rmSync(temp, { force: true });
  }
  try { chmodSync(resolvedTarget, 0o600); } catch { /* non-POSIX fs */ }

  /* Live file now: a still-running panel (force case) may already have
     opened a fresh WAL beside it; that is not the backup-sidecar loss
     the verify guard exists for. */
  const { sizeBytes } = verifyDatabaseFile(resolvedTarget, { allowWalSidecar: true });
  return { target: resolvedTarget, sizeBytes, preRestoreSnapshot, warnings };
}
