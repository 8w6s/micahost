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

export function getAdminAnalyticsSeries(daysCount = 14): AdminAnalyticsSeries {
  const safeDays = Math.max(7, Math.min(30, Math.trunc(daysCount)));
  const now = Date.now();
  const map = new Map<string, DailyRevenuePoint>();
  for (let i = safeDays - 1; i >= 0; i--) {
    const ts = now - i * 86_400_000;
    const key = vnDayKey(ts);
    const [, mm, dd] = key.split('-');
    map.set(key, { day: key, label: `${dd}/${mm}`, revenue: 0, orders: 0, paidCount: 0 });
  }

  const startBound = now - safeDays * 86_400_000;
  const db = database();

  const paidRows = db.query<{ amount: number; paid_at: number; panel_type: string }, [number, string]>(`
    SELECT i.amount, COALESCE(i.paid_at, i.period_start) AS paid_at, o.panel_type
    FROM invoices i JOIN orders o ON o.id = i.order_id
    WHERE i.status = 'paid' AND i.refunded_at IS NULL AND COALESCE(i.paid_at, i.period_start) >= ?
      AND o.product_id <> ? AND o.product_name NOT LIKE 'DEMO %'
  `).all(startBound, DEMO_PRODUCT_ID);

  const orderRows = db.query<{ created_at: number }, [number, string, string]>(`
    SELECT created_at FROM orders
    WHERE created_at >= ? AND product_id NOT IN (?, ?) AND product_name NOT LIKE 'DEMO %'
  `).all(startBound, DEMO_PRODUCT_ID, WALLET_TOPUP_PRODUCT_ID);

  for (const row of paidRows) {
    const slot = map.get(vnDayKey(row.paid_at));
    if (slot) {
      slot.revenue += row.amount;
      slot.paidCount += 1;
    }
  }
  for (const row of orderRows) {
    const slot = map.get(vnDayKey(row.created_at));
    if (slot) slot.orders += 1;
  }

  const allPaid = db.query<{ amount: number; panel_type: string; method: string | null }, [string]>(`
    SELECT i.amount, o.panel_type,
      (SELECT p.method FROM payments p WHERE p.invoice_id = i.id AND p.status = 'confirmed' ORDER BY p.reviewed_at DESC LIMIT 1) AS method
    FROM invoices i JOIN orders o ON o.id = i.order_id
    WHERE i.status = 'paid' AND i.refunded_at IS NULL AND o.product_id <> ? AND o.product_name NOT LIKE 'DEMO %'
  `).all(DEMO_PRODUCT_ID);

  const methodLabels: Record<string, string> = {
    sepay: 'SePay QR tự động',
    crypto: 'Crypto (USDT / BTC)',
    paypal: 'PayPal Quốc tế',
    balance: 'Số dư ví Micahost',
    bank_transfer: 'Chuyển khoản thủ công',
  };
  const kindLabels: Record<string, string> = {
    vps: 'Cloud VPS',
    game: 'Game Server',
    web: 'Server / Container',
    wallet: 'Nạp tiền Ví',
  };

  const methodMap = new Map<string, { method: string; label: string; count: number; amount: number }>();
  const kindMap = new Map<string, { kind: string; label: string; count: number; amount: number }>();
  let totalRevenue = 0;

  for (const row of allPaid) {
    totalRevenue += row.amount;
    const mKey = row.method || 'bank_transfer';
    const mItem = methodMap.get(mKey) ?? { method: mKey, label: methodLabels[mKey] ?? mKey, count: 0, amount: 0 };
    mItem.count += 1;
    mItem.amount += row.amount;
    methodMap.set(mKey, mItem);

    const kKey = row.panel_type || 'web';
    const kItem = kindMap.get(kKey) ?? { kind: kKey, label: kindLabels[kKey] ?? kKey, count: 0, amount: 0 };
    kItem.count += 1;
    kItem.amount += row.amount;
    kindMap.set(kKey, kItem);
  }

  const totalPaidInvoices = allPaid.length;
  return {
    days: Array.from(map.values()),
    totalRevenue,
    totalPaidInvoices,
    averageOrderValue: totalPaidInvoices > 0 ? Math.round(totalRevenue / totalPaidInvoices) : 0,
    byPaymentMethod: Array.from(methodMap.values()).sort((a, b) => b.amount - a.amount),
    byProductKind: Array.from(kindMap.values()).sort((a, b) => b.amount - a.amount),
  };
}

export function getCustomerSpendingSeries(accountId: number, daysCount = 14) {
  const safeDays = Math.max(7, Math.min(30, Math.trunc(daysCount)));
  const now = Date.now();
  const map = new Map<string, DailyRevenuePoint>();
  for (let i = safeDays - 1; i >= 0; i--) {
    const ts = now - i * 86_400_000;
    const key = vnDayKey(ts);
    const [, mm, dd] = key.split('-');
    map.set(key, { day: key, label: `${dd}/${mm}`, revenue: 0, orders: 0, paidCount: 0 });
  }
  const rows = database().query<{ amount: number; paid_at: number }, [number, number]>(`
    SELECT amount, COALESCE(paid_at, period_start) AS paid_at
    FROM invoices WHERE account_id = ? AND status = 'paid' AND refunded_at IS NULL AND COALESCE(paid_at, period_start) >= ?
  `).all(accountId, now - safeDays * 86_400_000);
  for (const row of rows) {
    const slot = map.get(vnDayKey(row.paid_at));
    if (slot) {
      slot.revenue += row.amount;
      slot.paidCount += 1;
      slot.orders += 1;
    }
  }
  return Array.from(map.values());
}
