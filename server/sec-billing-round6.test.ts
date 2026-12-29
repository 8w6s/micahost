import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Security round6 — billing lifecycle new directions:
 * free/session conversion to pay-by-play, conversion-credit double-dip
 * (diff-credit + setup fee + later refund), admin expiry adjustment
 * (loose expiry-note unsuspend, renewal period shift, shorten-past-now
 * suspension, session/pay-by-play desync), terminated core-mapping
 * reuse (stop/delete another tenant's container/VM), upgrade specs
 * shrink, auto-renew-off partial credit, VPS renewal ip='' guard.
 */
const dbPath = join(tmpdir(), `micahost-sec-billing6-${crypto.randomUUID()}.sqlite`);
const DAY = 86_400_000;
let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let shop: typeof import('./shop');
let sleep: typeof import('./shop/sleep');
let customerId: number;
let adminId: number;
let nodeId: string;
let seq = 0;

function seedProduct(id: string, opts: {
  panel?: string; monthly?: number; cpu?: string; ram?: string; disk?: string;
  config?: string; locations?: string;
} = {}) {
  database().query(`INSERT OR REPLACE INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', ?, ?, ?, ?, ?, '-', ?, ?, 1, 0, ?, 0)`)
    .run(id, opts.panel ?? 'game', id, opts.cpu ?? '2 vCPU', opts.ram ?? '4 GB',
      opts.disk ?? '20 GB', opts.monthly ?? 72_000,
      opts.locations ?? '["Singapore, SG"]',
      opts.config ?? JSON.stringify({ eggId: 'minecraft-paper', dockerImage: 'example/server:latest' }));
}

function seedService(opts: {
  productId?: string; panel?: string; monthly?: number; status?: string;
  note?: string | null; expiresAt?: number; cpu?: string; ram?: string; disk?: string;
  setupFee?: number; containerId?: string | null; proxmoxNode?: string | null;
  proxmoxVmid?: number | null; ip?: string | null; balance?: number;
} = {}) {
  seq += 1;
  const db = database();
  if (opts.balance !== undefined) {
    db.query('UPDATE accounts SET balance = ? WHERE id = ?').run(opts.balance, customerId);
  }
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  const now = Date.now();
  const expiresAt = opts.expiresAt ?? now + 30 * DAY;
  const monthly = opts.monthly ?? 72_000;
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, setup_fee, amount, status, created_at, billing_anchor_at)
    VALUES (?, ?, ?, ?, 'hosting', ?, 'Singapore, SG', ?, ?, ?, 1, ?, ?, ?, 'active', ?, ?)`)
    .run(orderId, customerId, opts.productId ?? 'r6-game', opts.productId ?? 'r6-game',
      opts.panel ?? 'game', opts.cpu ?? '2 vCPU', opts.ram ?? '4 GB', opts.disk ?? '20 GB',
      monthly, opts.setupFee ?? 0, monthly + (opts.setupFee ?? 0), now - 30 * DAY, now - 30 * DAY);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, status_note, created_at, expires_at, docker_container_id, infra_node_id, proxmox_node, proxmox_vmid, ip_address)
    VALUES (?, ?, ?, ?, 'hosting', ?, 'Singapore, SG', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(serviceId, orderId, customerId, opts.productId ?? 'r6-game', opts.panel ?? 'game',
      opts.cpu ?? '2 vCPU', opts.ram ?? '4 GB', opts.disk ?? '20 GB',
      opts.status ?? 'active', opts.note ?? null, now - 30 * DAY, expiresAt,
      opts.containerId === undefined ? `ctr-r6-${seq}` : opts.containerId,
      opts.containerId === null ? null : nodeId,
      opts.proxmoxNode ?? null, opts.proxmoxVmid ?? null,
      opts.ip === undefined ? `203.0.113.${9 + seq}` : opts.ip);
  return { orderId, serviceId, expiresAt, now };
}

function seedPaidInvoice(orderId: string, opts: {
  amount?: number; periodStart?: number; periodEnd?: number; type?: string;
  diffCredited?: number;
} = {}) {
  seq += 1;
  const id = crypto.randomUUID();
  const now = Date.now();
  database().query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, paid_at, period_start, period_end, diff_credited_amount)
    VALUES (?, ?, ?, ?, ?, 'paid', ?, 1, ?, ?, ?, ?, ?)`)
    .run(id, orderId, customerId, `R6-${seq}-${id.slice(0, 6)}`, opts.amount ?? 72_000,
      opts.type ?? 'service', now - DAY, now - DAY,
      opts.periodStart ?? now - 15 * DAY, opts.periodEnd ?? now + 15 * DAY,
      opts.diffCredited ?? 0);
  return id;
}

const balance = () => database().query<{ balance: number }, [number]>(
  'SELECT balance FROM accounts WHERE id = ?').get(customerId)!.balance;
const svcRow = (id: string) => database().query<{
  status: string; status_note: string | null; expires_at: number;
}, [string]>('SELECT status, status_note, expires_at FROM services WHERE id = ?').get(id)!;

const fakeDeps = (): import('./shop/sleep').SleepDeps => ({
  inspect: async (_n, containerId) => ({
    id: containerId, name: containerId, state: 'running' as never, statusText: 'running',
    startedAt: new Date().toISOString(), image: 'test', ipAddress: '', cpuPercent: 1,
    memoryUsedBytes: 0, memoryLimitBytes: 0, netRxBytes: 0, netTxBytes: 0,
    hostPort: 25565, containerPort: 25565,
  }),
  power: async () => {},
  logs: async () => '',
  queryPlayers: async () => 0,
  sendCommand: async () => {},
  notify: () => {},
});

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  shop = await import('./shop');
  sleep = await import('./shop/sleep');
  const db = database();
  customerId = Number(db.query("INSERT INTO accounts (email, password_hash, role, balance) VALUES ('r6@example.test', 'test', 'customer', 0)").run().lastInsertRowid);
  adminId = Number(db.query("INSERT INTO accounts (email, password_hash, role, balance) VALUES ('r6-admin@example.test', 'test', 'admin', 0)").run().lastInsertRowid);
  db.query("INSERT INTO shop_settings (key, value, updated_at) VALUES ('bank_name', 'Test Bank', 0), ('account_number', '1234567890', 0), ('account_name', 'Test Account', 0)").run();
  nodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, enabled, created_at, updated_at)
    VALUES (?, 'r6-node', 'docker', 'unix:///tmp/docker.sock', 1, 0, 0)`).run(nodeId);
  seedProduct('r6-game');
  seedProduct('r6-free-code', {
    panel: 'code', monthly: 0, cpu: '10% CPU', ram: '256 MB', disk: '512 MB',
    config: JSON.stringify({ codeEggId: 'node', codeTier: 'free' }),
  });
  seedProduct('r6-shrink', { monthly: 99_000, cpu: '1 vCPU', ram: '2 GB', disk: '20 GB' });
  seedProduct('r6-big', { monthly: 99_000, cpu: '4 vCPU', ram: '8 GB', disk: '40 GB' });
});

afterAll(() => {
  shop.setTerminatedContainerDeleteForTests(null);
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
});

test('free code tier cannot convert to pay-by-play (infinite free)', async () => {
  const { serviceId, orderId } = seedService({
    productId: 'r6-free-code', panel: 'code', monthly: 0,
    cpu: '10% CPU', ram: '256 MB', disk: '512 MB', balance: 0,
  });
  seedPaidInvoice(orderId, { amount: 0 });
  await expect(sleep.convertToPayByPlay(serviceId, customerId, Date.now(), fakeDeps()))
    .rejects.toThrow();
  expect(sleep.isPayByPlayService(serviceId)).toBe(false);
});

test('session service cannot convert to pay-by-play (double billing)', async () => {
  const { serviceId, orderId } = seedService({ balance: 100_000 });
  seedPaidInvoice(orderId, { type: 'session' });
  const db = database();
  // Minimal rental_sessions row (table created by session module schema
  // in production; create the columns this guard reads if absent).
  db.run(`CREATE TABLE IF NOT EXISTS rental_sessions (
    id TEXT PRIMARY KEY, service_id TEXT, host_account_id INTEGER, status TEXT)`);
  db.query("INSERT INTO rental_sessions (id, service_id, host_account_id, status) VALUES (?, ?, ?, 'active')")
    .run(crypto.randomUUID(), serviceId, customerId);
  await expect(sleep.convertToPayByPlay(serviceId, customerId, Date.now(), fakeDeps()))
    .rejects.toThrow();
  expect(sleep.isPayByPlayService(serviceId)).toBe(false);
});

test('conversion credit excludes diff-credited share and setup fee; later refund cannot double-dip', async () => {
  const now = Date.now();
  // Paid 72k + 20k setup = 92k for [now-15d, now+15d]; 10k already
  // diff-credited. Remaining half of (92k-20k setup-10k diff) = 31k.
  const { serviceId, orderId } = seedService({ setupFee: 20_000, balance: 0, expiresAt: now + 15 * DAY });
  const invoiceId = seedPaidInvoice(orderId, {
    amount: 92_000, periodStart: now - 15 * DAY, periodEnd: now + 15 * DAY,
    diffCredited: 10_000,
  });
  const { creditVnd } = await sleep.convertToPayByPlay(serviceId, customerId, now, fakeDeps());
  expect(creditVnd).toBe(31_000);
  expect(balance()).toBe(31_000);
  // Admin refund of the same invoice afterwards returns only what was
  // never credited back: 92k - 10k diff - 31k conversion = 51k.
  const refund = shop.adminRefundInvoiceToWallet(invoiceId, adminId, 'hoàn kiểm tra round6', false);
  expect(refund.amount).toBe(51_000);
  expect(balance()).toBe(82_000);
  // Refunding the old monthly invoice must not suspend the converted
  // pay-by-play service via its stale monthly expires_at.
  expect(svcRow(serviceId).status).toBe('active');
});

test('admin expiry adjust: loose/null expiry note never unsuspends an abuse hold', () => {
  for (const note of [null, 'Khóa lạm dụng — không mở lại khi hết hạn', 'Tạm ngưng do hết hạn thanh toán (admin khóa)']) {
    const { serviceId } = seedService({
      status: 'suspended', note, expiresAt: Date.now() - DAY,
    });
    const out = shop.adminAdjustServiceExpiry(serviceId, 30, 'gia hạn thủ công', adminId, true);
    expect(out.nextStatus).toBe('suspended');
    expect(svcRow(serviceId).status).toBe('suspended');
  }
  // The exact expiry-sweep note still unsuspends.
  const ok = seedService({
    status: 'suspended', note: shop.EXPIRY_SUSPENSION_NOTE, expiresAt: Date.now() - DAY,
  });
  const out = shop.adminAdjustServiceExpiry(ok.serviceId, 30, 'gia hạn thủ công', adminId, true);
  expect(out.nextStatus).toBe('active');
});

test('admin expiry adjust shifts the open renewal period and suspends when shortened past now', () => {
  const now = Date.now();
  const { serviceId, orderId, expiresAt } = seedService({ expiresAt: now + 10 * DAY });
  seq += 1;
  const renewalId = crypto.randomUUID();
  database().query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end)
    VALUES (?, ?, ?, ?, 72000, 'unpaid', 'service', 1, ?, ?, ?)`)
    .run(renewalId, orderId, customerId, `R6-REN-${seq}`, expiresAt, expiresAt, expiresAt + 30 * DAY);
  shop.adminAdjustServiceExpiry(serviceId, 5, 'tặng thêm 5 ngày', adminId, false);
  const inv = database().query<{ period_start: number; period_end: number; due_at: number }, [string]>(
    'SELECT period_start, period_end, due_at FROM invoices WHERE id = ?').get(renewalId)!;
  expect(inv.period_start).toBe(expiresAt + 5 * DAY);
  expect(inv.period_end).toBe(expiresAt + 35 * DAY);
  expect(inv.due_at).toBe(expiresAt + 5 * DAY);

  const cut = seedService({ expiresAt: now + 2 * DAY });
  const out = shop.adminAdjustServiceExpiry(cut.serviceId, -5, 'thu hồi ngày tặng', adminId, false);
  expect(out.nextStatus).toBe('suspended');
  expect(svcRow(cut.serviceId).status).toBe('suspended');
  expect(svcRow(cut.serviceId).status_note).toBe(shop.EXPIRY_SUSPENSION_NOTE);
});

test('admin expiry adjust refuses session and pay-by-play services', async () => {
  const sess = seedService({});
  database().query("INSERT INTO rental_sessions (id, service_id, host_account_id, status) VALUES (?, ?, ?, 'active')")
    .run(crypto.randomUUID(), sess.serviceId, customerId);
  expect(() => shop.adminAdjustServiceExpiry(sess.serviceId, 30, 'gia hạn thủ công', adminId, true))
    .toThrow();

  const pbp = seedService({ balance: 50_000 });
  seedPaidInvoice(pbp.orderId);
  await sleep.convertToPayByPlay(pbp.serviceId, customerId, Date.now(), fakeDeps());
  expect(() => shop.adminAdjustServiceExpiry(pbp.serviceId, 30, 'gia hạn thủ công', adminId, true))
    .toThrow();
});

test('terminated core mapping reused by another service is never stopped or deleted', async () => {
  const sharedContainer = `ctr-shared-${crypto.randomUUID().slice(0, 8)}`;
  const dead = seedService({ status: 'terminated', containerId: sharedContainer });
  seedService({ status: 'active', containerId: sharedContainer });
  const sync = await shop.syncServiceCorePower(dead.serviceId, 'suspend');
  expect(sync.attempted).toEqual([]);
  expect(sync.failures).toEqual([]);

  const deleted: string[] = [];
  shop.setTerminatedContainerDeleteForTests(async (_node, containerId) => {
    deleted.push(containerId);
  });
  try {
    await shop.deleteTerminatedServiceContainers(Date.now(), 50);
  } finally {
    shop.setTerminatedContainerDeleteForTests(null);
  }
  expect(deleted).not.toContain(sharedContainer);
  const stamped = database().query<{ container_deleted_at: number | null }, [string]>(
    'SELECT container_deleted_at FROM services WHERE id = ?').get(dead.serviceId);
  expect(stamped?.container_deleted_at).toBeNull();
});

test('upgrade never shrinks CPU/RAM (downgrade disguised as upgrade)', () => {
  const { serviceId } = seedService({ balance: 500_000 });
  const ids = shop.listEligibleUpgradePlans(serviceId, customerId).map((o) => o.productId);
  expect(ids).not.toContain('r6-shrink');
  expect(ids).toContain('r6-big');
  expect(() => shop.createPlanUpgradeInvoice(serviceId, customerId, 'r6-shrink')).toThrow();
});

test('turning auto-renew off credits gateway partials immediately', () => {
  const { serviceId, orderId } = seedService({ balance: 0 });
  seq += 1;
  const renewalId = crypto.randomUUID();
  const now = Date.now();
  database().query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end)
    VALUES (?, ?, ?, ?, 72000, 'unpaid', 'service', 1, ?, ?, ?)`)
    .run(renewalId, orderId, customerId, `R6-PART-${seq}`, now + DAY, now + 30 * DAY, now + 60 * DAY);
  database().run(`CREATE TABLE IF NOT EXISTS gateway_payment_ledger (
    id TEXT PRIMARY KEY, provider TEXT NOT NULL, external_id TEXT NOT NULL,
    invoice_id TEXT NOT NULL, account_id INTEGER NOT NULL, amount_vnd INTEGER NOT NULL,
    disposition TEXT NOT NULL, created_at INTEGER NOT NULL,
    UNIQUE (provider, external_id))`);
  database().query(`INSERT INTO gateway_payment_ledger
    (id, provider, external_id, invoice_id, account_id, amount_vnd, disposition, created_at)
    VALUES (?, 'sepay', ?, ?, ?, 30000, 'partial', ?)`)
    .run(crypto.randomUUID(), `r6-partial-${seq}`, renewalId, customerId, now);
  shop.setServiceAutoRenewal(serviceId, customerId, false);
  expect(balance()).toBe(30_000);
});

test('auto renewal issuance skips VPS with empty-string ip (not provisioned)', () => {
  const now = Date.now();
  seedProduct('r6-vps', { panel: 'vps', monthly: 99_000 });
  const { orderId } = seedService({
    productId: 'r6-vps', panel: 'vps', monthly: 99_000,
    containerId: null, ip: '', expiresAt: now + DAY,
  });
  shop.issueRenewalInvoices(now, 7);
  const n = database().query<{ n: number }, [string]>(
    "SELECT COUNT(*) n FROM invoices WHERE order_id = ? AND status = 'unpaid'").get(orderId)?.n;
  expect(n).toBe(0);
});
