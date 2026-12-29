import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync, rmSync } from 'node:fs';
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
  statusNote?: string;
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
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, status_note, created_at, expires_at, docker_container_id, infra_node_id)
    VALUES (?, ?, ?, 'Minecraft 2GB', 'hosting', 'game', 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', ?, ?, ?, ?, ?, ?)`)
    .run(serviceId, orderId, customerId, opts.status ?? 'active', opts.statusNote ?? null, now - 40 * DAY, opts.expiresAt,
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
  // Bughunt40: an expiry suspension carries the sweep's canonical
  // note; only that suspension is restored by renewal payment.
  const { orderId, serviceId } = seedService({
    status: 'suspended', statusNote: 'Tự động tạm ngưng do quá hạn gia hạn',
    expiresAt: now - 2 * DAY, balance: 0,
  });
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

test('manual approval after a partial payment requires an explicit disposition', () => {
  const now = Date.now();
  const { orderId } = seedService({ expiresAt: now + 10 * DAY, balance: 0 });
  const invoiceId = seedInvoice(orderId, { periodStart: now + 10 * DAY, periodEnd: now + 40 * DAY });
  expect(settle(invoiceId, 'tx-partial-manual-1', 20_000).reason).toBe('underpaid');

  // Admin invoice list exposes the partial total.
  const listed = shop.listAdminInvoices().find((item) => item.id === invoiceId);
  expect(listed?.partial_paid_amount).toBe(20_000);

  // Customer submits a reference for the 29,000 remainder.
  shop.submitPaymentReference(invoiceId, customerId, 'MANUAL-REMAINDER-1');

  // Approving without deciding the partial's fate is refused, nothing changes.
  expect(() => shop.reviewPayment(invoiceId, adminId, true))
    .toThrow('partial payment disposition required');
  expect(database().query<{ status: string }, [string]>('SELECT status FROM invoices WHERE id = ?').get(invoiceId)?.status).toBe('unpaid');
  expect(balance()).toBe(0);

  // Remainder confirmed: partial counts toward the invoice, no wallet credit,
  // and the stranded-partial sweep cannot double-credit it later.
  const review = shop.reviewPayment(invoiceId, adminId, true, '', { partialDisposition: 'settled' });
  expect(review.approved).toBe(true);
  expect(review.partialPaidAmount).toBe(20_000);
  expect(database().query<{ status: string }, [string]>('SELECT status FROM invoices WHERE id = ?').get(invoiceId)?.status).toBe('paid');
  expect(shop.sweepStrandedPartialPayments()).toBe(0);
  expect(balance()).toBe(0);
});

test('manual full-amount approval credits the earlier partial to the wallet once', () => {
  const now = Date.now();
  const { orderId } = seedService({ expiresAt: now + 10 * DAY, balance: 0 });
  const invoiceId = seedInvoice(orderId, { periodStart: now + 10 * DAY, periodEnd: now + 40 * DAY });
  expect(settle(invoiceId, 'tx-partial-manual-2', 20_000).reason).toBe('underpaid');
  shop.submitPaymentReference(invoiceId, customerId, 'MANUAL-FULL-1');

  const review = shop.reviewPayment(invoiceId, adminId, true, '', { partialDisposition: 'credited_wallet' });
  expect(review.approved).toBe(true);
  expect(balance()).toBe(20_000);
  expect(shop.sweepStrandedPartialPayments()).toBe(0);
  expect(balance()).toBe(20_000);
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

test('upgrade on Docker core applies new CPU/RAM limits to the container', async () => {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === 'POST' ? await req.json().catch(() => null) : null;
      calls.push({ method: req.method, path: url.pathname, body });
      if (url.pathname.endsWith('/json')) {
        return Response.json({ Id: 'c2', HostConfig: { StorageOpt: { size: '10240m' } } });
      }
      return Response.json({ Warnings: [] });
    },
  });
  try {
    const now = Date.now();
    const nodeId = crypto.randomUUID();
    database().query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, default_node, location, cpu_cores, ram_gb, disk_gb, enabled, created_at, updated_at)
      VALUES (?, 'SG-Test-2', 'docker', ?, '', '', 'Singapore, SG', 4, 24, 200, 1, 0, 0)`)
      .run(nodeId, `http://127.0.0.1:${server.port}`);
    const { serviceId } = seedService({ expiresAt: now + 20 * DAY, docker: { containerId: 'c2', nodeId } });
    // Upgraded specs already written to the service row by the paid transition.
    database().query("UPDATE services SET cpu = '2 vCPU', ram = '4 GB', disk = '10 GB' WHERE id = ?").run(serviceId);
    const result = await shop.applyServiceCoreResources(serviceId);
    expect(result.applied).toContain('docker');
    expect(result.pendingManual).toEqual([]);
    expect(result.failures).toEqual([]);
    const update = calls.find((c) => c.path === '/containers/c2/update');
    expect(update?.body.Memory).toBe(4 * 1024 * 1024 * 1024);
    expect(update?.body.NanoCpus).toBe(2_000_000_000);

    // Disk quota growth cannot be applied live: flagged, not silent.
    database().query("UPDATE services SET disk = '20 GB' WHERE id = ?").run(serviceId);
    const grown = await shop.applyServiceCoreResources(serviceId);
    expect(grown.applied).toContain('docker');
    expect(grown.pendingManual.some((entry) => entry.startsWith('docker-disk'))).toBe(true);
    const event = database().query<{ note: string }, [string]>(
      'SELECT note FROM service_events WHERE service_id = ? ORDER BY id DESC LIMIT 1').get(serviceId);
    expect(event?.note).toContain('thủ công');
  } finally {
    server.stop(true);
  }
});

test('mica-agent node provisions game service and applies upgrade limits', async () => {
  // Agent-response guard accepts a Docker 64-hex id (or mica-<name>).
  const containerId = `${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll('-', '');
  const calls: Array<{ method: string; path: string; auth: string | null; body: any }> = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = req.method === 'POST' ? await req.json().catch(() => null) : null;
      calls.push({ method: req.method, path: url.pathname, auth: req.headers.get('authorization'), body });
      if (url.pathname === '/v1/servers') {
        return Response.json({
          id: containerId, name: body.name, running: true,
          ports: [{ containerPort: 25565, hostPort: 31001, protocol: 'tcp' }],
        }, { status: 201 });
      }
      if (url.pathname.endsWith('/resources')) {
        return Response.json({ ok: true, diskPending: false, resources: body });
      }
      return Response.json({ ok: true });
    },
  });
  try {
    const now = Date.now();
    const nodeId = crypto.randomUUID();
    const token = 'test-agent-token-0123456789abcdef';
    database().query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, default_node, location, cpu_cores, ram_gb, disk_gb, enabled, created_at, updated_at)
      VALUES (?, 'SG-Agent', 'mica-agent', ?, ?, '', 'Singapore, SG', 4, 24, 200, 1, 0, 0)`)
      .run(nodeId, `http://127.0.0.1:${server.port}`, token);
    database().query('UPDATE catalog_products SET provision_config = ? WHERE id = ?')
      .run(JSON.stringify({
        dockerImage: 'debian@sha256:f3581b726059847d7b8f3f6b060e35c226aedd8d0b66970371b279f4777ce726',
        startup: 'java -jar {{SERVER_JARFILE}} nogui',
        port: 25565,
        env: 'SERVER_JARFILE=server.jar,EULA=TRUE',
        infraNodeId: nodeId,
      }), 'billing-test-product');
    const { serviceId } = seedService({ status: 'pending', expiresAt: now + 20 * DAY });

    const provisioned = await shop.autoProvisionService(serviceId, adminId, false);
    expect(provisioned).toMatchObject({ triggered: true, status: 'active' });
    const svc = database().query<{ status: string; infra_driver: string; infra_node_id: string; docker_container_id: string; workspace_root: string }, [string]>(
      'SELECT status, infra_driver, infra_node_id, docker_container_id, workspace_root FROM services WHERE id = ?').get(serviceId);
    expect(svc).toMatchObject({
      status: 'active', infra_driver: 'mica-agent', infra_node_id: nodeId,
      docker_container_id: containerId, workspace_root: '/home/container',
    });
    const create = calls.find((c) => c.path === '/v1/servers');
    expect(create?.auth).toBe(`Bearer ${token}`);
    expect(create?.body.egg.schema).toBe('mica-egg/1');
    expect(create?.body.egg.dockerImages.default).toBe('debian@sha256:f3581b726059847d7b8f3f6b060e35c226aedd8d0b66970371b279f4777ce726');
    expect(create?.body.env).toEqual({ SERVER_JARFILE: 'server.jar', EULA: 'TRUE' });
    expect(create?.body.resources).toEqual({ cpu: 100, ramMb: 2048, diskMb: 10240 });
    expect(create?.body.ports).toEqual([{ containerPort: 25565, protocol: 'tcp' }]);

    database().query("UPDATE services SET cpu = '2 vCPU', ram = '4 GB' WHERE id = ?").run(serviceId);
    const upgraded = await shop.applyServiceCoreResources(serviceId);
    expect(upgraded.applied).toContain('mica-agent');
    expect(upgraded.failures).toEqual([]);
    const resources = calls.find((c) => c.path.endsWith('/resources'));
    expect(resources?.body).toEqual({ cpu: 200, ramMb: 4096, diskMb: 10240 });
  } finally {
    server.stop(true);
    database().query('UPDATE catalog_products SET provision_config = NULL WHERE id = ?').run('billing-test-product');
  }
});

test('B3: expiry suspend CAS re-checks expires_at so a mid-sweep renewal wins', () => {
  // The race (renewal commits between the chunk SELECT and UPDATE)
  // cannot be interleaved in one process; pin the CAS shape instead.
  const src = readFileSync(join(import.meta.dir, 'shop.ts'), 'utf8');
  const chunk = src.slice(src.indexOf('function suspendExpiredChunk'),
    src.indexOf('function failStaleProvisioningChunk'));
  expect(chunk).toContain("status = 'active' AND expires_at <= ?");
  expect(chunk).toContain('EXPIRY_SUSPENSION_NOTE, svc.id, cutoff');
});
