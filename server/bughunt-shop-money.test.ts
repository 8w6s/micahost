import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-shop-money-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
const DAY = 86_400_000;

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let shop: typeof import('./shop');
let sleep: typeof import('./shop/sleep');
let customerId: number;
let adminId: number;
let seq = 0;

function seedService(expiresAt: number, productId = 'money-test-product') {
  seq += 1;
  const db = database();
  const now = Date.now();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, billing_anchor_at, created_at)
    VALUES (?, ?, ?, 'Minecraft 2GB', 'hosting', 'game', 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', 1, 49000, 49000, 'active', ?, ?)`)
    .run(orderId, customerId, productId, expiresAt, now - 40 * DAY);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, docker_container_id, infra_node_id)
    VALUES (?, ?, ?, 'Minecraft 2GB', 'hosting', 'game', 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', 'active', ?, ?, ?, 'node-money')`)
    .run(serviceId, orderId, customerId, now - 40 * DAY, expiresAt, `ctr-money-${seq}`);
  return { orderId, serviceId };
}

function seedInvoice(orderId: string, opts: {
  amount?: number; status?: string; periodStart: number; periodEnd: number;
  termMonths?: number; type?: string; refundedAt?: number; paidAt?: number;
  upgradeTarget?: string;
}) {
  const db = database();
  seq += 1;
  const invoiceId = crypto.randomUUID();
  db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, paid_at, refunded_at, period_start, period_end, upgrade_target_product_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(invoiceId, orderId, customerId, `MONEY-${seq}`, opts.amount ?? 49_000,
      opts.status ?? 'unpaid', opts.type ?? 'service', opts.termMonths ?? 1,
      opts.periodStart + DAY, opts.paidAt ?? null, opts.refundedAt ?? null,
      opts.periodStart, opts.periodEnd, opts.upgradeTarget ?? null);
  return invoiceId;
}

function balance() {
  return database().query<{ balance: number }, [number]>(
    'SELECT COALESCE(balance,0) AS balance FROM accounts WHERE id = ?').get(customerId)?.balance ?? 0;
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  shop = await import('./shop');
  sleep = await import('./shop/sleep');
  const db = database();
  const insert = db.query("INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, 'test', ?, 0)");
  customerId = Number(insert.run('money-customer@example.test', 'customer').lastInsertRowid);
  adminId = Number(insert.run('money-admin@example.test', 'admin').lastInsertRowid);
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('money-test-product', 'hosting', 'game', 'Minecraft 2GB', '1 vCPU', '2 GB', '10 GB', '-', 49000, '["Singapore, SG"]', 1, 0, 0),
    ('plan-b', 'hosting', 'game', 'Plan B', '1 vCPU', '2 GB', '10 GB', '-', 49000, '["Singapore, SG"]', 1, 0, 0),
    ('plan-c', 'hosting', 'game', 'Plan C', '1 vCPU', '2 GB', '10 GB', '-', 49000, '["Singapore, SG"]', 1, 0, 0)`).run();
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('reopened cancelled 12-month manual renewal bills and grants only the 1-month term', () => {
  const now = Date.now();
  const expiresAt = now + 3 * DAY;
  const { orderId, serviceId } = seedService(expiresAt);
  const invoiceId = seedInvoice(orderId, {
    amount: 529_200, status: 'cancelled', termMonths: 12,
    periodStart: expiresAt, periodEnd: expiresAt + 365 * DAY,
  });
  expect(shop.issueRenewalInvoices(now, 7)).toBeGreaterThanOrEqual(1);
  const reopened = database().query<{ status: string; amount: number; term_months: number }, [string]>(
    'SELECT status, amount, term_months FROM invoices WHERE id = ?').get(invoiceId);
  expect(reopened?.status).toBe('unpaid');
  expect(reopened?.amount).toBe(49_000);
  expect(reopened?.term_months).toBe(1);
  const outcome = shop.settleInvoiceAutomatically({
    invoiceId, provider: 'sepay', externalId: 'money-reopen-1', reference: 'SEPAY-money-reopen-1',
    amountVnd: 49_000, currency: 'VND', amountDisplay: '49000 VND',
  });
  expect(outcome.settled).toBe(true);
  const svc = database().query<{ expires_at: number }, [string]>(
    'SELECT expires_at FROM services WHERE id = ?').get(serviceId);
  expect(svc!.expires_at).toBeLessThan(expiresAt + 40 * DAY);
  expect(svc!.expires_at).toBeGreaterThan(expiresAt + 25 * DAY);
});

test('refunded paid renewal invoice reopens instead of blocking the period forever', () => {
  const now = Date.now();
  const expiresAt = now + 3 * DAY;
  const { orderId } = seedService(expiresAt);
  const invoiceId = seedInvoice(orderId, {
    status: 'paid', paidAt: now - DAY, refundedAt: now - 3_600_000,
    periodStart: expiresAt, periodEnd: expiresAt + 30 * DAY,
  });
  shop.issueRenewalInvoices(now, 7);
  const row = database().query<{ status: string; refunded_at: number | null; term_months: number }, [string]>(
    'SELECT status, refunded_at, term_months FROM invoices WHERE id = ?').get(invoiceId);
  expect(row?.status).toBe('unpaid');
  expect(row?.refunded_at).toBeNull();
  expect(row?.term_months).toBe(1);
});

test('paid_free comp invoice cannot be refunded into real money', () => {
  const now = Date.now();
  const { orderId } = seedService(now + 30 * DAY);
  const invoiceId = seedInvoice(orderId, {
    status: 'paid', paidAt: now, periodStart: now, periodEnd: now + 30 * DAY,
  });
  database().query(`INSERT INTO payments (id, invoice_id, account_id, reference, method, status, created_at, reviewed_at, reviewed_by)
    VALUES (?, ?, ?, 'ADMIN-DIRECT-MONEY', 'admin_direct', 'confirmed', ?, ?, ?)`)
    .run(crypto.randomUUID(), invoiceId, customerId, now, now, adminId);
  const before = balance();
  expect(() => shop.adminRefundInvoiceToWallet(invoiceId, adminId, 'hoàn thử comp'))
    .toThrow(/cấp miễn phí/);
  expect(balance()).toBe(before);
});

test('refunding an older upgrade after a newer one is blocked', () => {
  const now = Date.now();
  const { orderId } = seedService(now + 30 * DAY);
  database().query("UPDATE orders SET product_id = 'plan-c' WHERE id = ?").run(orderId);
  const invoiceId = seedInvoice(orderId, {
    status: 'paid', paidAt: now - DAY, type: 'upgrade', upgradeTarget: 'plan-b',
    periodStart: now - DAY, periodEnd: now + 29 * DAY,
  });
  expect(() => shop.adminRefundInvoiceToWallet(invoiceId, adminId, 'hoàn nâng cấp cũ'))
    .toThrow(/nâng cấp tiếp/);
});

test('applyInvoicePaidTransition refuses a second direct call', () => {
  const now = Date.now();
  const expiresAt = now + 10 * DAY;
  const { orderId, serviceId } = seedService(expiresAt);
  const invoiceId = seedInvoice(orderId, {
    periodStart: expiresAt, periodEnd: expiresAt + 30 * DAY,
  });
  const db = database();
  db.transaction(() => {
    shop.applyInvoicePaidTransition(db, { invoiceId, orderId, actorId: null, now });
  }).immediate();
  const afterFirst = database().query<{ expires_at: number }, [string]>(
    'SELECT expires_at FROM services WHERE id = ?').get(serviceId)?.expires_at;
  expect(() => db.transaction(() => {
    shop.applyInvoicePaidTransition(db, { invoiceId, orderId, actorId: null, now });
  }).immediate()).toThrow(/already settled/);
  const afterSecond = database().query<{ expires_at: number }, [string]>(
    'SELECT expires_at FROM services WHERE id = ?').get(serviceId)?.expires_at;
  expect(afterSecond).toBe(afterFirst);
});

test('admin cannot manually approve a NOWPayments crypto attempt', () => {
  const now = Date.now();
  const { orderId } = seedService(now + 30 * DAY);
  const invoiceId = seedInvoice(orderId, {
    periodStart: now, periodEnd: now + 30 * DAY,
  });
  database().query(`INSERT INTO payments (id, invoice_id, account_id, reference, method, metadata, status, created_at)
    VALUES (?, ?, ?, 'NOWPAY-RESERVE-test', 'crypto', NULL, 'pending', ?)`)
    .run(crypto.randomUUID(), invoiceId, customerId, now);
  expect(() => shop.reviewPayment(invoiceId, adminId, true)).toThrow(/NOWPayments/);
  const invoice = database().query<{ status: string }, [string]>(
    'SELECT status FROM invoices WHERE id = ?').get(invoiceId);
  expect(invoice?.status).toBe('unpaid');
});

test('conversion credit ignores refunded and comped invoices', () => {
  const now = Date.now();
  const expiresAt = now + 30 * DAY;
  const { orderId, serviceId } = seedService(expiresAt);
  seedInvoice(orderId, {
    status: 'paid', paidAt: now - DAY, refundedAt: now,
    periodStart: now, periodEnd: expiresAt,
  });
  const compId = seedInvoice(orderId, {
    status: 'paid', paidAt: now - DAY, periodStart: now + 1, periodEnd: expiresAt,
  });
  database().query(`INSERT INTO payments (id, invoice_id, account_id, reference, method, status, created_at, reviewed_at, reviewed_by)
    VALUES (?, ?, ?, 'ADMIN-DIRECT-CONV', 'admin_direct', 'confirmed', ?, ?, ?)`)
    .run(crypto.randomUUID(), compId, customerId, now, now, adminId);
  const credit = sleep.paidConversionCreditVnd(database(), {
    service_id: serviceId, order_id: orderId, monthly_price: 49_000, expires_at: expiresAt,
  }, now);
  expect(credit).toBe(0);
});
