import { randomUUID } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { database } from './accounts';
import { clampLimit } from './pagination';

/**
 * L7: gateway money that cannot be safely auto-settled (e.g. a SePay memo
 * naming two invoices) is recorded here for the admin action queue instead
 * of only a console.warn nobody sees.
 */

export interface PaymentReconciliationHold {
  id: string;
  provider: string;
  external_id: string;
  amount: number;
  invoice_numbers: string;
  reason: string;
  payload: string;
  status: 'pending' | 'resolved';
  created_at: number;
  resolved_at: number | null;
  resolved_by: number | null;
  resolution_note: string;
}

const schemaReadyFor = new WeakSet<object>();
export function ensurePaymentReconciliationSchema(db: Database): void {
  if (schemaReadyFor.has(db)) return;
  db.run(`CREATE TABLE IF NOT EXISTS payment_reconciliation_holds (
    id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    external_id TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK (amount > 0),
    invoice_numbers TEXT NOT NULL DEFAULT '[]',
    reason TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'resolved')),
    created_at INTEGER NOT NULL,
    resolved_at INTEGER,
    resolved_by INTEGER,
    resolution_note TEXT NOT NULL DEFAULT ''
  )`);
  // Bughunt16: uniqueness must be pending-only. The legacy table-level
  // UNIQUE(provider, external_id) blocked a NEW hold for the same gateway
  // event after the first was resolved (PayPal dispute RESOLVED after an
  // early-resolved CREATED, crypto refunded_after_settle after failed),
  // silently losing real money from the admin queue. Rebuild legacy tables.
  const tableSql = db.query<{ sql: string }, []>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'payment_reconciliation_holds'",
  ).get()?.sql ?? '';
  if (/UNIQUE\s*\(\s*provider\s*,\s*external_id\s*\)/i.test(tableSql)) {
    db.transaction(() => {
      db.run(`CREATE TABLE payment_reconciliation_holds_new (
        id TEXT PRIMARY KEY, provider TEXT NOT NULL, external_id TEXT NOT NULL,
        amount INTEGER NOT NULL CHECK (amount > 0),
        invoice_numbers TEXT NOT NULL DEFAULT '[]', reason TEXT NOT NULL,
        payload TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'resolved')),
        created_at INTEGER NOT NULL, resolved_at INTEGER, resolved_by INTEGER,
        resolution_note TEXT NOT NULL DEFAULT '')`);
      db.run(`INSERT INTO payment_reconciliation_holds_new
        SELECT id, provider, external_id, amount, invoice_numbers, reason,
          payload, status, created_at, resolved_at, resolved_by, resolution_note
        FROM payment_reconciliation_holds`);
      db.run('DROP TABLE payment_reconciliation_holds');
      db.run('ALTER TABLE payment_reconciliation_holds_new RENAME TO payment_reconciliation_holds');
    }).immediate();
  }
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS payment_reconciliation_holds_pending_unique
    ON payment_reconciliation_holds(provider, external_id) WHERE status = 'pending'`);
  db.run(`CREATE INDEX IF NOT EXISTS payment_reconciliation_holds_status
    ON payment_reconciliation_holds(status, created_at DESC)`);
  schemaReadyFor.add(db);
}

export function recordPaymentReconciliationHold(input: {
  provider: string;
  externalId: string;
  amount: number;
  invoiceNumbers: string[];
  reason: string;
  payload?: string;
  now?: number;
}): string | null {
  if (!input.externalId || !Number.isSafeInteger(input.amount) || input.amount <= 0) return null;
  const db = database();
  ensurePaymentReconciliationSchema(db);
  const id = randomUUID();
  /* Same external money reported again with a better amount/reason
     (crypto partial 10% then 90%) must refresh the pending hold, not
     keep the first figure an admin would credit from. Resolved holds
     stay untouched. */
  const result = db.query(`INSERT INTO payment_reconciliation_holds
    (id, provider, external_id, amount, invoice_numbers, reason, payload, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(provider, external_id) WHERE status = 'pending' DO UPDATE SET
      amount = MAX(payment_reconciliation_holds.amount, excluded.amount),
      invoice_numbers = CASE WHEN excluded.amount >= payment_reconciliation_holds.amount
        THEN excluded.invoice_numbers ELSE payment_reconciliation_holds.invoice_numbers END,
      reason = CASE WHEN excluded.amount >= payment_reconciliation_holds.amount
        THEN excluded.reason ELSE payment_reconciliation_holds.reason END,
      payload = CASE WHEN excluded.amount >= payment_reconciliation_holds.amount
        THEN excluded.payload ELSE payment_reconciliation_holds.payload END`)
    .run(id, input.provider.slice(0, 40), input.externalId.slice(0, 200), input.amount,
      JSON.stringify(input.invoiceNumbers.slice(0, 20)), input.reason.slice(0, 200),
      (input.payload ?? '').slice(0, 8000), input.now ?? Date.now());
  if (result.changes === 1) {
    const row = db.query<{ id: string }, [string, string]>(
      "SELECT id FROM payment_reconciliation_holds WHERE provider = ? AND external_id = ? AND status = 'pending'",
    ).get(input.provider.slice(0, 40), input.externalId.slice(0, 200));
    return row?.id ?? id;
  }
  return null;
}

/** Count+total for badges/dashboard (perf 2026-12-27). */
export function paymentReconciliationHoldSummary(): { count: number; amount: number } {
  const db = database();
  ensurePaymentReconciliationSchema(db);
  const row = db.query<{ count: number; amount: number }, []>(
    "SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS amount FROM payment_reconciliation_holds WHERE status = 'pending'",
  ).get();
  return { count: row?.count ?? 0, amount: row?.amount ?? 0 };
}

/** Bughunt35: pending holds oldest-first at the DB, so the 100-row cap
 *  can never hide the longest-waiting money (ux10 sorted only the
 *  newest 100 it had fetched). Resolved/all stay newest-first. */
export function listPaymentReconciliationHolds(
  status: 'pending' | 'resolved' | 'all' = 'pending',
  limit = 100,
): PaymentReconciliationHold[] {
  const db = database();
  ensurePaymentReconciliationSchema(db);
  const capped = clampLimit(limit, 100, 500);
  if (status === 'all') {
    return db.query<PaymentReconciliationHold, [number]>(
      'SELECT * FROM payment_reconciliation_holds ORDER BY created_at DESC, rowid DESC LIMIT ?',
    ).all(capped);
  }
  const order = status === 'resolved' ? 'DESC' : 'ASC';
  return db.query<PaymentReconciliationHold, [string, number]>(
    `SELECT * FROM payment_reconciliation_holds WHERE status = ? ORDER BY created_at ${order}, rowid ${order} LIMIT ?`,
  ).all(status, capped);
}

/** Hunt75: a later webhook can settle/return money an earlier hold was
 *  parked for (crypto partially_paid -> finished/refunded). Resolve that
 *  exact hold so the queue never asks an admin to chase settled money. */
export function resolvePaymentReconciliationHoldByExternal(
  provider: string,
  externalId: string,
  note = '',
  now = Date.now(),
): boolean {
  const db = database();
  ensurePaymentReconciliationSchema(db);
  const result = db.query(`UPDATE payment_reconciliation_holds
    SET status = 'resolved', resolved_at = ?, resolution_note = ?, payload = ''
    WHERE provider = ? AND external_id = ? AND status = 'pending'`)
    .run(now, note.slice(0, 500), provider.slice(0, 40), externalId.slice(0, 200));
  return result.changes === 1;
}

export function resolvePaymentReconciliationHold(
  id: string,
  adminAccountId: number,
  note = '',
  now = Date.now(),
): boolean {
  const db = database();
  ensurePaymentReconciliationSchema(db);
  // L2: payload thô chứa thông tin người chuyển — xoá khi đã đối soát xong.
  const result = db.query(`UPDATE payment_reconciliation_holds
    SET status = 'resolved', resolved_at = ?, resolved_by = ?, resolution_note = ?, payload = ''
    WHERE id = ? AND status = 'pending'`)
    .run(now, adminAccountId, note.slice(0, 500), id);
  return result.changes === 1;
}
