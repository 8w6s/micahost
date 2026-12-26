import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * Bughunt26 — launch / interest / precommit gate / session rehearsal
 * surfaces. "Sales open" must mean a container node (docker/mica-agent,
 * not proxmox) plus a genuinely orderable plan (not a template, priced,
 * located, with a provision image); banned demand must not move the
 * first-node gate or draw notifications; a 3h session rental must not
 * masquerade as owning the monthly plan; expired waitlist holds are
 * not commitment; launch readiness must not count enabled templates
 * as published or blank-location nodes as covering a location; the
 * session catalog must survive/order-gate broken legacy rows.
 */

const dir = mkdtempSync(join(tmpdir(), 'micahost-hunt26-'));
process.env.MICAHOST_DB = join(dir, 'hunt26.sqlite');
const accounts = await import('./accounts');
const pub = await import('./publish');
const launch = await import('./launch-readiness');
const sessions = await import('./session-rental');
let db = accounts.database();

const IMG = 'example/factorio:2.0.0';
const prov = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ eggId: 'factorio', dockerImage: IMG, ...extra });

let alice = 0; let bob = 0; let carol = 0; let dave = 0;
let erin = 0; let frank = 0; let banned = 0;

function insertAccount(email: string, bannedAt: number | null = null) {
  return Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, balance, banned_at) VALUES (?, 'test', 'customer', 0, ?)",
  ).run(email, bannedAt).lastInsertRowid);
}

function insertProduct(id: string, opts: {
  price?: number | null; ram?: string; enabled?: number; template?: number;
  locations?: string[]; provision?: string;
} = {}) {
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations,
     enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', 'game', ?, '2 vCPU', ?, '40 GB NVMe', 'Hunt26', ?, ?, ?, ?, ?, ?)`)
    .run(id, `Gói ${id}`, opts.ram ?? '4 GB',
      opts.price === undefined ? 95_000 : opts.price,
      JSON.stringify(opts.locations ?? ['Singapore, SG']),
      opts.enabled ?? 1, opts.template ?? 0, opts.provision ?? prov(), Date.now());
}

function insertNode(id: string, driver: string, location = '') {
  const now = Date.now();
  db.query(`INSERT INTO infra_nodes
    (id, name, driver, endpoint, location, ram_gb, enabled, created_at, updated_at)
    VALUES (?, ?, ?, 'http://127.0.0.1:9', ?, 32, 1, ?, ?)`)
    .run(id, `Node ${id}`, driver, location, now, now);
}

function insertSessionService(accountId: number, productId: string) {
  const now = Date.now();
  const orderId = randomUUID();
  const serviceId = randomUUID();
  db.query(`INSERT INTO orders
    (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk,
     term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, ?, 'hosting', 'game', 'Singapore, SG', '2 vCPU', '4 GB', '40 GB', 1, 95000, 8000, 'active', ?)`)
    .run(orderId, accountId, productId, `Gói ${productId}`, now);
  db.query(`INSERT INTO services
    (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk,
     status, created_at, expires_at)
    VALUES (?, ?, ?, ?, 'hosting', 'game', 'Singapore, SG', '2 vCPU', '4 GB', '40 GB', 'active', ?, ?)`)
    .run(serviceId, orderId, accountId, `Gói ${productId}`, now, now + 3 * 3_600_000);
  sessions.ensureSessionRentalTables();
  db.query(`INSERT INTO rental_sessions
    (id, host_account_id, product_id, product_name, cpu, ram, disk, location,
     duration_hours, split_count, monthly_price, total_amount, status, invite_code,
     service_id, order_id, collect_deadline_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, '2 vCPU', '4 GB', '40 GB', 'Singapore, SG', 3, 1, 95000, 8000,
     'active', ?, ?, ?, ?, ?, ?)`)
    .run(randomUUID(), accountId, productId, `Gói ${productId}`,
      `H26${randomUUID().slice(0, 5).toUpperCase()}`, serviceId, orderId, now, now, now);
}

beforeAll(() => {
  accounts.closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'hunt26b.sqlite');
  db = accounts.database();
  alice = insertAccount('alice@hunt26.test');
  bob = insertAccount('bob@hunt26.test');
  carol = insertAccount('carol@hunt26.test');
  dave = insertAccount('dave@hunt26.test');
  erin = insertAccount('erin@hunt26.test');
  frank = insertAccount('frank@hunt26.test');
  banned = insertAccount('banned@hunt26.test', Date.now());
  insertProduct('h26-open');
  insertProduct('h26-template', { template: 1 });
  insertProduct('h26-noloc', { locations: [] });
  insertProduct('h26-noimg', { provision: JSON.stringify({ eggId: 'factorio' }) });
  insertProduct('h26-badram', { ram: '—' });
  insertProduct('h26-draft', { enabled: 0, template: 1 });
  insertProduct('h26-banned-wait', { price: 77_000 });
}, 60_000);

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

test('proxmox-only node is not sales-open: interest still registers, nothing notifies', async () => {
  pub.registerInterest(alice, 'h26-draft', 'monthly');
  pub.registerInterest(bob, 'h26-open', 'monthly');
  insertNode('h26-proxmox', 'proxmox', 'Singapore, SG');
  expect(pub.hasEnabledInfraNode()).toBe(false);
  // Enabled plan + proxmox node cannot provision game/code containers,
  // so interest must not be turned away as "already on sale".
  expect(pub.registerInterest(carol, 'h26-open', 'monthly').status).toBe('active');
  const sent: string[] = [];
  const notified = await pub.notifyInterestIfSalesOpen({
    notifier: async (e) => { sent.push(e.id); return true; },
  });
  expect(notified).toHaveLength(0);
  expect(sent).toHaveLength(0);
  // Waitlist slot claims also need a container node behind them.
  const now = Date.now();
  db.query(`INSERT INTO plan_waitlist
    (id, account_id, product_id, product_name, ram_gb, status, created_at, updated_at)
    VALUES (?, ?, 'h26-open', 'Gói h26-open', 4, 'waiting', ?, ?)`)
    .run(randomUUID(), alice, now, now);
  expect(await pub.notifyWaitlistIfSlotFree({
    notifier: async () => true,
  })).toHaveLength(0);
  expect(db.query<{ status: string }, []>(
    "SELECT status FROM plan_waitlist WHERE account_id = " + alice,
  ).get()?.status).toBe('waiting');
});

test('enabled template / no-location / no-image plans are not sales-open', async () => {
  insertNode('h26-agent', 'mica-agent', '');
  expect(pub.hasEnabledInfraNode()).toBe(true);
  // createOrder rejects all three, so interest registration stays open
  // and the launch notify must not mail "now on sale" for them.
  pub.registerInterest(dave, 'h26-template', 'monthly');
  pub.registerInterest(dave, 'h26-noloc', 'monthly');
  pub.registerInterest(dave, 'h26-noimg', 'monthly');
  const notified = await pub.notifyInterestIfSalesOpen({
    notifier: async () => true,
  });
  expect(notified.map((e) => e.product_id).sort()).toEqual(['h26-open', 'h26-open']);
  // Waitlist cannot collect holds for unorderable plans either.
  expect(() => pub.joinWaitlist(erin, 'h26-template')).toThrow();
  expect(() => pub.joinWaitlist(erin, 'h26-noloc')).toThrow();
  expect(() => pub.joinWaitlist(erin, 'h26-noimg')).toThrow();
});

test('banned accounts: no new interest/waitlist, excluded from gate and notify', async () => {
  expect(() => pub.registerInterest(banned, 'h26-draft', 'monthly')).toThrow();
  expect(() => pub.joinWaitlist(banned, 'h26-open')).toThrow();
  const now = Date.now();
  db.query(`INSERT INTO plan_interest
    (id, account_id, product_id, product_name, panel_type, billing_type, status, created_at, updated_at)
    VALUES (?, ?, 'h26-open', 'Gói h26-open', 'game', 'monthly', 'active', ?, ?)`)
    .run(randomUUID(), banned, now, now);
  db.query(`INSERT INTO plan_waitlist
    (id, account_id, product_id, product_name, ram_gb, status, created_at, updated_at)
    VALUES (?, ?, 'h26-banned-wait', 'Gói h26-banned-wait', 4, 'waiting', ?, ?)`)
    .run(randomUUID(), banned, now, now);
  const notified = await pub.notifyInterestIfSalesOpen({
    notifier: async () => true,
  });
  expect(notified.some((e) => e.account_id === banned)).toBe(false);
});

test('session rental does not own the monthly plan; expired hold is not commitment', () => {
  insertSessionService(erin, 'h26-draft');
  insertSessionService(alice, 'h26-open');
  // Erin only rented a 3h session on the draft plan: monthly interest
  // is exactly the demand the gate exists to collect.
  expect(pub.registerInterest(erin, 'h26-draft', 'monthly').status).toBe('active');
  // Frank's waitlist hold expired: not committed, and it must not
  // suppress his interest demand either.
  const now = Date.now();
  db.query(`INSERT INTO plan_waitlist
    (id, account_id, product_id, product_name, ram_gb, status, notified_at, hold_until, created_at, updated_at)
    VALUES (?, ?, 'h26-open', 'Gói h26-open', 4, 'notified', ?, ?, ?, ?)`)
    .run(randomUUID(), frank, now - 72 * 3_600_000, now - 24 * 3_600_000, now - 72 * 3_600_000, now);
  db.query(`INSERT INTO plan_interest
    (id, account_id, product_id, product_name, panel_type, billing_type, status, created_at, updated_at)
    VALUES (?, ?, 'h26-open', 'Gói h26-open', 'game', 'monthly', 'active', ?, ?)`)
    .run(randomUUID(), frank, now, now);

  const gate = pub.precommitGateState(now);
  // Waitlist committed: only Alice (waiting, session service does not
  // dedupe her monthly demand). Banned 77k and Frank's expired hold out.
  expect(gate.waitlistMonthlyVnd).toBe(95_000);
  expect(gate.waitlistEntryCount).toBe(1);
  // Interest: alice draft + bob/carol open (notified) + dave x3
  // unorderable + erin draft + frank open = 8 x 95k. Banned excluded.
  expect(gate.interestMonthlyVnd).toBe(8 * 95_000);
  expect(gate.interestEntryCount).toBe(8);
});

test('launch: enabled template is not published; blank node location covers nothing', () => {
  let snapshot = launch.collectLaunchSnapshot({});
  // Only h26-open + h26-banned-wait are genuinely published;
  // template/noloc/noimg/badram rows must not count.
  expect(snapshot.gameLine.published).toBe(2);
  expect(snapshot.nodeCoverageOk).toBe(false);
  db.query("UPDATE infra_nodes SET location = 'singapore, sg' WHERE id = 'h26-agent'").run();
  snapshot = launch.collectLaunchSnapshot({});
  expect(snapshot.nodeCoverageOk).toBe(true);
});

test('session catalog: broken legacy rows neither 500 the list nor sell', () => {
  const ids = sessions.listSessionProducts().map((p) => p.id);
  expect(ids).toContain('h26-open');
  expect(ids).not.toContain('h26-noloc');
  expect(ids).not.toContain('h26-noimg');
  expect(ids).not.toContain('h26-badram');
  for (const productId of ['h26-noloc', 'h26-noimg', 'h26-badram']) {
    expect(() => sessions.createRentalSession({
      hostAccountId: alice, productId, durationHours: 3, splitCount: 2,
    })).toThrow('product unavailable');
    expect(() => sessions.buySessionBundle({
      accountId: alice, productId, sessionHours: 3, sessions: 5,
    })).toThrow('product unavailable');
  }
});
