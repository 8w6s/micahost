import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Perf 2026-12-27: chunked billing sweep. A backlog larger than one
 * chunk must drain completely across chunks, be idempotent on a
 * second run, and dispatch customer mail through the bounded queue
 * (email_logs rows land after drain, batched).
 */
const dbPath = join(tmpdir(), `micahost-billing-chunked-${crypto.randomUUID()}.sqlite`);
const DAY = 86_400_000;
let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let shop: typeof import('./shop');
let notifications: typeof import('./notifications');
let customerId: number;
let seq = 0;

function seedOrder(status = 'pending_payment') {
  seq += 1;
  const orderId = crypto.randomUUID();
  database().query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'chunked-test-product', 'Minecraft 2GB', 'hosting', 'game', 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', 1, 49000, 49000, ?, ?)`)
    .run(orderId, customerId, status, Date.now() - 40 * DAY);
  return orderId;
}

function seedService(orderId: string, status: string, expiresAt: number) {
  const serviceId = crypto.randomUUID();
  database().query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at)
    VALUES (?, ?, ?, 'Minecraft 2GB', 'hosting', 'game', 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', ?, ?, ?)`)
    .run(serviceId, orderId, customerId, status, Date.now() - 40 * DAY, expiresAt);
  return serviceId;
}

function seedInvoice(orderId: string, dueAt: number, periodStart: number) {
  seq += 1;
  const invoiceId = crypto.randomUUID();
  database().query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end)
    VALUES (?, ?, ?, ?, 49000, 'unpaid', 'service', 1, ?, ?, ?)`)
    .run(invoiceId, orderId, customerId, `TEST-CHUNK-${seq}`, dueAt, periodStart, periodStart + 30 * DAY);
  return invoiceId;
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  shop = await import('./shop');
  notifications = await import('./notifications');
  const db = database();
  customerId = Number(db.query("INSERT INTO accounts (email, password_hash, role, balance) VALUES ('chunked@example.test', 'test', 'customer', 123000)")
    .run().lastInsertRowid);
  db.query("INSERT INTO shop_settings (key, value, updated_at) VALUES ('bank_name', 'Test Bank', 0), ('account_number', '1234567890', 0), ('account_name', 'Test Account', 0)").run();
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('chunked-test-product', 'hosting', 'game', 'Minecraft 2GB', '1 vCPU', '2 GB', '10 GB', '-', 49000, '["Singapore, SG"]', 1, 0, 0)`).run();
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
});

test('chunked sweep drains a multi-chunk backlog and is idempotent', async () => {
  const now = Date.now();
  // 25 stale unpaid invoices on service-less orders (cancel + order cancel)
  for (let i = 0; i < 25; i++) seedInvoice(seedOrder(), now - 10 * DAY, now - 40 * DAY);
  // 15 active services past suspend grace
  for (let i = 0; i < 15; i++) seedService(seedOrder('active'), 'active', now - 2 * DAY);
  // 12 active services expiring within renewal lead, no open invoice
  for (let i = 0; i < 12; i++) seedService(seedOrder('active'), 'active', now + DAY);

  const result = await shop.runBillingSweepChunked({
    now, renewalLeadDays: 7, staleInvoiceCancelDays: 3, suspendGraceHours: 24,
    chunkSize: 10, yieldMs: 1,
  });
  expect(result.issued).toBe(27); // 12 expiring + 15 already-expired actives
  expect(result.cancelled).toBe(25);
  expect(result.suspended).toBe(15);

  const db = database();
  const byStatus = (table: string) => Object.fromEntries(
    db.query<{ status: string; n: number }, []>(`SELECT status, COUNT(*) n FROM ${table} GROUP BY status`).all()
      .map((r) => [r.status, r.n]));
  expect(byStatus('invoices')).toEqual({ cancelled: 25, unpaid: 27 });
  expect(byStatus('services')).toEqual({ active: 12, suspended: 15 });
  // No money moved by the sweep.
  expect(db.query<{ balance: number }, [number]>('SELECT balance FROM accounts WHERE id = ?').get(customerId)?.balance)
    .toBe(123000);

  // Queued mail (27 renewal + 25 cancel + 15 suspend) lands after drain.
  await notifications.customerEmailQueueDrained();
  await shop.corePowerSyncQueueDrained();
  expect(db.query<{ n: number }, []>('SELECT COUNT(*) n FROM email_logs').get()?.n).toBe(67);

  const second = await shop.runBillingSweepChunked({
    now: Date.now(), renewalLeadDays: 7, staleInvoiceCancelDays: 3, suspendGraceHours: 24,
    chunkSize: 10, yieldMs: 1,
  });
  expect(second.issued).toBe(0);
  expect(second.cancelled).toBe(0);
  expect(second.suspended).toBe(0);
  await notifications.customerEmailQueueDrained();
  await shop.corePowerSyncQueueDrained();
  expect(db.query<{ n: number }, []>('SELECT COUNT(*) n FROM email_logs').get()?.n).toBe(67);
  expect(byStatus('invoices')).toEqual({ cancelled: 25, unpaid: 27 });
});
