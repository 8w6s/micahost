/**
 * Workspace "next action" invoice choice (hunt16).
 *
 * The state-chosen primary must never say "Pay" for an invoice the user
 * cannot or should not pay again: payment already reported and being
 * verified (double-pay risk), demo rows, or a VPS invoice still waiting
 * for infrastructure. Top-up invoices stay payable, but they never count
 * toward the wallet shortfall — paying one IS the top-up, so counting it
 * made the UI ask for a second top-up to cover the first.
 */

export interface NextActionInvoice {
  id: string;
  amount: number;
  status: string;
  due_at: number;
  is_demo?: number | null;
  payment_status?: string | null;
  invoice_type?: string | null;
  partial_paid_amount?: number | null;
}

/** Ux10: money still to pay on an invoice — a gateway partial already
 * received must not be asked for again in totals/shortfalls. */
export function invoiceRemainingAmount(
  invoice: Pick<NextActionInvoice, 'amount' | 'partial_paid_amount'>,
): number {
  return Math.max(0, invoice.amount - Math.max(0, invoice.partial_paid_amount ?? 0));
}

export function actionableUnpaidInvoices<T extends NextActionInvoice>(
  invoices: T[],
  needsInfrastructure: (invoice: T) => boolean,
): T[] {
  return invoices
    .filter((item) => item.status === 'unpaid'
      && item.is_demo !== 1
      && item.payment_status !== 'pending'
      && !needsInfrastructure(item))
    .sort((a, b) => a.due_at - b.due_at);
}

/**
 * Wallet shortfall against actionable invoices the wallet can actually
 * pay: non-topup and not part-paid (bughunt35: a gateway partial blocks
 * wallet payment, so counting its remainder told customers a top-up
 * would cover an invoice it never can — callers had to pre-filter).
 */
export function walletShortfallFor(
  actionable: NextActionInvoice[],
  walletBalance: number,
): number {
  const due = actionable
    .filter((item) => item.invoice_type !== 'topup' && (item.partial_paid_amount ?? 0) === 0)
    .reduce((sum, item) => sum + invoiceRemainingAmount(item), 0);
  return Math.max(0, due - Math.max(0, walletBalance));
}

/**
 * Whole days until a stamp, for "due today / tomorrow / in N days" copy.
 * Floor for future stamps (in 1h = today, not tomorrow) and ceil for past
 * ones (1h ago = 1 day overdue, not today) — plain Math.ceil got both
 * wrong at the boundary.
 */
export function daysUntilStamp(stamp: number, now = Date.now()): number {
  const diff = stamp - now;
  return diff >= 0
    ? Math.floor(diff / 86_400_000)
    : -Math.max(1, Math.floor(-diff / 86_400_000));
}
