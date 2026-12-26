import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Perf 2026-12-27: adminCommerceSummary COUNT/SUM aggregates must
 * match the derivations Workspace.astro previously computed from the
 * full commerce lists (non-demo rows, latest-payment status).
 */
const dbPath = join(tmpdir(), `micahost-admin-summary-${crypto.randomUUID()}.sqlite`);
const DAY = 86_400_000;
let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let shop: typeof import('./shop');
let customerId: number;
let seq = 0;

function seedOrder(productId = 'summary-product', productName = 'Minecraft 2GB', status = 'active') {
  const orderId = crypto.randomUUID();
  database().query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, ?, 'hosting', 'game', 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', 1, 49000, 49000, ?, ?)`)
    .run(orderId, customerId, productId, productName, status, Date.now() - 40 * DAY);
  return orderId;
}

function seedService(orderId: string, status: string, expiresAt: number, panelType = 'game', kind = 'hosting') {
  const serviceId = crypto.randomUUID();
  database().query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at)
    VALUES (?, ?, ?, 'Minecraft 2GB', ?, ?, 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', ?, ?, ?)`)
    .run(serviceId, orderId, customerId, kind, panelType, status, Date.now() - 40 * DAY, expiresAt);
  return serviceId;
}

function seedInvoice(orderId: string, status: string, amount: number, dueAt: number, paymentStatus?: string) {
  seq += 1;
  const invoiceId = crypto.randomUUID();
  const db = database();
  db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end)
    VALUES (?, ?, ?, ?, ?, ?, 'service', 1, ?, ?, ?)`)
    .run(invoiceId, orderId, customerId, `TEST-SUM-${seq}`, amount, status, dueAt, dueAt - (30 + seq) * DAY, dueAt);
  if (paymentStatus) {
    db.query(`INSERT INTO payments (id, invoice_id, account_id, method, reference, status, created_at)
      VALUES (?, ?, ?, 'bank_transfer', ?, ?, ?)`)
      .run(crypto.randomUUID(), invoiceId, customerId, `REF-SUM-${seq}`, paymentStatus, Date.now() - DAY);
  }
  return invoiceId;
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  shop = await import('./shop');
  const db = database();
  customerId = Number(db.query("INSERT INTO accounts (email, password_hash, role, balance) VALUES ('summary@example.test', 'test', 'customer', 0)")
    .run().lastInsertRowid);
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at, provision_config)
    VALUES ('summary-product', 'hosting', 'game', 'Minecraft 2GB', '1 vCPU', '2 GB', '10 GB', '-', 49000, '["Singapore, SG"]', 1, 0, 0, '{"dockerImage":"img:1"}'),
           ('summary-draft', 'hosting', 'game', 'Draft', '1 vCPU', '2 GB', '10 GB', '-', 49000, '["Singapore, SG"]', 0, 0, 0, '{"dockerImage":"img:1"}')`).run();
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
});

test('adminCommerceSummary matches list derivations and respects access flags', () => {
  const now = Date.now();
  const o1 = seedOrder();
  seedService(o1, 'active', now + 10 * DAY);
  seedInvoice(o1, 'paid', 49_000, now - DAY, 'confirmed');
  seedInvoice(o1, 'unpaid', 49_000, now - DAY, 'pending'); // pending payment
  const o2 = seedOrder('summary-product', 'Minecraft 2GB', 'pending_payment');
  seedService(o2, 'failed', now - DAY);
  seedInvoice(o2, 'unpaid', 30_000, now - 2 * DAY); // overdue, no payment
  const o3 = seedOrder();
  seedService(o3, 'active', now - DAY, 'web'); // expired active, hosting
  seedInvoice(o3, 'paid', 20_000, now - DAY, 'confirmed');
  const o4 = seedOrder();
  seedService(o4, 'provisioning', now + DAY, 'vps', 'vps');
  // Demo rows must be excluded everywhere.
  const demo = seedOrder('summary-product', 'DEMO · VPS', 'pending_payment');
  seedService(demo, 'failed', now - DAY);
  seedInvoice(demo, 'unpaid', 99_000, now - DAY, 'pending');

  const summary = shop.adminCommerceSummary(now, { catalog: true, billing: true, services: true });
  expect(summary.catalogTotal).toBe(2);
  expect(summary.catalogEnabledOrderable).toBe(1);
  expect(summary.ordersTotal).toBe(4);
  expect(summary.ordersPendingPayment).toBe(1);
  expect(summary.invoicesTotal).toBe(4);
  expect(summary.invoicesPendingPaymentCount).toBe(1);
  expect(summary.invoicesPendingPaymentAmount).toBe(49_000);
  expect(summary.invoicesPaidCount).toBe(2);
  expect(summary.invoicesPaidRevenue).toBe(69_000);
  expect(summary.invoicesOverdueCount).toBe(1);
  expect(summary.servicesTotal).toBe(4);
  expect(summary.servicesActive).toBe(1);
  expect(summary.servicesFailed).toBe(1);
  expect(summary.servicesProvisioning).toBe(1);
  expect(summary.servicesExpiredActive).toBe(1);
  expect(summary.servicesGame).toBe(2);
  expect(summary.servicesHosting).toBe(1);
  expect(summary.servicesVps).toBe(1);
  expect(summary.servicesActionBadge).toBe(2);

  const gated = shop.adminCommerceSummary(now, { catalog: false, billing: false, services: true });
  expect(gated.ordersTotal).toBe(0);
  expect(gated.invoicesTotal).toBe(0);
  expect(gated.catalogTotal).toBe(0);
  expect(gated.servicesTotal).toBe(4);
});
