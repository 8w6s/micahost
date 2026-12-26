import { database } from './accounts';
import { resolveGuestRefundHold } from './guest-refund-holds';
import { resolvePaymentReconciliationHold } from './payment-reconciliation';
import { recordAdminAudit } from './shop/coupons-audit';

/**
 * L1 (bughunt7): bulk hold resolve — each hold resolves AND audits in
 * one transaction (same shape as bulk card credit), so an audit
 * failure rolls that hold back instead of leaving resolved-but-
 * unaudited money, and one failure never aborts the rest or reports
 * partial success as total failure. Truncation at the cap is
 * reported, never silent.
 */
export const BULK_HOLDS_CAP = 50;

export interface BulkHoldsResult {
  resolved: number;
  /** Holds submitted (deduped, before cap). */
  total: number;
  /** Submitted beyond the cap and not attempted. */
  truncated: number;
  failed: number;
  /** L9 (bughunt8): already-resolved/missing holds — neither
   *  resolved nor failed, so totals reconcile:
   *  resolved + failed + skipped + truncated = total. */
  skipped: number;
}

export function resolveHoldsBulk(input: {
  guestHoldIds: string[];
  reconHoldIds: string[];
  adminId: number;
  adminEmail?: string;
  note?: string;
  now?: number;
}): BulkHoldsResult {
  const guestIds = [...new Set(input.guestHoldIds.filter(Boolean))];
  const reconIds = [...new Set(input.reconHoldIds.filter(Boolean))];
  const total = guestIds.length + reconIds.length;
  const guestBatch = guestIds.slice(0, BULK_HOLDS_CAP);
  const reconBatch = reconIds.slice(0, Math.max(0, BULK_HOLDS_CAP - guestBatch.length));
  const truncated = total - guestBatch.length - reconBatch.length;
  const note = String(input.note ?? '').slice(0, 200);
  const now = input.now ?? Date.now();
  const db = database();
  let resolved = 0;
  let failed = 0;
  let skipped = 0;
  const holdAmount = (table: string, holdId: string): number | null => {
    try {
      return db.query<{ amount: number }, [string]>(
        `SELECT amount FROM ${table} WHERE id = ?`).get(holdId)?.amount ?? null;
    } catch { return null; }
  };
  const attempt = (resolve: () => boolean, action: string, holdId: string, amount: number | null) => {
    try {
      const run = db.transaction((): boolean => {
        if (!resolve()) return false;
        // L6: audit detail carries the money amount.
        recordAdminAudit(input.adminId, action, 'payment-hold', holdId,
          `${amount !== null ? `${amount} VND` : 'amount unknown'}${note ? ` · ${note}` : ''}`,
          input.adminEmail ?? '');
        return true;
      });
      if (run.immediate()) resolved += 1;
      else skipped += 1;
    } catch {
      failed += 1;
    }
  };
  for (const holdId of guestBatch) {
    attempt(
      () => resolveGuestRefundHold(holdId, input.adminId, note, now),
      'Đã hoàn tiền khách thuê (hold)', holdId,
      holdAmount('rental_guest_refund_holds', holdId),
    );
  }
  for (const holdId of reconBatch) {
    attempt(
      () => resolvePaymentReconciliationHold(holdId, input.adminId, note, now),
      'Đã đối soát khoản giữ cổng thanh toán', holdId,
      holdAmount('payment_reconciliation_holds', holdId),
    );
  }
  return { resolved, total, truncated, failed, skipped };
}
