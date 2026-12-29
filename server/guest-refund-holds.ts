import { randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { database } from './accounts';
import { clampLimit } from './pagination';

/**
 * M2: guest (no-account) money that cannot be credited to a session must
 * NOT land in the host's spendable wallet. It is recorded here as an
 * escrow-style refund hold for admin/manual refund to the guest.
 */

export interface GuestRefundHold {
  id: string;
  session_id: string | null;
  payment_id: string | null;
  invoice_id: string | null;
  host_account_id: number | null;
  display_name: string;
  amount: number;
  reason: string;
  status: 'pending_refund' | 'resolved';
  created_at: number;
  resolved_at: number | null;
  resolved_by: number | null;
  resolution_note: string;
}

const schemaReadyFor = new WeakSet<object>();
export function ensureGuestRefundHoldSchema(db: Database): void {
  if (schemaReadyFor.has(db)) return;
  db.run(`CREATE TABLE IF NOT EXISTS rental_guest_refund_holds (
    id TEXT PRIMARY KEY,
    session_id TEXT,
    payment_id TEXT,
    invoice_id TEXT,
    host_account_id INTEGER,
    display_name TEXT NOT NULL DEFAULT '',
    amount INTEGER NOT NULL CHECK (amount > 0),
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending_refund'
      CHECK (status IN ('pending_refund', 'resolved')),
    created_at INTEGER NOT NULL,
    resolved_at INTEGER,
    resolved_by INTEGER,
    resolution_note TEXT NOT NULL DEFAULT ''
  )`);
  // L1: unique chỉ trên hold đang chờ — khoản chuyển muộn thứ hai cộng
  // dồn vào hold pending, còn sau khi đã resolve thì tạo hold mới.
  db.run('DROP INDEX IF EXISTS rental_guest_refund_holds_payment_reason');
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS rental_guest_refund_holds_payment_reason_pending
    ON rental_guest_refund_holds(payment_id, reason)
    WHERE payment_id IS NOT NULL AND status = 'pending_refund'`);
  db.run(`CREATE INDEX IF NOT EXISTS rental_guest_refund_holds_status
    ON rental_guest_refund_holds(status, created_at DESC)`);
  schemaReadyFor.add(db);
}

export function recordGuestRefundHold(
  db: Database,
  input: {
    sessionId?: string | null;
    paymentId?: string | null;
    invoiceId?: string | null;
    hostAccountId?: number | null;
    displayName?: string;
    amount: number;
    reason: string;
    now?: number;
  },
): string | null {
  if (!Number.isSafeInteger(input.amount) || input.amount <= 0) return null;
  ensureGuestRefundHoldSchema(db);
  const id = randomUUID();
  const result = db.query(`INSERT OR IGNORE INTO rental_guest_refund_holds
    (id, session_id, payment_id, invoice_id, host_account_id, display_name, amount, reason, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, input.sessionId ?? null, input.paymentId ?? null, input.invoiceId ?? null,
      input.hostAccountId ?? null, (input.displayName ?? '').slice(0, 80),
      input.amount, input.reason.slice(0, 200), input.now ?? Date.now());
  if (result.changes === 1) return id;
  // L1: đã có hold pending cùng payment+reason — cộng dồn số tiền nợ
  // khách thay vì bỏ qua khoản chuyển muộn thứ hai.
  if (input.paymentId) {
    const updated = db.query(
      `UPDATE rental_guest_refund_holds SET amount = amount + ?
       WHERE payment_id = ? AND reason = ? AND status = 'pending_refund'`,
    ).run(input.amount, input.paymentId, input.reason.slice(0, 200));
    if (updated.changes === 1) {
      return db.query<{ id: string }, [string, string]>(
        `SELECT id FROM rental_guest_refund_holds
         WHERE payment_id = ? AND reason = ? AND status = 'pending_refund'`,
      ).get(input.paymentId, input.reason.slice(0, 200))?.id ?? null;
    }
  }
  return null;
}

/** Count+total for badges/dashboard (perf 2026-12-27). */
export function guestRefundHoldSummary(): { count: number; amount: number } {
  const db = database();
  ensureGuestRefundHoldSchema(db);
  const row = db.query<{ count: number; amount: number }, []>(
    "SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS amount FROM rental_guest_refund_holds WHERE status = 'pending_refund'",
  ).get();
  return { count: row?.count ?? 0, amount: row?.amount ?? 0 };
}

/** Bughunt35: pending holds oldest-first at the DB (see reconciliation). */
export function listGuestRefundHolds(status: 'pending_refund' | 'resolved' | 'all' = 'pending_refund', limit = 100): GuestRefundHold[] {
  const db = database();
  ensureGuestRefundHoldSchema(db);
  const capped = clampLimit(limit, 100, 500);
  if (status === 'all') {
    return db.query<GuestRefundHold, [number]>(
      'SELECT * FROM rental_guest_refund_holds ORDER BY created_at DESC, rowid DESC LIMIT ?',
    ).all(capped);
  }
  return db.query<GuestRefundHold, [string, number]>(
    'SELECT * FROM rental_guest_refund_holds WHERE status = ? ORDER BY created_at ASC, rowid ASC LIMIT ?',
  ).all(status, capped);
}

export function resolveGuestRefundHold(id: string, adminAccountId: number, note = '', now = Date.now()): boolean {
  const db = database();
  ensureGuestRefundHoldSchema(db);
  const result = db.query(`UPDATE rental_guest_refund_holds
    SET status = 'resolved', resolved_at = ?, resolved_by = ?, resolution_note = ?
    WHERE id = ? AND status = 'pending_refund'`)
    .run(now, adminAccountId, note.slice(0, 500), id);
  return result.changes === 1;
}
