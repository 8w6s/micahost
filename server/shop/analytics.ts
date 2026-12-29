import { database } from '../accounts';
import { demoProductId as DEMO_PRODUCT_ID, walletTopupProductId as WALLET_TOPUP_PRODUCT_ID } from '../shop';

export interface DailyRevenuePoint {
  day: string;
  label: string;
  revenue: number;
  orders: number;
  paidCount: number;
}

export interface AdminAnalyticsSeries {
  days: DailyRevenuePoint[];
  totalRevenue: number;
  totalPaidInvoices: number;
  averageOrderValue: number;
  byPaymentMethod: Array<{ method: string; label: string; count: number; amount: number }>;
  byProductKind: Array<{ kind: string; label: string; count: number; amount: number }>;
}

const vnDayKey = (ts: number) => new Date(ts + 7 * 3600_000).toISOString().slice(0, 10);

function emptyDays(safeDays: number, now: number) {
  const map = new Map<string, DailyRevenuePoint>();
  for (let i = safeDays - 1; i >= 0; i--) {
    const key = vnDayKey(now - i * 86_400_000);
    const [, mm, dd] = key.split('-');
    map.set(key, { day: key, label: `${dd}/${mm}`, revenue: 0, orders: 0, paidCount: 0 });
  }
  return map;
}

/**
 * Revenue definition (bughunt14 M6/L11), one event model everywhere:
 * - Only real orders count. Wallet top-ups are cash-in, not revenue —
 *   counting a top-up and the later wallet-paid order double-counts the
 *   same money, so top-up invoices are excluded from every figure here
 *   and from the customer spending series.
 * - Everything (daily curve, totals, AOV, breakdowns) is scoped to the
 *   same window; nothing all-time hides under a "14 days" title.
 * - A refund is a negative event on the refund day, not a retroactive
 *   rewrite of the paid day.
 * Labels are stable keys; AnalyticsChart localizes them VI/EN.
 */
interface RevenueEventRow {
  amount: number;
  paid_at: number;
  refunded_at: number | null;
  panel_type: string;
  method: string | null;
}

function revenueEvents(startBound: number, accountId?: number): RevenueEventRow[] {
  const accountClause = accountId === undefined ? '' : 'AND i.account_id = ?';
  const params: Array<number | string> = [startBound, startBound, DEMO_PRODUCT_ID, WALLET_TOPUP_PRODUCT_ID];
  if (accountId !== undefined) params.push(accountId);
  return database().query<RevenueEventRow, Array<number | string>>(`
    SELECT i.amount, COALESCE(i.paid_at, i.period_start) AS paid_at, i.refunded_at, o.panel_type,
      (SELECT p.method FROM payments p WHERE p.invoice_id = i.id AND p.status = 'confirmed' ORDER BY p.reviewed_at DESC LIMIT 1) AS method
    FROM invoices i JOIN orders o ON o.id = i.order_id
    WHERE i.status = 'paid'
      AND (COALESCE(i.paid_at, i.period_start) >= ? OR (i.refunded_at IS NOT NULL AND i.refunded_at >= ?))
      AND o.product_id NOT IN (?, ?) AND o.panel_type <> 'wallet' AND o.product_name NOT LIKE 'DEMO %'
      ${accountClause}
  `).all(...params);
}

/** Signed events inside the window: +amount on paid day, -amount on refund day. */
function signedEvents(rows: RevenueEventRow[], startBound: number, now: number) {
  const events: Array<{ row: RevenueEventRow; ts: number; sign: 1 | -1 }> = [];
  for (const row of rows) {
    // Round6: future-dated paid/refund stamps (clock skew, crafted
    // rows) counted in totals/breakdowns while the day curve could
    // never show them — totals and chart disagreed.
    if (row.paid_at >= startBound && row.paid_at <= now) events.push({ row, ts: row.paid_at, sign: 1 });
    if (row.refunded_at !== null && row.refunded_at >= startBound && row.refunded_at <= now) {
      events.push({ row, ts: row.refunded_at, sign: -1 });
    }
  }
  return events;
}

/** Round6: NaN/Infinity day counts crashed vnDayKey (Invalid Date)
 *  or minted unbounded day maps; clamp to the same 7..30 window. */
function safeDayCount(daysCount: number): number {
  return Number.isFinite(daysCount) ? Math.max(7, Math.min(30, Math.trunc(daysCount))) : 14;
}

export function getAdminAnalyticsSeries(daysCount = 14): AdminAnalyticsSeries {
  const safeDays = safeDayCount(daysCount);
  const now = Date.now();
  const map = emptyDays(safeDays, now);
  // Hunt72: start at VN midnight of the oldest chart day. A rolling
  // now-N*24h bound counted events from the day before the chart in
  // totals/breakdowns while the curve never showed them.
  const startBound = Date.parse(`${vnDayKey(now - (safeDays - 1) * 86_400_000)}T00:00:00+07:00`);
  const db = database();

  const events = signedEvents(revenueEvents(startBound), startBound, now);

  const orderRows = db.query<{ created_at: number }, [number, string, string]>(`
    SELECT created_at FROM orders
    WHERE created_at >= ? AND product_id NOT IN (?, ?) AND product_name NOT LIKE 'DEMO %'
  `).all(startBound, DEMO_PRODUCT_ID, WALLET_TOPUP_PRODUCT_ID);
  for (const row of orderRows) {
    const slot = map.get(vnDayKey(row.created_at));
    if (slot) slot.orders += 1;
  }

  const methodMap = new Map<string, { method: string; label: string; count: number; amount: number }>();
  const kindMap = new Map<string, { kind: string; label: string; count: number; amount: number }>();
  let totalRevenue = 0;
  let totalPaidInvoices = 0;

  for (const { row, ts, sign } of events) {
    const slot = map.get(vnDayKey(ts));
    if (slot) {
      slot.revenue += sign * row.amount;
      slot.paidCount += sign;
    }
    totalRevenue += sign * row.amount;
    totalPaidInvoices += sign;

    // No confirmed payment row (free / admin-granted) is 'unknown',
    // never silently labelled as a manual bank transfer (M6).
    // Round6: breakdown keys come from DB strings — cap length and
    // distinct count so crafted rows cannot mint unbounded labels
    // on the admin page.
    const mRaw = (row.method || 'unknown').slice(0, 64);
    const mKey = methodMap.has(mRaw) || methodMap.size < 32 ? mRaw : 'other';
    const mItem = methodMap.get(mKey) ?? { method: mKey, label: mKey, count: 0, amount: 0 };
    mItem.count += sign;
    mItem.amount += sign * row.amount;
    methodMap.set(mKey, mItem);

    const kRaw = (row.panel_type || 'web').slice(0, 64);
    const kKey = kindMap.has(kRaw) || kindMap.size < 32 ? kRaw : 'other';
    const kItem = kindMap.get(kKey) ?? { kind: kKey, label: kKey, count: 0, amount: 0 };
    kItem.count += sign;
    kItem.amount += sign * row.amount;
    kindMap.set(kKey, kItem);
  }

  const byAmountDesc = <T extends { amount: number }>(items: T[]) =>
    items.filter((item) => item.amount !== 0).sort((a, b) => b.amount - a.amount);

  return {
    days: Array.from(map.values()),
    totalRevenue,
    totalPaidInvoices,
    averageOrderValue: totalPaidInvoices > 0 ? Math.round(totalRevenue / totalPaidInvoices) : 0,
    byPaymentMethod: byAmountDesc(Array.from(methodMap.values())),
    byProductKind: byAmountDesc(Array.from(kindMap.values())),
  };
}

export function getCustomerSpendingSeries(accountId: number, daysCount = 14) {
  const safeDays = safeDayCount(daysCount);
  const now = Date.now();
  const map = emptyDays(safeDays, now);
  const startBound = Date.parse(`${vnDayKey(now - (safeDays - 1) * 86_400_000)}T00:00:00+07:00`);
  // Spending = paid order invoices only; wallet top-ups excluded so
  // topping up and then spending does not double-count (L11).
  for (const { row, ts, sign } of signedEvents(revenueEvents(startBound, accountId), startBound, now)) {
    const slot = map.get(vnDayKey(ts));
    if (slot) {
      slot.revenue += sign * row.amount;
      slot.paidCount += sign;
      slot.orders += sign;
    }
  }
  return Array.from(map.values());
}
