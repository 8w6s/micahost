import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-analytics-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;

let database: typeof import('../accounts').database;
let closeDatabase: typeof import('../accounts').closeDatabase;
let getAdminAnalyticsSeries: typeof import('./analytics').getAdminAnalyticsSeries;
let getCustomerSpendingSeries: typeof import('./analytics').getCustomerSpendingSeries;
let customerId: number;

const DAY = 86_400_000;
let seq = 0;

function seedInvoice(opts: {
  amount: number;
  paidAt: number;
  refundedAt?: number;
  productId?: string;
  panelType?: string;
  method?: string;
}) {
  seq += 1;
  const db = database();
  const orderId = `order-${seq}`;
  const invoiceId = `invoice-${seq}`;
  db.query(
    `INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
     VALUES (?, ?, ?, 'Test plan', 'game', ?, 'sg', '1', '1GB', '10GB', 1, ?, ?, 'paid', ?)`,
  ).run(orderId, customerId, opts.productId ?? 'plan-1', opts.panelType ?? 'game', opts.amount, opts.amount, opts.paidAt);
  db.query(
    `INSERT INTO invoices (id, order_id, account_id, number, amount, status, due_at, paid_at, period_start, period_end, refunded_at)
     VALUES (?, ?, ?, ?, ?, 'paid', ?, ?, ?, ?, ?)`,
  ).run(invoiceId, orderId, customerId, `INV-${seq}`, opts.amount, opts.paidAt, opts.paidAt, opts.paidAt, opts.paidAt + 30 * DAY, opts.refundedAt ?? null);
  if (opts.method) {
    db.query(
      `INSERT INTO payments (id, invoice_id, account_id, reference, method, status, created_at, reviewed_at)
       VALUES (?, ?, ?, ?, ?, 'confirmed', ?, ?)`,
    ).run(`pay-${seq}`, invoiceId, customerId, `REF-${seq}`, opts.method, opts.paidAt, opts.paidAt);
  }
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('../accounts'));
  ({ getAdminAnalyticsSeries, getCustomerSpendingSeries } = await import('./analytics'));
  const db = database();
  customerId = Number(
    db.query("INSERT INTO accounts (email, password_hash, role) VALUES ('analytics@example.test', 'test', 'customer')").run().lastInsertRowid,
  );
  // Anchor at yesterday noon VN so day buckets are deterministic.
  for (const [id, panelType] of [['plan-1', 'game'], ['__wallet_topup__', 'wallet']] as const) {
    db.query(
      `INSERT OR IGNORE INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
       VALUES (?, 'hosting', ?, 'Test', '1', '1GB', '10GB', 'test', 100000, '[]', 1, 0, 0)`,
    ).run(id, panelType);
  }
  const now = Date.now();
  const anchor = Math.floor((now + 7 * 3600_000) / DAY) * DAY - 7 * 3600_000 + 12 * 3600_000 - DAY;
  // In-window real order, paid via wallet balance.
  seedInvoice({ amount: 100_000, paidAt: anchor, method: 'balance' });
  // Wallet top-up in window: cash-in, must not count as revenue/spending.
  seedInvoice({ amount: 500_000, paidAt: anchor, productId: '__wallet_topup__', panelType: 'wallet', method: 'sepay' });
  // All-time bait: paid long before the 14-day window.
  seedInvoice({ amount: 9_000_000, paidAt: anchor - 60 * DAY, method: 'sepay' });
  // Refunded in window (paid 2 days before anchor, refunded at anchor),
  // no payment row.
  seedInvoice({ amount: 40_000, paidAt: anchor - 2 * DAY, refundedAt: anchor });
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('admin analytics: window-scoped, top-ups excluded, refund on refund day (M6)', () => {
  const series = getAdminAnalyticsSeries(14);
  expect(series.days.length).toBe(14);
  // 100k order + 40k paid - 40k refund; the 500k top-up and 9M old
  // invoice never appear.
  expect(series.totalRevenue).toBe(100_000);
  expect(series.days.reduce((sum, d) => sum + d.revenue, 0)).toBe(100_000);
  expect(series.totalPaidInvoices).toBe(1);
  expect(series.averageOrderValue).toBe(100_000);
  // Breakdowns are the same window, not all-time.
  expect(series.byPaymentMethod).toEqual([{ method: 'balance', label: 'balance', count: 1, amount: 100_000 }]);
  expect(series.byProductKind).toEqual([{ kind: 'game', label: 'game', count: 1, amount: 100_000 }]);
  // Refund lands on its own day as a negative, paid day keeps the +40k.
  const revenues = series.days.map((d) => d.revenue);
  expect(revenues).toContain(40_000);
  expect(revenues).toContain(60_000); // 100k order - 40k refund, same VN day bucket may merge
});

test('customer spending excludes wallet top-ups (L11)', () => {
  const days = getCustomerSpendingSeries(customerId, 14);
  expect(days.reduce((sum, d) => sum + d.revenue, 0)).toBe(100_000);
});

test('round6: NaN/Infinity day counts clamp instead of crashing', () => {
  expect(getAdminAnalyticsSeries(Number.NaN).days.length).toBe(14);
  expect(getAdminAnalyticsSeries(Number.POSITIVE_INFINITY).days.length).toBe(14);
  expect(getCustomerSpendingSeries(customerId, Number.NaN).length).toBe(14);
});

test('round6: future-dated invoices do not count in totals or curve', () => {
  const before = getAdminAnalyticsSeries(14);
  seedInvoice({ amount: 777_000, paidAt: Date.now() + 3 * DAY, method: 'sepay' });
  const after = getAdminAnalyticsSeries(14);
  expect(after.totalRevenue).toBe(before.totalRevenue);
  expect(after.totalPaidInvoices).toBe(before.totalPaidInvoices);
  expect(after.days.reduce((sum, d) => sum + d.revenue, 0))
    .toBe(before.days.reduce((sum, d) => sum + d.revenue, 0));
});
