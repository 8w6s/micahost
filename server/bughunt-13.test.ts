/// <reference path="../src/env.d.ts" />
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/** Bughunt13 regression tests (money / cap / authZ / scheduler fairness). */
const dir = mkdtempSync(join(tmpdir(), 'micahost-bughunt13-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const sleep = await import('./shop/sleep');
type SleepDeps = import('./shop/sleep').SleepDeps;
const publish = await import('./publish');
const session = await import('./session-rental');
let db = accounts.database();
const DAY = 86_400_000;
const now = Date.now();
const location = shop.listLocations()[0];

let customerId = 0;
let staffId = 0;
let nodeId = '';

function insertAccount(email: string, role = 'customer', staffRoleId: string | null = null, balance = 1_000_000) {
  return Number(db.query(
    'INSERT INTO accounts (email, password_hash, role, staff_role_id, balance) VALUES (?, ?, ?, ?, ?)',
  ).run(email, 'test', role, staffRoleId, balance).lastInsertRowid);
}
const balanceOf = (id: number) => db.query<{ balance: number }, [number]>(
  'SELECT balance FROM accounts WHERE id = ?').get(id)!.balance;

function seedProduct(id: string, panel: string, price: number, config: unknown = null, ram = '4 GB') {
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at, provision_config)
    VALUES (?, 'hosting', ?, ?, '2 vCPU', ?, '20 GB', '-', ?, ?, 1, 0, 0, ?)
    ON CONFLICT(id) DO UPDATE SET monthly_price = excluded.monthly_price,
      provision_config = excluded.provision_config, locations = excluded.locations, enabled = 1`)
    .run(id, panel, id, ram, price, JSON.stringify([location]),
      config === null ? null : typeof config === 'string' ? config : JSON.stringify(config));
}

let seedSeq = 0;
function seedService(opts: {
  accountId?: number; productId?: string; panel?: string; price?: number;
  status?: string; expiresAt?: number; ram?: string; statusNote?: string;
} = {}) {
  seedSeq += 1;
  const oid = randomUUID(); const sid = randomUUID();
  const acct = opts.accountId ?? customerId;
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, 'Svc', 'hosting', ?, ?, '2 vCPU', ?, '20 GB', 1, ?, ?, 'active', ?)`)
    .run(oid, acct, opts.productId ?? 'bh13-game', opts.panel ?? 'game', location,
      opts.ram ?? '4 GB', opts.price ?? 95_000, opts.price ?? 95_000, now - 40 * DAY);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, status_note, created_at, expires_at, docker_container_id, infra_node_id, ip_address)
    VALUES (?, ?, ?, 'Svc', 'hosting', ?, ?, '2 vCPU', ?, '20 GB', ?, ?, ?, ?, ?, ?, '127.0.0.1')`)
    .run(sid, oid, acct, opts.panel ?? 'game', location, opts.ram ?? '4 GB',
      opts.status ?? 'active', opts.statusNote ?? null, now - 40 * DAY,
      opts.expiresAt ?? now + 30 * DAY, `ctr-x-${seedSeq}`, nodeId);
  return { oid, sid };
}

beforeAll(() => {
  accounts.closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'bh13.sqlite');
  db = accounts.database();
  db.run('PRAGMA synchronous = OFF'); // test speed only (505-row fairness seeds)
  shop.seedCatalog();
  shop.savePaymentSettings({
    bank_name: 'Test Bank', bank_bin: '', account_number: '1234567890',
    account_name: 'Test', note: '',
  });
  customerId = insertAccount('cust13@test.local');
  db.query("INSERT OR IGNORE INTO staff_roles (id, name, permissions_mask, created_at, updated_at) VALUES ('bh13-bit2', 'Bit2', '4', ?, ?)")
    .run(now, now);
  staffId = insertAccount('staff13@test.local', 'admin', 'bh13-bit2', 0);
  nodeId = randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, enabled, created_at, updated_at)
    VALUES (?, 'test-node', 'docker', 'unix:///tmp/docker.sock', 1, 0, 0)`).run(nodeId);
  seedProduct('bh13-game', 'game', 95_000, { dockerImage: 'example/mc:1' });
  seedProduct('bh13-pbp', 'game', 95_000, { dockerImage: 'example/mc:1', billingType: 'pay_by_play' });
  seedProduct('bh13-code-free', 'code', 0,
    '{"codeTier": "free", "codeEggId": "discord-bot-node", "dockerImage": "example/bot:1"}', '256 MB');
  sleep.ensureSleepSchema(db);
  session.ensureSessionRentalTables();
});
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

test('M1: renewal invoices refused for pay-by-play and session services; paid one credits wallet', () => {
  const pbp = seedService({ expiresAt: now - 10 * DAY });
  db.query(`INSERT INTO service_sleep_settings (service_id, enabled, billing_type, state, updated_at)
    VALUES (?, 1, 'pay_by_play', 'sleeping', ?)`).run(pbp.sid, now);
  expect(() => shop.createExpiredRenewalInvoice(pbp.sid, customerId)).toThrow(/giờ chơi/);
  expect(() => shop.createManualRenewalInvoice(pbp.sid, customerId, 1)).toThrow(/giờ chơi/);
  expect(() => shop.setServiceAutoRenewal(pbp.sid, customerId, true)).toThrow(/giờ chơi/);

  const ses = seedService({ expiresAt: now - 2 * DAY, status: 'suspended' });
  db.query(`INSERT INTO rental_sessions (id, host_account_id, product_id, product_name, cpu, ram, disk, location, duration_hours, split_count, monthly_price, total_amount, status, invite_code, collect_deadline_at, created_at, updated_at, service_id, order_id, ends_at)
    VALUES (?, ?, 'bh13-game', 'Svc', '2 vCPU', '4 GB', '20 GB', ?, 3, 4, 95000, 8000, 'ended', ?, ?, ?, ?, ?, ?, ?)`)
    .run(randomUUID(), customerId, location, `BH13${randomUUID().slice(0, 4).toUpperCase()}`,
      now - 3 * DAY, now - 3 * DAY, now - 2 * DAY, ses.sid, ses.oid, now - 2 * DAY);
  expect(() => shop.createExpiredRenewalInvoice(ses.sid, customerId)).toThrow(/buổi chơi/);
  expect(() => shop.createManualRenewalInvoice(ses.sid, customerId, 1)).toThrow(/buổi chơi/);

  // A pre-existing payable renewal invoice, when paid, credits the wallet
  // instead of extending the pay-by-play service.
  const invId = randomUUID();
  db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, due_at, period_start, period_end)
    VALUES (?, ?, ?, 'MICA-BH13-M1', 95000, 'unpaid', ?, ?, ?)`)
    .run(invId, pbp.oid, customerId, now + DAY, now, now + 30 * DAY);
  const before = balanceOf(customerId);
  const outcome = shop.payInvoiceWithBalance(invId, customerId);
  expect(balanceOf(customerId)).toBe(before); // debited then credited back
  expect(outcome.isRenewal).toBe(false);
  const svc = db.query<{ expires_at: number }, [string]>(
    'SELECT expires_at FROM services WHERE id = ?').get(pbp.sid)!;
  expect(svc.expires_at).toBeLessThan(now);
});

test('M2: pay-by-play checkout is a 1-month deposit credited to wallet, auto-converted', () => {
  const acct = insertAccount('pbp13@test.local', 'customer', null, 200_000);
  expect(() => shop.createOrder(acct, 'bh13-pbp', location, 12)).toThrow(/pay-by-play/);
  const order = shop.createOrder(acct, 'bh13-pbp', location, 1);
  expect(order.amount).toBe(95_000);
  const outcome = shop.payInvoiceWithBalance(order.invoiceId, acct);
  // Wallet: 200k - 95k deposit + 95k credited back = unchanged.
  expect(balanceOf(acct)).toBe(200_000);
  expect(outcome.balanceAfter).toBe(200_000);
  const svc = db.query<{ id: string }, [string]>(
    'SELECT id FROM services WHERE order_id = ?').get(order.orderId)!;
  const settings = db.query<{ enabled: number; billing_type: string; state: string }, [string]>(
    'SELECT enabled, billing_type, state FROM service_sleep_settings WHERE service_id = ?').get(svc.id)!;
  expect(settings).toEqual({ enabled: 1, billing_type: 'pay_by_play', state: 'sleeping' });
  expect(shop.isPayByPlayService(svc.id)).toBe(true);
});

test('M3: promo coupons survive session rental and free code tier', () => {
  const acct = insertAccount('promo13@test.local');
  shop.seedPromoCoupons(db);
  db.query("UPDATE coupons SET enabled = 1 WHERE code IN ('THANGDAU25', 'CODEMINI50')").run();
  const ses = seedService({ accountId: acct });
  db.query(`INSERT INTO rental_sessions (id, host_account_id, product_id, product_name, cpu, ram, disk, location, duration_hours, split_count, monthly_price, total_amount, status, invite_code, collect_deadline_at, created_at, updated_at, service_id, order_id, ends_at)
    VALUES (?, ?, 'bh13-game', 'Svc', '2 vCPU', '4 GB', '20 GB', ?, 3, 4, 95000, 8000, 'ended', ?, ?, ?, ?, ?, ?, ?)`)
    .run(randomUUID(), acct, location, `BH13P${randomUUID().slice(0, 3).toUpperCase()}`,
      now - DAY, now - DAY, now, ses.sid, ses.oid, now);
  seedService({ accountId: acct, panel: 'code', price: 0, productId: 'bh13-code-free' });
  seedProduct('bh13-code-mini', 'code', 9_000, { codeTier: 'mini', codeEggId: 'discord-bot-node', dockerImage: 'example/bot:1' }, '512 MB');
  const game = shop.evaluateCoupon('THANGDAU25', 95_000, 'game',
    { accountId: acct, termMonths: 1, productId: 'bh13-game', monthlyPriceVnd: 95_000 });
  expect(game.valid).toBe(true);
  const mini = shop.evaluateCoupon('CODEMINI50', 9_000, 'code',
    { accountId: acct, termMonths: 1, productId: 'bh13-code-mini', monthlyPriceVnd: 9_000 });
  expect(mini.valid).toBe(true);
  // L3: promo base is list monthly, not term-discounted monthly.
  const term = shop.evaluateCoupon('THANGDAU25', 270_750, 'game',
    { accountId: acct, termMonths: 3, productId: 'bh13-game', monthlyPriceVnd: 95_000 });
  expect(term.valid && term.discountAmount).toBe(23_750);
  // A real prior monthly order still consumes it.
  seedService({ accountId: acct });
  expect(shop.evaluateCoupon('THANGDAU25', 95_000, 'game',
    { accountId: acct, termMonths: 1, productId: 'bh13-game' }).valid).toBe(false);
});

test('M4: cap window uses period_start in status (matches charging)', () => {
  const { sid } = seedService({});
  db.query(`INSERT INTO service_sleep_settings (service_id, enabled, billing_type, state, spending_cap_vnd, last_sleep_at, updated_at)
    VALUES (?, 1, 'pay_by_play', 'sleeping', 5000, ?, ?)`).run(sid, now - 40 * DAY, now);
  db.query(`INSERT INTO service_usage_ledger (id, service_id, account_id, period_start, period_end, awake_seconds, kind, amount_vnd, idempotency_key, note, created_at)
    VALUES (?, ?, ?, ?, ?, 0, 'disk', 5000, ?, 'disk old', ?)`)
    .run(randomUUID(), sid, customerId, now - 40 * DAY, now - 39 * DAY, `disk:${sid}:x:0`, now);
  const st = sleep.getSleepStatus(sid, now)!;
  expect(st.disk30dCostVnd).toBe(0);
  expect(st.capReached).toBe(false);
});

test('M5: restart resets stale presence; server idle-sleeps', async () => {
  const { sid } = seedService({});
  db.query(`INSERT INTO service_sleep_settings
    (service_id, enabled, billing_type, state, idle_minutes, awake_since_at, last_activity_at, last_players, last_log_scan_at, updated_at)
    VALUES (?, 1, 'monthly', 'awake', 15, ?, ?, 3, ?, ?)`)
    .run(sid, now - 60 * 60_000, now - 60 * 60_000, now - 50 * 60_000, now);
  const deps: SleepDeps = {
    inspect: async () => ({
      id: 'ctr-x', name: 'ctr-x', state: 'running' as never, statusText: 'running',
      startedAt: new Date(now - 5 * 60_000).toISOString(), image: 't', ipAddress: '',
      cpuPercent: 1, memoryUsedBytes: 0, memoryLimitBytes: 0,
      netRxBytes: 0, netTxBytes: 0, hostPort: 25565, containerPort: 25565,
    }),
    power: async () => {},
    logs: async () => '',
    queryPlayers: async () => null,
    sendCommand: async () => {},
    notify: () => {},
  };
  await sleep.runSleepTick(now, deps);
  const st = sleep.getSleepStatus(sid, now)!;
  expect(st.players ?? 0).toBe(0);
  expect(st.state).toBe('sleeping');
});

test('M6: limited staff cannot mutate suspended service; sleep GET redacts wake link/balance', async () => {
  const { sid } = seedService({ status: 'suspended', statusNote: 'Tạm ngưng do lạm dụng' });
  db.query(`INSERT INTO service_sleep_settings (service_id, enabled, billing_type, state, updated_at)
    VALUES (?, 1, 'monthly', 'sleeping', ?)`).run(sid, now);
  const panel = await import('../src/pages/api/panel/[id]/[action]');
  const cookies = { get: () => undefined, set: () => {} };
  const post = await panel.POST({
    locals: { account: { id: staffId, role: 'admin' } },
    params: { id: sid, action: 'power' },
    cookies,
    request: new Request(`http://localhost/api/panel/${sid}/power`, {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: JSON.stringify({ signal: 'start' }),
    }),
  } as never);
  expect(post.status).toBe(423);
  const get = await panel.GET({
    locals: { account: { id: staffId, role: 'admin' } },
    params: { id: sid, action: 'sleep' },
    cookies,
    request: new Request(`http://localhost/api/panel/${sid}/sleep`),
  } as never);
  expect(get.status).toBe(200);
  const body = await get.json() as { sleep: { wakeLinkPath: string | null; balanceVnd: number } };
  expect(body.sleep.wakeLinkPath).toBeNull();
  expect(body.sleep.balanceVnd).toBe(0);
});

test('M7: expired free code tier upgrades in place, workspace kept', () => {
  seedProduct('bh13-code-free', 'code', 0,
    '{"codeTier": "free", "codeEggId": "discord-bot-node", "dockerImage": "example/bot:1"}', '256 MB');
  seedProduct('bh13-code-mini2', 'code', 9_000,
    { codeTier: 'mini', codeEggId: 'discord-bot-node', dockerImage: 'example/bot:1' }, '512 MB');
  const acct = insertAccount('free13@test.local', 'customer', null, 100_000);
  const free = seedService({
    accountId: acct, panel: 'code', price: 0, productId: 'bh13-code-free',
    status: 'suspended', expiresAt: now - DAY, ram: '256 MB',
    statusNote: 'Tự động tạm ngưng do quá hạn gia hạn',
  });
  expect(() => shop.createManualRenewalInvoice(free.sid, acct, 1)).toThrow(/Free/);
  const options = shop.listEligibleUpgradePlans(free.sid, acct);
  const mini = options.find((o) => o.productId === 'bh13-code-mini2');
  expect(mini).toBeTruthy();
  expect(mini!.proratedAmount).toBe(9_000);
  const invoice = shop.createPlanUpgradeInvoice(free.sid, acct, 'bh13-code-mini2');
  shop.payInvoiceWithBalance(invoice.id, acct);
  const svc = db.query<{ status: string; expires_at: number; ram: string }, [string]>(
    'SELECT status, expires_at, ram FROM services WHERE id = ?').get(free.sid)!;
  expect(svc.status).toBe('active');
  expect(svc.expires_at).toBeGreaterThan(now + 29 * DAY);
  expect(svc.ram).toBe('512 MB');
});

test('M8: free pool / sold RAM parse JSON properly (spaced config)', () => {
  seedProduct('bh13-code-free-spaced', 'code', 0, '{"codeTier": "free"}', '256 MB');
  const before = publish.freePoolUsage(db, now);
  seedService({ panel: 'code', price: 0, productId: 'bh13-code-free-spaced', ram: '256 MB' });
  const after = publish.freePoolUsage(db, now);
  expect(after.count).toBe(before.count + 1);
  seedProduct('bh13-pbp-spaced', 'game', 95_000, '{"billingType": "pay_by_play"}');
  const soldBefore = publish.soldMonthlyRam(db, now);
  seedService({ productId: 'bh13-pbp-spaced' });
  const soldAfter = publish.soldMonthlyRam(db, now);
  expect(soldAfter.gameRamGb).toBe(soldBefore.gameRamGb);
});

test('M9: sleep tick processes past the first 500; session sweep drains backlog', async () => {
  db.query('UPDATE service_sleep_settings SET enabled = 0').run();
  const ids: string[] = [];
  for (let i = 0; i < 505; i++) {
    const { sid } = seedService({ status: 'suspended', expiresAt: now - DAY });
    db.query(`INSERT INTO service_sleep_settings (service_id, enabled, state, updated_at)
      VALUES (?, 1, 'awake', ?)`).run(sid, now - 100_000 + i);
    ids.push(sid);
  }
  const deps: SleepDeps = {
    inspect: async () => { throw new Error('no node'); },
    power: async () => {},
    logs: async () => '',
    queryPlayers: async () => null,
    sendCommand: async () => {},
    notify: () => {},
  };
  const summary = await sleep.runSleepTick(now, deps);
  expect(summary.checked).toBeGreaterThanOrEqual(505);
  db.query('UPDATE service_sleep_settings SET enabled = 0').run();

  for (let i = 0; i < 505; i++) {
    db.query(`INSERT INTO rental_sessions (id, host_account_id, product_id, product_name, cpu, ram, disk, location, duration_hours, split_count, monthly_price, total_amount, status, invite_code, collect_deadline_at, created_at, updated_at)
      VALUES (?, ?, 'bh13-game', 'Svc', '2 vCPU', '4 GB', '20 GB', ?, 3, 4, 95000, 8000, 'collecting', ?, ?, ?, ?)`)
      .run(randomUUID(), customerId, location, `S${i}${randomUUID().slice(0, 6).toUpperCase()}`,
        now - 1000, now - DAY, now - DAY);
  }
  const swept = session.sweepRentalSessions(now);
  expect(swept.expired).toBeGreaterThanOrEqual(505);
});

test('L1: rejected sleep toggle does not persist cap/metering or finalize', async () => {
  const { sid } = seedService({});
  db.query(`INSERT INTO service_sleep_settings
    (service_id, enabled, billing_type, state, awake_since_at, charged_blocks, spending_cap_vnd, metering_minutes, updated_at)
    VALUES (?, 1, 'pay_by_play', 'awake', ?, 0, NULL, 15, ?)`)
    .run(sid, now - 10 * 60_000, now);
  const deps: SleepDeps = {
    inspect: async () => { throw new Error('x'); },
    power: async () => {}, logs: async () => '',
    queryPlayers: async () => null, sendCommand: async () => {}, notify: () => {},
  };
  const err = await sleep.setSleepSettings(sid, customerId,
    { enabled: false, spendingCapVnd: 123_000, meteringMinutes: 1 }, now, deps)
    .then(() => null, (e: Error) => e);
  expect(err).toBeTruthy();
  const row = db.query<{ spending_cap_vnd: number | null; metering_minutes: number; awake_since_at: number }, [string]>(
    'SELECT spending_cap_vnd, metering_minutes, awake_since_at FROM service_sleep_settings WHERE service_id = ?').get(sid)!;
  expect(row.spending_cap_vnd).toBeNull();
  expect(row.metering_minutes).toBe(15);
  expect(row.awake_since_at).toBe(now - 10 * 60_000);
  const ledgerCount = db.query<{ n: number }, [string]>(
    'SELECT COUNT(*) AS n FROM service_usage_ledger WHERE service_id = ?').get(sid)!.n;
  expect(ledgerCount).toBe(0);
});

test('L6: session extension refuses admin-suspended / terminated service', () => {
  const acct = insertAccount('ext13@test.local', 'customer', null, 100_000);
  const { sid, oid } = seedService({
    accountId: acct, status: 'suspended', statusNote: 'Tạm ngưng do lạm dụng',
    expiresAt: now + 2 * 3_600_000,
  });
  const sessionId = randomUUID();
  db.query(`INSERT INTO rental_sessions (id, host_account_id, product_id, product_name, cpu, ram, disk, location, duration_hours, split_count, monthly_price, total_amount, status, invite_code, collect_deadline_at, created_at, updated_at, service_id, order_id, ends_at, provisioned_at)
    VALUES (?, ?, 'bh13-game', 'Svc', '2 vCPU', '4 GB', '20 GB', ?, 3, 4, 95000, 8000, 'active', ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(sessionId, acct, location, `EXT${randomUUID().slice(0, 5).toUpperCase()}`,
      now, now - 3_600_000, now, sid, oid, now + 2 * 3_600_000, now - 3_600_000);
  db.query(`INSERT INTO rental_session_members (id, session_id, account_id, is_host, share_amount, status, paid_amount, joined_at)
    VALUES (?, ?, ?, 1, 2000, 'paid', 2000, ?)`).run(randomUUID(), sessionId, acct, now);
  const before = balanceOf(acct);
  expect(() => session.extendRentalSession(sessionId, acct, 1, now)).toThrow();
  expect(balanceOf(acct)).toBe(before);
  const svc = db.query<{ status: string }, [string]>(
    'SELECT status FROM services WHERE id = ?').get(sid)!;
  expect(svc.status).toBe('suspended');
});

test('L4: wallet payment blocked while gateway partial is outstanding', () => {
  const acct = insertAccount('partial13@test.local', 'customer', null, 500_000);
  const { oid } = seedService({ accountId: acct });
  const invId = randomUUID();
  db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, due_at, period_start, period_end)
    VALUES (?, ?, ?, 'MICA-BH13-L4', 95000, 'unpaid', ?, ?, ?)`)
    .run(invId, oid, acct, now + DAY, now, now + 30 * DAY);
  db.run(`CREATE TABLE IF NOT EXISTS gateway_payment_ledger (
    id TEXT PRIMARY KEY, provider TEXT NOT NULL, external_id TEXT NOT NULL,
    invoice_id TEXT NOT NULL, account_id INTEGER NOT NULL, amount_vnd INTEGER NOT NULL,
    disposition TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE (provider, external_id))`);
  db.query(`INSERT INTO gateway_payment_ledger (id, provider, external_id, invoice_id, account_id, amount_vnd, disposition, created_at)
    VALUES (?, 'sepay', ?, ?, ?, 10000, 'partial', ?)`)
    .run(randomUUID(), `bh13-${randomUUID()}`, invId, acct, now);
  expect(() => shop.payInvoiceWithBalance(invId, acct)).toThrow(/partial/);
  expect(balanceOf(acct)).toBe(500_000);
});

test('L8: login rate key canonical across email/username forms', () => {
  const acct = insertAccount('canon13@test.local');
  db.query("UPDATE accounts SET username = 'canon13' WHERE id = ?").run(acct);
  expect(accounts.loginRateKey('canon13@test.local')).toBe(`account:${acct}`);
  expect(accounts.loginRateKey('Canon13')).toBe(`account:${acct}`);
});
