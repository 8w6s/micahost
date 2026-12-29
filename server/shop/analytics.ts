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

const DAY_MS = 86_400_000;
const VN_OFFSET_MS = 7 * 3600_000;
const vnDayKey = (ts: number) => new Date(ts + VN_OFFSET_MS).toISOString().slice(0, 10);
/* Round9: per-row Date+toISOString day keys over every invoice/order
   in the window were the hot cost of the admin dashboard. A VN day
   is a fixed +07 offset (no DST), so the day bucket is plain integer
   arithmetic — in JS and in SQL alike. */
const vnDayIndex = (ts: number) => Math.floor((ts + VN_OFFSET_MS) / DAY_MS);

function emptyDays(safeDays: number, now: number) {
  const days: DailyRevenuePoint[] = [];
  const byIndex = new Map<number, DailyRevenuePoint>();
  const todayIndex = vnDayIndex(now);
  for (let i = safeDays - 1; i >= 0; i--) {
    const key = vnDayKey(now - i * DAY_MS);
    const [, mm, dd] = key.split('-');
    const slot = { day: key, label: `${dd}/${mm}`, revenue: 0, orders: 0, paidCount: 0 };
    days.push(slot);
    byIndex.set(todayIndex - i, slot);
  }
  // Hunt72: start at VN midnight of the oldest chart day. A rolling
  // now-N*24h bound counted events from the day before the chart in
  // totals/breakdowns while the curve never showed them.
  const startBound = (todayIndex - (safeDays - 1)) * DAY_MS - VN_OFFSET_MS;
  return { days, byIndex, startBound };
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
 *
 * Round9: aggregation moved into SQL (GROUP BY VN day × kind ×
 * method over the signed paid/refund event union) instead of
 * materializing every invoice in the window into JS. The signed
 * event model is unchanged: +amount on paid day, -amount on refund
 * day, both clamped to [startBound, now] (round6: future-dated
 * stamps counted in totals while the curve could never show them).
 */
interface RevenueGroupRow {
  day_index: number;
  panel_type: string;
  method: string | null;
  amount: number;
  cnt: number;
}

function revenueGroups(startBound: number, now: number, accountId?: number): RevenueGroupRow[] {
  const accountClause = accountId === undefined ? '' : 'AND i.account_id = ?';
  const branchParams: Array<number | string> = [
    startBound, now, DEMO_PRODUCT_ID, WALLET_TOPUP_PRODUCT_ID,
  ];
  if (accountId !== undefined) branchParams.push(accountId);
  const branch = (tsExpr: string, sign: 1 | -1) => `
    SELECT CAST((${tsExpr} + ${VN_OFFSET_MS}) / ${DAY_MS} AS INTEGER) AS day_index,
      o.panel_type,
      (SELECT p.method FROM payments p WHERE p.invoice_id = i.id AND p.status = 'confirmed' ORDER BY p.reviewed_at DESC LIMIT 1) AS method,
      ${sign} * i.amount AS signed_amount, ${sign} AS signed_count
    FROM invoices i JOIN orders o ON o.id = i.order_id
    WHERE i.status = 'paid'
      AND ${tsExpr} >= ? AND ${tsExpr} <= ?
      AND o.product_id NOT IN (?, ?) AND o.panel_type <> 'wallet' AND o.product_name NOT LIKE 'DEMO %'
      ${accountClause}`;
  return database().query<RevenueGroupRow, Array<number | string>>(`
    SELECT day_index, panel_type, method,
      SUM(signed_amount) AS amount, SUM(signed_count) AS cnt
    FROM (
      ${branch('COALESCE(i.paid_at, i.period_start)', 1)}
      UNION ALL
      ${branch('i.refunded_at', -1)}
    )
    GROUP BY day_index, panel_type, method
    ORDER BY method, panel_type, day_index
  `).all(...branchParams, ...branchParams);
}

/** Round6: NaN/Infinity day counts crashed vnDayKey (Invalid Date)
 *  or minted unbounded day maps; clamp to the same 7..30 window. */
function safeDayCount(daysCount: number): number {
  return Number.isFinite(daysCount) ? Math.max(7, Math.min(30, Math.trunc(daysCount))) : 14;
}

export function getAdminAnalyticsSeries(daysCount = 14): AdminAnalyticsSeries {
  const safeDays = safeDayCount(daysCount);
  const now = Date.now();
  const { days, byIndex, startBound } = emptyDays(safeDays, now);
  const db = database();

  const groups = revenueGroups(startBound, now);

  /* Round9: orders counted per VN day in SQL; the upper bound is the
     chart end (future-dated orders never had a slot to land in). */
  const orderRows = db.query<{ day_index: number; cnt: number }, [number, number, string, string]>(`
    SELECT CAST((created_at + ${VN_OFFSET_MS}) / ${DAY_MS} AS INTEGER) AS day_index,
      COUNT(*) AS cnt
    FROM orders
    WHERE created_at >= ? AND created_at < ?
      AND product_id NOT IN (?, ?) AND product_name NOT LIKE 'DEMO %'
    GROUP BY day_index
  `).all(startBound, startBound + safeDays * DAY_MS, DEMO_PRODUCT_ID, WALLET_TOPUP_PRODUCT_ID);
  for (const row of orderRows) {
    const slot = byIndex.get(row.day_index);
    if (slot) slot.orders += row.cnt;
  }

  const methodMap = new Map<string, { method: string; label: string; count: number; amount: number }>();
  const kindMap = new Map<string, { kind: string; label: string; count: number; amount: number }>();
  let totalRevenue = 0;
  let totalPaidInvoices = 0;

  for (const row of groups) {
    const slot = byIndex.get(row.day_index);
    if (slot) {
      slot.revenue += row.amount;
      slot.paidCount += row.cnt;
    }
    totalRevenue += row.amount;
    totalPaidInvoices += row.cnt;

    // No confirmed payment row (free / admin-granted) is 'unknown',
    // never silently labelled as a manual bank transfer (M6).
    // Round6: breakdown keys come from DB strings — cap length and
    // distinct count so crafted rows cannot mint unbounded labels
    // on the admin page.
    const mRaw = (row.method || 'unknown').slice(0, 64);
    const mKey = methodMap.has(mRaw) || methodMap.size < 32 ? mRaw : 'other';
    const mItem = methodMap.get(mKey) ?? { method: mKey, label: mKey, count: 0, amount: 0 };
    mItem.count += row.cnt;
    mItem.amount += row.amount;
    methodMap.set(mKey, mItem);

    const kRaw = (row.panel_type || 'web').slice(0, 64);
    const kKey = kindMap.has(kRaw) || kindMap.size < 32 ? kRaw : 'other';
    const kItem = kindMap.get(kKey) ?? { kind: kKey, label: kKey, count: 0, amount: 0 };
    kItem.count += row.cnt;
    kItem.amount += row.amount;
    kindMap.set(kKey, kItem);
  }

  const byAmountDesc = <T extends { amount: number }>(items: T[]) =>
    items.filter((item) => item.amount !== 0).sort((a, b) => b.amount - a.amount);

  return {
    days,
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
  const { days, byIndex, startBound } = emptyDays(safeDays, now);
  // Spending = paid order invoices only; wallet top-ups excluded so
  // topping up and then spending does not double-count (L11).
  for (const row of revenueGroups(startBound, now, accountId)) {
    const slot = byIndex.get(row.day_index);
    if (slot) {
      slot.revenue += row.amount;
      slot.paidCount += row.cnt;
      slot.orders += row.cnt;
    }
  }
  return days;
}
