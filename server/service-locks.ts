import { randomBytes } from 'node:crypto';
import { database } from './accounts';

/**
 * Per-service operation locks shared across modules AND processes
 * (bughunt5 M4, cross-process fix đợt 17).
 *
 * A backup restore holds the restore lock for its WHOLE duration
 * (pre-restore safety backup → stop → extraction). While held:
 * panel power / wake / sleep transitions, backup create/delete and a
 * second restore for the same service are refused, so nobody can start
 * the container into half-extracted files or delete the safety copy
 * the restore flow advertises as its fallback.
 *
 * The lock lives in SQLite, not process memory: deploy runs web, api
 * and wake-proxy as separate processes, and the dangerous counterparts
 * (backup/snapshot/sleep schedulers, wake-on-join) run in the api /
 * wake-proxy process while restore runs in web. An in-memory Set was
 * invisible across that boundary. Ownership is a random token —
 * release only deletes our own row — and a heartbeat keeps the row
 * fresh; a row whose heartbeat is older than the TTL is stale (owner
 * process died mid-restore) and may be taken over, so a crash cannot
 * wedge the service forever.
 */

const LOCK_TTL_MS = 10 * 60_000;
const HEARTBEAT_MS = 30_000;

interface HeldLock { token: string; timer: ReturnType<typeof setInterval> }
const held = new Map<string, HeldLock>();

let schemaReadyFor: ReturnType<typeof database> | null = null;
export function ensureServiceLockSchema(db = database()): void {
  if (schemaReadyFor === db) return;
  db.run(`CREATE TABLE IF NOT EXISTS service_restore_locks (
    service_id TEXT PRIMARY KEY,
    owner_token TEXT NOT NULL,
    acquired_at INTEGER NOT NULL,
    heartbeat_at INTEGER NOT NULL
  )`);
  schemaReadyFor = db;
}

function lockDb() {
  const db = database();
  ensureServiceLockSchema(db);
  return db;
}

/** Returns false when a restore is already running for the service. */
export function acquireRestoreLock(serviceId: string): boolean {
  if (held.has(serviceId)) return false;
  const db = lockDb();
  const now = Date.now();
  const token = randomBytes(16).toString('hex');
  const inserted = db.query(
    `INSERT INTO service_restore_locks (service_id, owner_token, acquired_at, heartbeat_at)
     VALUES (?, ?, ?, ?) ON CONFLICT(service_id) DO NOTHING`,
  ).run(serviceId, token, now, now);
  if (inserted.changes === 0) {
    // Someone holds it — take over only a stale row (owner died), with
    // a CAS on the stale heartbeat so two stealers cannot both win.
    const stolen = db.query(
      `UPDATE service_restore_locks
       SET owner_token = ?, acquired_at = ?, heartbeat_at = ?
       WHERE service_id = ? AND heartbeat_at < ?`,
    ).run(token, now, now, serviceId, now - LOCK_TTL_MS);
    if (stolen.changes === 0) return false;
  }
  const timer = setInterval(() => {
    try {
      database().query(
        'UPDATE service_restore_locks SET heartbeat_at = ? WHERE service_id = ? AND owner_token = ?',
      ).run(Date.now(), serviceId, token);
    } catch { /* DB closing/switching: TTL takeover is the backstop */ }
  }, HEARTBEAT_MS);
  timer.unref?.();
  held.set(serviceId, { token, timer });
  return true;
}

export function releaseRestoreLock(serviceId: string): void {
  const own = held.get(serviceId);
  if (!own) return; // never release another owner's lock
  held.delete(serviceId);
  clearInterval(own.timer);
  try {
    lockDb().query(
      'DELETE FROM service_restore_locks WHERE service_id = ? AND owner_token = ?',
    ).run(serviceId, own.token);
  } catch { /* stale-TTL takeover will clear it */ }
}

export function isRestoreInProgress(serviceId: string): boolean {
  if (held.has(serviceId)) return true;
  try {
    const row = lockDb().query<{ heartbeat_at: number }, [string]>(
      'SELECT heartbeat_at FROM service_restore_locks WHERE service_id = ?',
    ).get(serviceId);
    return Boolean(row && row.heartbeat_at >= Date.now() - LOCK_TTL_MS);
  } catch {
    /* Round11 fail-closed: an unreadable lock table (DB locked past
       busy_timeout, schema damage) must refuse power/backup/delete
       briefly rather than let a start land in half-restored files.
       lockDb() creates the table, so this only fires on real DB
       failure — exactly when proceeding is least safe. */
    return true;
  }
}

export const RESTORE_IN_PROGRESS_MESSAGE =
  'Đang khôi phục bản sao lưu cho server này, vui lòng chờ khôi phục hoàn tất.';

/**
 * Round7: restore-lock check usable INSIDE a caller's immediate
 * transaction (backup delete/prune claim). The lock row insert and
 * the caller's write transaction serialize on the SQLite write lock:
 * either the restore lock lands first (this check sees it and the
 * delete refuses) or the delete claims the row first (the restore
 * then reads a missing backup and aborts before touching files).
 * Checking isRestoreInProgress() before the transaction left a
 * cross-process preemption window between check and unlink.
 */
export function restoreLockHeld(serviceId: string): boolean {
  /* Same fail-closed rule as isRestoreInProgress (round11). */
  return isRestoreInProgress(serviceId);
}

/**
 * Round7: per-service panel power serialization. Power handlers
 * checked panelPowerGuard, then awaited the node call with nothing
 * stopping a second tab's stop/restart/kill interleaving into the
 * first (start+stop ordering was whichever node call landed last,
 * and a start could land mid-restore-extract after passing the
 * guard before the restore lock was taken). The panel API lives in
 * the web process, so an in-memory queue per service is the right
 * scope; callers recheck their guards inside the lock. Waiters are
 * bounded and time out instead of executing stale intent minutes
 * later (same shape as the modpack install lock).
 */
const POWER_LOCK_WAIT_MS = 45_000;
const POWER_LOCK_MAX_WAITERS = 4;
const powerLocks = new Map<string, { tail: Promise<void>; waiters: number }>();

export async function withServicePowerLock<T>(
  serviceId: string,
  run: () => Promise<T>,
): Promise<T> {
  let lock = powerLocks.get(serviceId);
  if (!lock) {
    lock = { tail: Promise.resolve(), waiters: 0 };
    powerLocks.set(serviceId, lock);
  }
  if (lock.waiters >= POWER_LOCK_MAX_WAITERS) {
    throw new Error('Server đang xử lý lệnh nguồn khác; chờ xong rồi thử lại.');
  }
  const queued = lock.waiters > 0;
  lock.waiters += 1;
  let release!: () => void;
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const previous = lock.tail;
  lock.tail = previous.then(() => mine);
  try {
    if (queued) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('Server đang xử lý lệnh nguồn khác; chờ xong rồi thử lại.')),
          POWER_LOCK_WAIT_MS,
        );
        timer.unref?.();
      });
      try {
        await Promise.race([previous, timedOut]);
      } finally {
        clearTimeout(timer);
      }
    } else {
      await previous;
    }
    return await run();
  } finally {
    lock.waiters -= 1;
    release();
    if (lock.waiters === 0 && powerLocks.get(serviceId) === lock) {
      powerLocks.delete(serviceId);
    }
  }
}
