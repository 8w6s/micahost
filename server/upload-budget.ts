import { existsSync, statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { database } from './accounts';

/**
 * Đợt 24: shared disk budget for panel uploads (world .zip + .micasnap).
 *
 * Each upload reserves its expected size (Content-Length when known,
 * otherwise the module cap) BEFORE streaming, in a DB table so the
 * budget is honoured across panel processes, not just in-process.
 * A new upload is refused up front when free disk minus other live
 * reservations minus this upload would dip below the panel reserve —
 * previously snap uploads had no free-space check at all and two
 * concurrent 4 GiB uploads could fill the panel disk to ENOSPC.
 * Reservations expire (crashed uploader) and shrink as bytes land so
 * written bytes are not double-counted against free space.
 */

export const PANEL_DISK_RESERVE_BYTES = 512 * 1024 * 1024;
export const PANEL_UPLOAD_MIN_FREE_BYTES = 1024 ** 3;
const RESERVATION_TTL_MS = 6 * 3_600_000;

export class UploadBudgetError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = 'UploadBudgetError';
  }
}

const schemaReadyFor = new WeakSet<object>();
export function ensureUploadBudgetSchema(db: ReturnType<typeof database>): void {
  if (schemaReadyFor.has(db)) return;
  db.run(`CREATE TABLE IF NOT EXISTS upload_reservations (
    id TEXT PRIMARY KEY,
    bytes INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`);
  db.run('CREATE INDEX IF NOT EXISTS upload_reservations_expiry ON upload_reservations(expires_at)');
  schemaReadyFor.add(db);
}

export function panelFreeBytes(dir: string): number | null {
  try {
    const fsStat = statfsSync(existsSync(dir) ? dir : dirname(dir));
    return fsStat.bavail * fsStat.bsize;
  } catch {
    return null;
  }
}

export interface UploadReservation {
  /** Shrink the reservation as bytes land (avoid double-counting). */
  written(totalBytes: number): void;
  release(): void;
}

/**
 * Reserve `bytes` against the panel disk budget. Throws
 * UploadBudgetError (409) before any byte is written when the budget
 * cannot cover it. `freeBytes` is injectable for tests; production
 * callers pass the tmp dir and free space is read from statfs.
 */
export function reserveUploadBytes(
  bytes: number,
  opts: { dir: string; freeBytes?: number | null; now?: number },
): UploadReservation {
  const db = database();
  ensureUploadBudgetSchema(db);
  const now = opts.now ?? Date.now();
  const wanted = Math.max(0, Math.trunc(bytes));
  const free = opts.freeBytes !== undefined ? opts.freeBytes : panelFreeBytes(opts.dir);
  const id = randomUUID();
  const run = db.transaction(() => {
    db.query('DELETE FROM upload_reservations WHERE expires_at < ?').run(now);
    if (free !== null) {
      const reserved = db.query<{ total: number }, []>(
        'SELECT COALESCE(SUM(bytes), 0) AS total FROM upload_reservations',
      ).get()?.total ?? 0;
      if (free < PANEL_UPLOAD_MIN_FREE_BYTES
        || free - reserved - wanted < PANEL_DISK_RESERVE_BYTES) {
        throw new UploadBudgetError(
          'Đĩa máy chủ panel sắp đầy, tạm thời không nhận thêm file tải lên. Vui lòng liên hệ hỗ trợ.');
      }
    }
    db.query('INSERT INTO upload_reservations (id, bytes, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(id, wanted, now, now + RESERVATION_TTL_MS);
  });
  run.immediate();
  let lastShrinkAt = 0;
  let released = false;
  return {
    written(totalBytes: number) {
      if (released) return;
      // Throttle DB writes: shrink at most every 32 MiB landed.
      if (totalBytes - lastShrinkAt < 32 * 1024 * 1024) return;
      lastShrinkAt = totalBytes;
      try {
        db.query('UPDATE upload_reservations SET bytes = ?, expires_at = ? WHERE id = ?')
          .run(Math.max(0, wanted - totalBytes), Date.now() + RESERVATION_TTL_MS, id);
      } catch { /* budget check already done; shrink is best-effort */ }
    },
    release() {
      if (released) return;
      released = true;
      try {
        db.query('DELETE FROM upload_reservations WHERE id = ?').run(id);
      } catch { /* expiry is the backstop */ }
    },
  };
}
