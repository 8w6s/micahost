import { afterAll, beforeAll, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-shop-billing-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
const DAY = 86_400_000;

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let shop: typeof import('./shop');
let customerId: number;
let adminId: number;
let seq = 0;

function seedService(opts: {
  status?: string;
  expiresAt: number;
  docker?: { containerId: string; nodeId: string };
  balance?: number;
}) {
  const db = database();
  const now = Date.now();
  seq += 1;
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'billing-test-product', 'Minecraft 2GB', 'hosting', 'game', 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', 1, 49000, 49000, 'active', ?)`)
    .run(orderId, customerId, now - 40 * DAY);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, docker_container_id, infra_node_id)
    VALUES (?, ?, ?, 'Minecraft 2GB', 'hosting', 'game', 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', ?, ?, ?, ?, ?)`)
    .run(serviceId, orderId, customerId, opts.status ?? 'active', now - 40 * DAY, opts.expiresAt,
      opts.docker?.containerId ?? null, opts.docker?.nodeId ?? null);
  if (opts.balance !== undefined) {
    db.query('UPDATE accounts SET balance = ? WHERE id = ?').run(opts.balance, customerId);
  }
  return { orderId, serviceId };
}

function seedInvoice(orderId: string, opts: { amount?: number; status?: string; periodStart: number; periodEnd: number; paidAt?: number }) {
  const db = database();
  seq += 1;
  const invoiceId = crypto.randomUUID();
  db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, paid_at, period_start, period_end)
    VALUES (?, ?, ?, ?, ?, ?, 'service', 1, ?, ?, ?, ?)`)
    .run(invoiceId, orderId, customerId, `TEST-BILL-${seq}`, opts.amount ?? 49_000, opts.status ?? 'unpaid',
      opts.periodStart + DAY, opts.paidAt ?? null, opts.periodStart, opts.periodEnd);
  return invoiceId;
}

function balance() {
  return database().query<{ balance: number }, [number]>('SELECT COALESCE(balance,0) AS balance FROM accounts WHERE id = ?')
    .get(customerId)?.balance ?? 0;
}

function settle(invoiceId: string, externalId: string, amountVnd: number) {
  return shop.settleInvoiceAutomatically({
    invoiceId, provider: 'sepay', externalId, reference: `SEPAY-${externalId}`,
    amountVnd, currency: 'VND', amountDisplay: `${amountVnd} VND`,
  });
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  shop = await import('./shop');
  const db = database();
  const insert = db.query("INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, 'test', ?, 0)");
  customerId = Number(insert.run('billing-customer@example.test', 'customer').lastInsertRowid);
  adminId = Number(insert.run('billing-admin@example.test', 'admin').lastInsertRowid);
  db.query("INSERT INTO shop_settings (key, value, updated_at) VALUES ('bank_name', 'Test Bank', 0), ('account_number', '1234567890', 0), ('account_name', 'Test Account', 0)").run();
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('billing-test-product', 'hosting', 'game', 'Minecraft 2GB', '1 vCPU', '2 GB', '10 GB', '-', 49000, '["Singapore, SG"]', 1, 0, 0)`).run();
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('suspended expired service can create renewal invoice and paying restores it', () => {
  const now = Date.now();
  const { orderId, serviceId } = seedService({ status: 'suspended', expiresAt: now - 2 * DAY, balance: 0 });
  const invoice = shop.createExpiredRenewalInvoice(serviceId, customerId);
  expect(invoice.created).toBe(true);
  expect(invoice.amount).toBe(49_000);

  const outcome = settle(invoice.id, 'tx-restore-1', 49_000);
  expect(outcome.settled).toBe(true);
  const svc = database().query<{ status: string; expires_at: number }, [string]>(
    'SELECT status, expires_at FROM services WHERE id = ?').get(serviceId);
  expect(svc?.status).toBe('active');
  expect(svc!.expires_at).toBeGreaterThan(now + 25 * DAY);
  expect(database().query<{ status: string }, [string]>('SELECT status FROM orders WHERE id = ?').get(orderId)?.status).toBe('active');
});

test('admin-suspended in-term service stays suspended after renewal payment', () => {
  const now = Date.now();
  const { orderId, serviceId } = seedService({ status: 'suspended', expiresAt: now + 10 * DAY });
  const invoiceId = seedInvoice(orderId, { periodStart: now + 10 * DAY, periodEnd: now + 40 * DAY });
  const outcome = settle(invoiceId, 'tx-admin-susp-1', 49_000);
  expect(outcome.settled).toBe(true);
  const svc = database().query<{ status: string; expires_at: number }, [string]>(
    'SELECT status, expires_at FROM services WHERE id = ?').get(serviceId);
  expect(svc?.status).toBe('suspended');
  expect(svc!.expires_at).toBeGreaterThan(now + 35 * DAY);
});

test('underpayment accumulates and top-up transfer settles', () => {
  const now = Date.now();
  const { orderId } = seedService({ expiresAt: now + 10 * DAY, balance: 0 });
  const invoiceId = seedInvoice(orderId, { periodStart: now + 10 * DAY, periodEnd: now + 40 * DAY });

  const first = settle(invoiceId, 'tx-under-1', 40_000);
  expect(first).toMatchObject({ settled: false, reason: 'underpaid', receivedAmount: 40_000, remainingAmount: 9_000 });
  expect(database().query<{ status: string }, [string]>('SELECT status FROM invoices WHERE id = ?').get(invoiceId)?.status).toBe('unpaid');

  const second = settle(invoiceId, 'tx-under-2', 9_000);
  expect(second.settled).toBe(true);
  expect(database().query<{ status: string }, [string]>('SELECT status FROM invoices WHERE id = ?').get(invoiceId)?.status).toBe('paid');

  const duplicate = settle(invoiceId, 'tx-under-2', 9_000);
  expect(duplicate).toMatchObject({ settled: false, reason: 'duplicate' });
});

test('overpayment excess is credited to wallet', () => {
  const now = Date.now();
  const { orderId } = seedService({ expiresAt: now + 10 * DAY, balance: 1_000 });
  const invoiceId = seedInvoice(orderId, { periodStart: now + 10 * DAY, periodEnd: now + 40 * DAY });
  const outcome = settle(invoiceId, 'tx-over-1', 60_000);
  expect(outcome.settled).toBe(true);
  expect(outcome.overpaidAmount).toBe(11_000);
  expect(balance()).toBe(12_000);
});

test('money for cancelled invoice is credited to wallet, not lost', () => {
  const now = Date.now();
  const { orderId } = seedService({ expiresAt: now + 10 * DAY, balance: 0 });
  const invoiceId = seedInvoice(orderId, { status: 'cancelled', periodStart: now + 10 * DAY, periodEnd: now + 40 * DAY });
  const outcome = settle(invoiceId, 'tx-cancelled-1', 49_000);
  expect(outcome).toMatchObject({ settled: false, reason: 'credited_to_wallet', creditedAmount: 49_000 });
  expect(balance()).toBe(49_000);
});

test('stranded partial payment is swept to wallet when invoice cancelled', () => {
  const now = Date.now();
  const { orderId } = seedService({ expiresAt: now + 10 * DAY, balance: 0 });
  const invoiceId = seedInvoice(orderId, { periodStart: now + 10 * DAY, periodEnd: now + 40 * DAY });
  expect(settle(invoiceId, 'tx-strand-1', 20_000).reason).toBe('underpaid');
  database().query("UPDATE invoices SET status = 'cancelled' WHERE id = ?").run(invoiceId);
  expect(shop.sweepStrandedPartialPayments()).toBe(1);
  expect(balance()).toBe(20_000);
  expect(shop.sweepStrandedPartialPayments()).toBe(0);
});

test('suspendExpiredServices stops the Docker container', async () => {
  const hits: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      hits.push(`${req.method} ${url.pathname}`);
      if (url.pathname.endsWith('/json')) {
        return Response.json({ Id: 'c1', Name: '/mc', State: { Status: 'running' }, Config: { Image: 'itzg/minecraft-server' }, NetworkSettings: { IPAddress: '172.17.0.2', Ports: {} } });
      }
      if (url.pathname.endsWith('/stats')) {
        return Response.json({ memory_stats: { usage: 0, limit: 0 }, cpu_stats: {}, precpu_stats: {}, networks: {} });
      }
      return new Response(null, { status: 204 });
    },
  });
  try {
    const db = database();
    const nodeId = crypto.randomUUID();
    db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, default_node, location, cpu_cores, ram_gb, disk_gb, enabled, created_at, updated_at)
      VALUES (?, 'SG-Test', 'docker', ?, '', '', 'Singapore, SG', 4, 24, 200, 1, 0, 0)`)
      .run(nodeId, `http://127.0.0.1:${server.port}`);
    const now = Date.now();
    const { serviceId } = seedService({ expiresAt: now - 3 * DAY, docker: { containerId: 'c1', nodeId } });

    expect(shop.suspendExpiredServices(now, 24)).toBe(1);
    expect(database().query<{ status: string }, [string]>('SELECT status FROM services WHERE id = ?').get(serviceId)?.status).toBe('suspended');

    for (let i = 0; i < 50 && !hits.some((h) => h.includes('/stop')); i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(hits.some((h) => h === 'POST /containers/c1/stop')).toBe(true);
  } finally {
    server.stop(true);
  }
});

test('refund claws back the invoice period and suspends when expired', () => {
  const now = Date.now();
  const { orderId, serviceId } = seedService({ expiresAt: now + 20 * DAY, balance: 0 });
  const invoiceId = seedInvoice(orderId, {
    status: 'paid', paidAt: now - 10 * DAY, periodStart: now - 10 * DAY, periodEnd: now + 20 * DAY,
  });
  const refund = shop.adminRefundInvoiceToWallet(invoiceId, adminId, 'khách yêu cầu hoàn', false);
  expect(refund.balanceAfter).toBe(49_000);
  expect(refund.revokedDays).toBe(30);
  expect(refund.serviceSuspended).toBe(true);
  const svc = database().query<{ status: string; expires_at: number }, [string]>(
    'SELECT status, expires_at FROM services WHERE id = ?').get(serviceId);
  expect(svc?.status).toBe('suspended');
  expect(svc!.expires_at).toBeLessThanOrEqual(now);
});

test('upgrade on Docker core flags manual resource application', async () => {
  const now = Date.now();
  const nodeId = crypto.randomUUID();
  database().query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, default_node, location, cpu_cores, ram_gb, disk_gb, enabled, created_at, updated_at)
    VALUES (?, 'SG-Test-2', 'docker', 'http://127.0.0.1:9', '', '', 'Singapore, SG', 4, 24, 200, 1, 0, 0)`).run(nodeId);
  const { serviceId } = seedService({ expiresAt: now + 20 * DAY, docker: { containerId: 'c2', nodeId } });
  const result = await shop.applyServiceCoreResources(serviceId);
  expect(result.pendingManual).toContain('docker');
  const event = database().query<{ note: string }, [string]>(
    'SELECT note FROM service_events WHERE service_id = ? ORDER BY id DESC LIMIT 1').get(serviceId);
  expect(event?.note).toContain('thủ công');
});
