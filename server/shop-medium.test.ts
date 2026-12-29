import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Regression tests for the 2026-12-25 bug hunt medium/low findings. */

const dbPath = join(tmpdir(), `micahost-shop-medium-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
const DAY = 86_400_000;

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let createAccount: typeof import('./accounts').createAccount;
let shop: typeof import('./shop');
let payments: typeof import('./payments');
let telemetry: typeof import('./telemetry');
let egg: typeof import('./mica-egg');
let customerId: number;
let adminId: number;
let seq = 0;

function seedOrderService(opts: {
  status?: string;
  expiresAt: number;
  orderStatus?: string;
  monthlyPrice?: number;
  termMonths?: number;
  panelType?: string;
  kind?: string;
  productId?: string;
  accountId?: number;
}) {
  const db = database();
  const now = Date.now();
  seq += 1;
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  const accountId = opts.accountId ?? customerId;
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, 'Minecraft 2GB', ?, ?, 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', ?, ?, ?, ?, ?)`)
    .run(orderId, accountId, opts.productId ?? 'medium-test-product', opts.kind ?? 'hosting',
      opts.panelType ?? 'game', opts.termMonths ?? 1, opts.monthlyPrice ?? 49_000,
      (opts.monthlyPrice ?? 49_000) * (opts.termMonths ?? 1), opts.orderStatus ?? 'active', now - 40 * DAY);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at)
    VALUES (?, ?, ?, 'Minecraft 2GB', ?, ?, 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', ?, ?, ?)`)
    .run(serviceId, orderId, accountId, opts.kind ?? 'hosting', opts.panelType ?? 'game',
      opts.status ?? 'active', now - 40 * DAY, opts.expiresAt);
  return { orderId, serviceId };
}

function seedInvoice(orderId: string, opts: {
  amount?: number; status?: string; type?: string; number?: string;
  periodStart?: number; periodEnd?: number; upgradeTarget?: string;
  accountId?: number; dueAt?: number;
} = {}) {
  const db = database();
  const now = Date.now();
  seq += 1;
  const invoiceId = crypto.randomUUID();
  /* invoices has UNIQUE(order_id, period_start). Defaulting period_start to
     the call-time millisecond collides when two invoices for one order are
     seeded inside the same ms (fast CI runner, run 51950726457: #18's
     renewal + upgrade seeds). Mirror production invoice creation
     (createPlanUpgradeInvoice / createExpiredRenewalInvoice), which starts
     a new period after the order's latest one. */
  const latest = db.query<{ period_start: number | null }, [string]>(
    'SELECT MAX(period_start) AS period_start FROM invoices WHERE order_id = ?',
  ).get(orderId);
  const periodStart = opts.periodStart ?? Math.max(now, (latest?.period_start ?? 0) + 1);
  db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, upgrade_target_product_id, due_at, period_start, period_end)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`)
    .run(invoiceId, orderId, opts.accountId ?? customerId, opts.number ?? `MICA-20261226-T${seq}`,
      opts.amount ?? 49_000, opts.status ?? 'unpaid', opts.type ?? 'service',
      opts.upgradeTarget ?? null, opts.dueAt ?? now + DAY,
      periodStart, opts.periodEnd ?? periodStart + 30 * DAY);
  return invoiceId;
}

function balance(accountId = customerId) {
  return database().query<{ balance: number }, [number]>(
    'SELECT COALESCE(balance,0) AS balance FROM accounts WHERE id = ?',
  ).get(accountId)?.balance ?? 0;
}

function setBalance(value: number, accountId = customerId) {
  database().query('UPDATE accounts SET balance = ? WHERE id = ?').run(value, accountId);
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase, createAccount } = await import('./accounts'));
  shop = await import('./shop');
  payments = await import('./payments');
  telemetry = await import('./telemetry');
  egg = await import('./mica-egg');
  const db = database();
  const insert = db.query("INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, 'test', ?, 0)");
  customerId = Number(insert.run('medium-customer@example.test', 'customer').lastInsertRowid);
  adminId = Number(insert.run('medium-admin@example.test', 'admin').lastInsertRowid);
  db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES
    ('bank_name', 'Test Bank', 0), ('account_number', '1234567890', 0), ('account_name', 'Test Account', 0),
    ('sepay_settings', '{"enabled":true,"account_number":"1234567890","memo_prefix":"MH","webhook_token":"sepay-test-token-0123456789abcdef"}', 0)`).run();
  // H2: admin-direct/recipe/upgrade chịu quota tháng — fixture nới quota.
  db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES ('publish_config_v1', ?, 0)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(JSON.stringify({ nodeRamGb: 256, hostReserveRamGb: 4, quotaPercent: 100, waitlistHoldHours: 48, waitlistNotifyMode: 'auto' }));
  const product = db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', 'game', ?, '1 vCPU', '2 GB', '10 GB', '-', ?, '["Singapore, SG"]', 1, 0, ?, 0)`);
  product.run('medium-test-product', 'Minecraft 2GB', 49_000,
    JSON.stringify({ dockerImage: 'itzg/minecraft-server' }));
  product.run('medium-test-product-xl', 'Minecraft 8GB', 149_000,
    JSON.stringify({ dockerImage: 'itzg/minecraft-server' }));
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('medium-vps-product', 'vps', 'vps', 'VPS Test', '2 vCPU', '4 GB', '40 GB', '-', 99_000, '["Singapore, SG"]', 1, 0, 0)`).run();
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('#13 unpaid order/topup caps block stock exhaustion', () => {
  const db = database();
  const otherId = Number(db.query("INSERT INTO accounts (email, password_hash, role, balance) VALUES ('medium-cap@example.test', 'test', 'customer', 0)")
    .run().lastInsertRowid);
  for (let i = 0; i < shop.MAX_UNPAID_PENDING_ORDERS; i++) {
    seedOrderService({ status: 'pending', expiresAt: Date.now() + DAY, orderStatus: 'pending_payment', accountId: otherId });
  }
  expect(() => shop.createOrder(otherId, 'medium-test-product', 'Singapore, SG', 1))
    .toThrow(/too many unpaid orders/);

  const topupId = Number(db.query("INSERT INTO accounts (email, password_hash, role, balance) VALUES ('medium-topup@example.test', 'test', 'customer', 0)")
    .run().lastInsertRowid);
  for (let i = 0; i < shop.MAX_UNPAID_TOPUP_INVOICES; i++) {
    const { orderId } = seedOrderService({ expiresAt: Date.now() + DAY, accountId: topupId });
    seedInvoice(orderId, { type: 'topup', accountId: topupId });
  }
  expect(() => shop.createWalletTopupInvoice(topupId, 50_000)).toThrow(/too many unpaid topup/);
});

test('#14 pending manual reference expires and can be withdrawn', () => {
  const now = Date.now();
  const { orderId } = seedOrderService({ expiresAt: now + 10 * DAY });
  const invoiceId = seedInvoice(orderId);
  shop.submitPaymentReference(invoiceId, customerId, 'MANUAL-OLD-1');
  database().query('UPDATE payments SET created_at = ? WHERE invoice_id = ?')
    .run(now - shop.PENDING_PAYMENT_MAX_AGE_MS - 1000, invoiceId);
  expect(shop.expirePendingPayments(now)).toBeGreaterThanOrEqual(1);
  expect(database().query<{ status: string }, [string]>(
    'SELECT status FROM payments WHERE invoice_id = ?',).get(invoiceId)?.status).toBe('rejected');
  /* Order is cancellable again once the bogus reference expired. */
  const { orderId: order2 } = seedOrderService({
    status: 'pending', expiresAt: now + DAY, orderStatus: 'pending_payment',
  });
  database().query('DELETE FROM services WHERE order_id = ?').run(order2);
  const invoice2 = seedInvoice(order2);
  shop.submitPaymentReference(invoice2, customerId, 'MANUAL-WITHDRAW-1');
  expect(() => shop.cancelUnpaidOrder(invoice2, customerId)).toThrow(/payment pending/);
  expect(shop.withdrawPaymentReference(invoice2, customerId)).toBe(true);
  shop.cancelUnpaidOrder(invoice2, customerId);
  expect(database().query<{ status: string }, [string]>(
    'SELECT status FROM invoices WHERE id = ?',).get(invoice2)?.status).toBe('cancelled');
});

test('#15 upgrade paid after expiry credits wallet; open upgrade reprices', () => {
  const now = Date.now();
  setBalance(0);
  const { orderId, serviceId } = seedOrderService({ status: 'suspended', expiresAt: now - DAY });
  const upgradeInvoice = seedInvoice(orderId, {
    type: 'upgrade', amount: 30_000, upgradeTarget: 'medium-test-product-xl',
  });
  const outcome = shop.settleInvoiceAutomatically({
    invoiceId: upgradeInvoice, provider: 'sepay', externalId: 'tx-upgrade-expired',
    reference: 'SEPAY-tx-upgrade-expired', amountVnd: 30_000, currency: 'VND',
    amountDisplay: '30000 VND',
  });
  expect(outcome.settled).toBe(true);
  expect(balance()).toBe(30_000);
  expect(database().query<{ product_name: string }, [string]>(
    'SELECT product_name FROM services WHERE id = ?',).get(serviceId)?.product_name).toBe('Minecraft 2GB');

  const active = seedOrderService({ status: 'active', expiresAt: now + 20 * DAY });
  const first = shop.createPlanUpgradeInvoice(active.serviceId, customerId, 'medium-test-product-xl');
  database().query('UPDATE invoices SET amount = 999999 WHERE id = ?').run(first.id);
  const repriced = shop.createPlanUpgradeInvoice(active.serviceId, customerId, 'medium-test-product-xl');
  expect(repriced.id).toBe(first.id);
  expect(repriced.amount).toBeLessThan(999_999);
  expect(repriced.amount).toBe(first.amount);
});

test('#33 renewal invoices apply the term discount; #38 expired renewal skips upgrade invoice', () => {
  const now = Date.now();
  const { serviceId } = seedOrderService({ status: 'active', expiresAt: now + 10 * DAY });
  const manual = shop.createManualRenewalInvoice(serviceId, customerId, 12);
  expect(manual.amount).toBe(Math.round(49_000 * 12 * 0.85));

  const expired = seedOrderService({ status: 'suspended', expiresAt: now - 2 * DAY });
  seedInvoice(expired.orderId, { type: 'upgrade', amount: 10_000, upgradeTarget: 'medium-test-product-xl' });
  const renewal = shop.createExpiredRenewalInvoice(expired.serviceId, customerId);
  expect(renewal.created).toBe(true);
  expect(renewal.amount).toBe(49_000);
});

test('#18 lifecycle: expired provisioning fails, old failed terminates, auto-renew while suspended', () => {
  const now = Date.now();
  const pending = seedOrderService({ status: 'provisioning', expiresAt: now - 3 * DAY });
  const failed = seedOrderService({ status: 'failed', expiresAt: now - 40 * DAY });
  shop.suspendExpiredServices(now, 24);
  expect(database().query<{ status: string }, [string]>(
    'SELECT status FROM services WHERE id = ?',).get(pending.serviceId)?.status).toBe('failed');
  expect(database().query<{ status: string }, [string]>(
    'SELECT status FROM services WHERE id = ?',).get(failed.serviceId)?.status).toBe('terminated');

  const suspended = seedOrderService({ status: 'suspended', expiresAt: now - DAY });
  const renewalA = seedInvoice(suspended.orderId);
  const renewalB = seedInvoice(suspended.orderId, { periodStart: now + 30 * DAY, periodEnd: now + 60 * DAY });
  const upgrade = seedInvoice(suspended.orderId, { type: 'upgrade', upgradeTarget: 'medium-test-product-xl' });
  shop.setServiceAutoRenewal(suspended.serviceId, customerId, false);
  const statusOf = (id: string) => database().query<{ status: string }, [string]>(
    'SELECT status FROM invoices WHERE id = ?',).get(id)?.status;
  expect(statusOf(renewalA)).toBe('cancelled');
  expect(statusOf(renewalB)).toBe('cancelled');
  expect(statusOf(upgrade)).toBe('unpaid');
});

test('#28 direct game service with hostname only stays pending; VPS with IP activates', () => {
  const game = shop.adminCreateDirectService({
    accountId: customerId, productId: 'medium-test-product', location: 'Singapore, SG',
    termMonths: 1, billingMode: 'paid_free', provisionMode: 'auto_pool',
    hostname: 'smp.example.test',
  }, adminId);
  expect(game.status).toBe('pending');

  const vps = shop.adminCreateDirectService({
    accountId: customerId, productId: 'medium-vps-product', location: 'Singapore, SG',
    termMonths: 1, billingMode: 'paid_free', provisionMode: 'auto_pool',
    customIp: '203.0.113.99',
  }, adminId);
  expect(vps.status).toBe('active');
});

test('#17 node selection is location/capacity aware; percent CPU parses as fraction', () => {
  expect(shop.parseSpecCores('50%')).toBe(0.5);
  expect(shop.parseSpecCores('2 vCPU')).toBe(2);
  const node = (id: string, location: string, ramGb: number, driver = 'docker') => ({
    id, name: id, driver, endpoint: 'http://127.0.0.1:1', auth_token: '',
    default_node: '', location, cpu_cores: 4, ram_gb: ramGb, disk_gb: 200,
    nat_enabled: 0, nat_public_host: '', nat_port_start: 0, nat_port_end: 0,
    nat_ports_per_vps: 0, nat_internal_cidr: '', enabled: 1, created_at: 0, updated_at: 0,
  }) as never;
  const nodes = [node('tokyo', 'Tokyo, JP', 64), node('sg-full', 'Singapore, SG', 4), node('sg-free', 'Singapore, SG', 64)];
  const allocations = new Map([
    ['sg-full', { cores: 1, memoryMb: 3800, diskMb: 1024 }],
  ]);
  const picked = shop.selectContainerNode(
    nodes, 'Singapore, SG', { cores: 1, memoryMb: 2048, diskMb: 10240 }, allocations,
  ) as { id: string } | null;
  expect(picked?.id).toBe('sg-free');
  const none = shop.selectContainerNode(
    nodes, 'Singapore, SG', { cores: 1, memoryMb: 128 * 1024, diskMb: 1024 }, allocations,
  );
  expect(none).toBeNull();
});

test('#19 abuse: validate before insert; resolve only reactivates own suspension', () => {
  const now = Date.now();
  const pending = seedOrderService({ status: 'pending', expiresAt: now + 10 * DAY });
  expect(() => shop.createAbuseReport({
    serviceId: pending.serviceId, category: 'spam', severity: 'high',
    summary: 'x'.repeat(900), suspendNow: true, adminId, adminEmail: 'a@example.test',
  })).toThrow();
  expect(shop.listAbuseReports().filter((r) => r.service_id === pending.serviceId)).toHaveLength(0);

  /* Suspended for expiry: resolving an unrelated report must not reactivate. */
  const expired = seedOrderService({ status: 'suspended', expiresAt: now - DAY });
  const report = shop.createAbuseReport({
    serviceId: expired.serviceId, category: 'spam', severity: 'low',
    summary: 'spam report', suspendNow: false, adminId, adminEmail: 'a@example.test',
  });
  shop.actOnAbuseReport({
    id: report.id, action: 'resolve', note: 'đã xử lý xong', adminId, adminEmail: 'a@example.test',
  });
  expect(database().query<{ status: string }, [string]>(
    'SELECT status FROM services WHERE id = ?',).get(expired.serviceId)?.status).toBe('suspended');

  /* Own suspension: resolve reactivates. */
  const active = seedOrderService({ status: 'active', expiresAt: now + 10 * DAY });
  const own = shop.createAbuseReport({
    serviceId: active.serviceId, category: 'mining', severity: 'high',
    summary: 'y'.repeat(900), suspendNow: true, adminId, adminEmail: 'a@example.test',
  });
  expect(database().query<{ status: string }, [string]>(
    'SELECT status FROM services WHERE id = ?',).get(active.serviceId)?.status).toBe('suspended');
  shop.actOnAbuseReport({
    id: own.id, action: 'resolve', note: 'khách đã khắc phục', adminId, adminEmail: 'a@example.test',
  });
  expect(database().query<{ status: string }, [string]>(
    'SELECT status FROM services WHERE id = ?',).get(active.serviceId)?.status).toBe('active');
});

test('#20 domains: reserved/quota/verification/claim expiry', async () => {
  const now = Date.now();
  const { serviceId } = seedOrderService({ status: 'active', expiresAt: now + 10 * DAY, panelType: 'web' });
  expect(() => shop.addServiceDomain({
    accountId: customerId, serviceId, domain: 'evil.micahost.vn', targetPort: 80,
  })).toThrow(/dành riêng/);
  const pendingSvc = seedOrderService({ status: 'pending', expiresAt: now + DAY });
  expect(() => shop.addServiceDomain({
    accountId: customerId, serviceId: pendingSvc.serviceId, domain: 'pending.myserver.gg', targetPort: 80,
  })).toThrow();

  const claim = shop.addServiceDomain({
    accountId: customerId, serviceId, domain: 'app.myserver.gg', targetPort: 25565,
  });
  expect(claim.verification_status).toBe('pending');
  expect(claim.verification_token).toStartWith('micahost-verify=');
  await expect(shop.verifyServiceDomain(
    { id: claim.id, accountId: customerId },
    async () => [['wrong-token']],
  )).rejects.toThrow();
  const verified = await shop.verifyServiceDomain(
    { id: claim.id, accountId: customerId },
    async (hostname) => {
      expect(hostname).toBe('_micahost-verify.app.myserver.gg');
      return [[claim.verification_token!]];
    },
  );
  expect(verified.verification_status).toBe('verified');

  /* Unverified claims expire and free the domain. */
  const stale = shop.addServiceDomain({
    accountId: customerId, serviceId, domain: 'stale.myserver.gg', targetPort: 80,
  });
  database().query('UPDATE service_domains SET created_at = ? WHERE id = ?')
    .run(now - shop.DOMAIN_CLAIM_TTL_MS - 1000, stale.id);
  expect(shop.listServiceDomains(customerId).some((d) => d.id === stale.id)).toBe(false);
});

test('#27 ipam hard filters and assigned-IP protection', () => {
  const db = database();
  shop.addIpPoolBatch({
    ipInput: '198.51.100.10', location: 'Tokyo, JP', node: 'pve-tokyo',
  }, adminId);
  shop.addIpPoolBatch({
    ipInput: '198.51.100.20', location: 'Singapore, SG', node: 'pve-sg',
  }, adminId);
  const picked = shop.pickAvailableIpFromPool(db, { location: 'Singapore, SG', node: 'pve-sg' });
  expect(picked?.ip_address).toBe('198.51.100.20');
  expect(shop.pickAvailableIpFromPool(db, { location: 'Frankfurt, DE' })).toBeNull();

  const now = Date.now();
  const { serviceId } = seedOrderService({ status: 'active', expiresAt: now + 10 * DAY });
  db.query('UPDATE services SET ip_address = ? WHERE id = ?').run('198.51.100.20', serviceId);
  shop.syncServiceIpAssignment(db, serviceId, '198.51.100.20', { location: 'Singapore, SG' });
  const entry = shop.listIpPool().find((row) => row.ip_address === '198.51.100.20')!;
  expect(entry.status).toBe('assigned');
  expect(() => shop.updateIpPoolEntry(entry.id, { status: 'available' })).toThrow(/đang được máy chủ sử dụng/);

  const other = seedOrderService({ status: 'active', expiresAt: now + 10 * DAY });
  expect(() => shop.syncServiceIpAssignment(db, other.serviceId, '198.51.100.20'))
    .toThrow(/máy chủ khác/);
});

test('#23 telemetry rate limit and retention pruning', () => {
  const db = database();
  telemetry.recordDeviceTelemetry({
    viewportW: 390, viewportH: 844, screenW: 390, screenH: 844, dpr: 2,
    maxTouch: 5, orientation: 'portrait', path: '/old', userAgent: 'old-ua', ip: '203.0.113.1',
  });
  db.query("UPDATE device_telemetry SET created_at = ? WHERE user_agent = 'old-ua'")
    .run(Date.now() - telemetry.TELEMETRY_RETENTION_MS - 1000);
  for (let i = 0; i < 80; i++) {
    telemetry.recordDeviceTelemetry({
      viewportW: 390 + i, viewportH: 844, screenW: 390, screenH: 844, dpr: 2,
      maxTouch: 5, orientation: 'portrait', path: `/p${i}`, userAgent: `ua-${i}`, ip: '203.0.113.2',
    });
  }
  const rows = db.query<{ n: number }, []>(
    "SELECT COUNT(*) AS n FROM device_telemetry WHERE ip = '203.0.113.2'",
  ).get()?.n ?? 0;
  expect(rows).toBeLessThanOrEqual(60);
  expect(db.query<{ n: number }, []>(
    "SELECT COUNT(*) AS n FROM device_telemetry WHERE user_agent = 'old-ua'",
  ).get()?.n).toBe(0);
});

test('#30 egg validation is strict and crash-safe; import stringifies defaults', () => {
  const malformed = {
    schema: 'mica-egg/1', id: 'x', name: 'X', author: '', description: '',
    dockerImages: { default: 'alpine' }, startup: 'run', stopCommand: '',
    configFiles: {}, installScript: '', installContainer: '', installEntrypoint: '',
    variables: [], fileDenylist: [],
    mica: { ports: 'not-an-array' },
  } as never;
  expect(() => egg.validateMicaEgg(malformed)).not.toThrow();
  expect(egg.validateMicaEgg(malformed).length).toBeGreaterThan(0);

  const imported = egg.importPterodactylEgg({
    name: 'Numeric Default',
    docker_images: { Default: 'alpine:3.19' },
    startup: 'run',
    variables: [{ name: 'Port', env_variable: 'SERVER_PORT', default_value: 25565 }],
    config: { stop: 'stop' },
  });
  expect(imported.variables[0].defaultValue).toBe('25565');
});

test('#31 sepay memo naming two invoices is held, not settled to the first', () => {
  const now = Date.now();
  const a = seedOrderService({ status: 'active', expiresAt: now + 10 * DAY });
  const b = seedOrderService({ status: 'active', expiresAt: now + 10 * DAY });
  const invoiceA = seedInvoice(a.orderId, { number: 'MICA-20261226-AAAA11' });
  const invoiceB = seedInvoice(b.orderId, { number: 'MICA-20261226-BBBB22' });
  const outcome = payments.processSepayWebhook({
    id: 'sepay-multi-1',
    transferType: 'in',
    transferAmount: 98_000,
    accountNumber: '1234567890',
    content: 'MICA-20261226-AAAA11 MICA-20261226-BBBB22',
  });
  expect(outcome.ignored).toBe('multiple_invoices');
  const statusOf = (id: string) => database().query<{ status: string }, [string]>(
    'SELECT status FROM invoices WHERE id = ?',).get(id)?.status;
  expect(statusOf(invoiceA)).toBe('unpaid');
  expect(statusOf(invoiceB)).toBe('unpaid');
  // L7: durable reconciliation hold for the admin queue, idempotent on
  // webhook redelivery, resolvable by admin.
  const holds = database().query<{ id: string; amount: number; invoice_numbers: string; status: string }, []>(
    "SELECT id, amount, invoice_numbers, status FROM payment_reconciliation_holds WHERE external_id = 'sepay-multi-1'",
  ).all();
  expect(holds).toHaveLength(1);
  expect(holds[0].amount).toBe(98_000);
  expect(JSON.parse(holds[0].invoice_numbers)).toEqual(
    expect.arrayContaining(['MICA-20261226-AAAA11', 'MICA-20261226-BBBB22']));
  const again = payments.processSepayWebhook({
    id: 'sepay-multi-1', transferType: 'in', transferAmount: 98_000,
    accountNumber: '1234567890',
    content: 'MICA-20261226-AAAA11 MICA-20261226-BBBB22',
  });
  expect(again.ignored).toBe('multiple_invoices');
  expect(database().query<{ n: number }, []>(
    "SELECT COUNT(*) AS n FROM payment_reconciliation_holds WHERE external_id = 'sepay-multi-1'",
  ).get()!.n).toBe(1);
});

test('#26 crypto reservation reuses provider invoice and blocks other pending', () => {
  const now = Date.now();
  const { orderId } = seedOrderService({ status: 'active', expiresAt: now + 10 * DAY });
  const invoiceId = seedInvoice(orderId);
  const first = shop.reserveGatewayPayment(invoiceId, customerId, 'crypto');
  expect(first.existing).toBeNull();
  expect(() => shop.reserveGatewayPayment(invoiceId, customerId, 'crypto'))
    .toThrow(/already pending/);
  shop.completeGatewayReservation(first.reference, 'NOWPAY-123', {
    gateway: 'nowpayments', providerInvoiceId: '123', invoiceUrl: 'https://nowpayments.example/invoice/123',
  });
  const second = shop.reserveGatewayPayment(invoiceId, customerId, 'crypto');
  expect(second.existing?.invoiceUrl).toBe('https://nowpayments.example/invoice/123');
  shop.releaseGatewayReservation(second.reference);
  const third = shop.reserveGatewayPayment(invoiceId, customerId, 'crypto');
  expect(third.existing).toBeNull();
  shop.releaseGatewayReservation(third.reference);
});

test('#34 concurrent same-username registration returns null, not a 500', async () => {
  const [a, b] = await Promise.all([
    createAccount('race-a@example.test', 'Correct-Horse-42!', 'customer', 'Race A', 'raceuser'),
    createAccount('race-b@example.test', 'Correct-Horse-42!', 'customer', 'Race B', 'RaceUser'),
  ]);
  expect([a, b].filter(Boolean)).toHaveLength(1);
});

test('M10 domains: competing pending claims, first verified wins, sensitive ports, routable list', async () => {
  const now = Date.now();
  const otherId = Number(database().query(
    "INSERT INTO accounts (email, password_hash, role, full_name) VALUES ('domain-other@example.test', 'test', 'customer', 'Other')",
  ).run().lastInsertRowid);
  const mine = seedOrderService({ status: 'active', expiresAt: now + 10 * DAY, panelType: 'web' });
  const theirs = seedOrderService({ status: 'active', expiresAt: now + 10 * DAY, accountId: otherId, panelType: 'web' });
  // Sensitive / system ports rejected.
  for (const targetPort of [22, 2375, 3306, 9710, 8006, 53]) {
    expect(() => shop.addServiceDomain({
      accountId: customerId, serviceId: mine.serviceId, domain: `port${targetPort}.myserver.gg`, targetPort,
    })).toThrow(/không được phép/);
  }
  // Both can hold pending claims for the same domain.
  const claimA = shop.addServiceDomain({
    accountId: customerId, serviceId: mine.serviceId, domain: 'race.myserver.gg', targetPort: 8080,
  });
  const claimB = shop.addServiceDomain({
    accountId: otherId, serviceId: theirs.serviceId, domain: 'race.myserver.gg', targetPort: 8080,
  });
  expect(claimA.verification_status).toBe('pending');
  expect(claimB.verification_status).toBe('pending');
  expect(shop.listRoutableServiceDomains().some((d) => d.domain === 'race.myserver.gg')).toBe(false);
  // First verified wins; the competing pending claim is removed.
  const verified = await shop.verifyServiceDomain(
    { id: claimB.id, accountId: otherId },
    async () => [[claimB.verification_token!]],
  );
  expect(verified.verification_status).toBe('verified');
  expect(shop.listServiceDomains(customerId).some((d) => d.id === claimA.id)).toBe(false);
  expect(shop.listRoutableServiceDomains().some((d) => d.id === claimB.id)).toBe(true);
  expect(() => shop.addServiceDomain({
    accountId: customerId, serviceId: mine.serviceId, domain: 'race.myserver.gg', targetPort: 8080,
  })).toThrow(/đã được xác minh/);
  // Verify rate limit: 20/hour per account+domain.
  const limited = shop.addServiceDomain({
    accountId: customerId, serviceId: mine.serviceId, domain: 'limited.myserver.gg', targetPort: 80,
  });
  for (let i = 0; i < 20; i += 1) {
    await expect(shop.verifyServiceDomain(
      { id: limited.id, accountId: customerId }, async () => [['wrong']],
    )).rejects.toThrow();
  }
  await expect(shop.verifyServiceDomain(
    { id: limited.id, accountId: customerId }, async () => [[limited.verification_token!]],
  )).rejects.toThrow(/quá nhiều lần/);
});

test('L8 bughunt7: renew never silently cancels different-term open invoice', () => {
  const now = Date.now();
  const { serviceId } = seedOrderService({ status: 'active', expiresAt: now + 10 * DAY });
  const first = shop.createManualRenewalInvoice(serviceId, customerId, 1);
  expect(first.created).toBe(true);
  /* Same term replays the open invoice (quick-renew dedupe). */
  const again = shop.createManualRenewalInvoice(serviceId, customerId, 1);
  expect(again).toMatchObject({ id: first.id, created: false });
  /* Different term must not cancel the issued invoice/QR. */
  expect(() => shop.createManualRenewalInvoice(serviceId, customerId, 12))
    .toThrow('renewal invoice exists different term');
  const row = database().query<{ status: string }, [string]>(
    'SELECT status FROM invoices WHERE id = ?',
  ).get(first.id);
  expect(row?.status).toBe('unpaid');
});
