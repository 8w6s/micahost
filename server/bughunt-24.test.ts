import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * Bughunt24: adversarial licensing surfaces after GSP rounds 1+2.
 * Legacy enabled plans / pre-existing invoices, sessions, bundles and
 * services for non-sellable games must not keep selling through paths
 * the licensing rounds did not touch: storefront orderable flag,
 * upgrade list, admin direct service, payment-time transition,
 * renewal issuance, session share/extend/redeem, pay-by-play
 * conversion, and the precommit gate waitlist leg.
 */
const dir = mkdtempSync(join(tmpdir(), 'micahost-hunt24-'));
process.env.MICAHOST_DB = join(dir, 'hunt24.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const pub = await import('./publish');
const sessions = await import('./session-rental');
const sleep = await import('./shop/sleep');
let db = accounts.database();

let adminId = 0;
let customerId = 0;
let customer2Id = 0;
const location = shop.listLocations()[0];
const PINNED = 'ghcr.io/parkervcp/yolks:debian@sha256:' + 'c'.repeat(64);
const now = Date.now();

function insertAccount(email: string, role = 'customer', balance = 2_000_000) {
  return Number(db.query(
    'INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, ?, ?, ?)',
  ).run(email, 'test', role, balance).lastInsertRowid);
}

function insertProduct(id: string, eggId: string, opts: {
  enabled?: number; price?: number; ram?: string;
} = {}) {
  const enabled = opts.enabled ?? 1;
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations,
     enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', 'game', ?, '2 vCPU', ?, '40 GB NVMe', 'Hunt24 test', ?, ?, ?, 0, ?, ?)`)
    .run(id, `Gói ${id}`, opts.ram ?? '4 GB', opts.price ?? 95_000,
      JSON.stringify([location]), enabled,
      JSON.stringify({ eggId, dockerImage: PINNED, startup: './server' }), now);
}

function insertOrder(productId: string, accountId: number, opts: {
  price?: number; status?: string; ram?: string;
} = {}) {
  const orderId = randomUUID();
  db.query(`INSERT INTO orders
    (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk,
     term_months, monthly_price, amount, status, billing_anchor_at, created_at)
    VALUES (?, ?, ?, ?, 'hosting', 'game', ?, '2 vCPU', ?, '40 GB NVMe', 1, ?, ?, ?, ?, ?)`)
    .run(orderId, accountId, productId, `Gói ${productId}`, location,
      opts.ram ?? '4 GB', opts.price ?? 95_000, opts.price ?? 95_000,
      opts.status ?? 'pending_payment', now - 86_400_000, now - 86_400_000);
  return orderId;
}

function insertInvoice(orderId: string, accountId: number, opts: {
  amount?: number; type?: string; upgradeTarget?: string; periodStart?: number;
} = {}) {
  const invoiceId = randomUUID();
  const start = opts.periodStart ?? now;
  db.query(`INSERT INTO invoices
    (id, order_id, account_id, number, amount, status, invoice_type, term_months,
     upgrade_target_product_id, upgrade_target_monthly_price, due_at, period_start, period_end)
    VALUES (?, ?, ?, ?, ?, 'unpaid', ?, 1, ?, ?, ?, ?, ?)`)
    .run(invoiceId, orderId, accountId,
      `MICA-TEST-${invoiceId.slice(0, 6).toUpperCase()}`,
      opts.amount ?? 95_000, opts.type ?? 'service',
      opts.upgradeTarget ?? null, opts.upgradeTarget ? 169_000 : null,
      now + 86_400_000, start, start + 30 * 86_400_000);
  return invoiceId;
}

function insertService(orderId: string, accountId: number, productId: string, opts: {
  expiresAt?: number; ram?: string; docker?: boolean;
} = {}) {
  const serviceId = randomUUID();
  db.query(`INSERT INTO services
    (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk,
     status, created_at, expires_at, docker_container_id, infra_node_id)
    VALUES (?, ?, ?, ?, 'hosting', 'game', ?, '2 vCPU', ?, '40 GB NVMe', 'active', ?, ?, ?, ?)`)
    .run(serviceId, orderId, accountId, `Gói ${productId}`, location,
      opts.ram ?? '4 GB', now - 86_400_000, opts.expiresAt ?? now + 20 * 86_400_000,
      opts.docker ? 'container-1' : null, opts.docker ? 'node-1' : null);
  return serviceId;
}

const balanceOf = (accountId: number) => db.query<{ balance: number }, [number]>(
  'SELECT balance FROM accounts WHERE id = ?').get(accountId)!.balance;

beforeAll(() => {
  accounts.closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'hunt24b.sqlite');
  db = accounts.database();
  shop.seedCatalog();
  adminId = insertAccount('admin@hunt24.test', 'admin');
  customerId = insertAccount('khach@hunt24.test');
  customer2Id = insertAccount('khach2@hunt24.test');
  insertProduct('h24-valheim', 'valheim');
  insertProduct('h24-factorio', 'factorio');
  insertProduct('h24-factorio-big', 'factorio', { price: 169_000, ram: '8 GB' });
  insertProduct('h24-valheim-big', 'valheim', { price: 169_000, ram: '8 GB' });
  // Huge quota so payment-time tests isolate licensing, not quota-block
  // wallet credits.
  db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(pub.PUBLISH_CONFIG_KEY, JSON.stringify({
      nodeRamGb: 1024, hostReserveRamGb: 4, quotaPercent: 100,
      waitlistHoldHours: 48, waitlistNotifyMode: 'auto', freePoolPercentOfNode: 5,
    }), now);
}, 60_000);

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

test('storefront: legacy enabled non-sellable plan is not orderable anywhere', () => {
  const catalog = shop.listCatalogProducts(true);
  const valheim = catalog.find((p) => p.id === 'h24-valheim')!;
  const factorio = catalog.find((p) => p.id === 'h24-factorio')!;
  // Home/order/services/status/coupon all gate on isCatalogProductOrderable.
  expect(shop.isCatalogProductOrderable(valheim)).toBe(false);
  expect(shop.isCatalogProductOrderable(factorio)).toBe(true);
});

test('upgrade: non-sellable target is not offered and cannot be invoiced', () => {
  const orderId = insertOrder('h24-factorio', customerId, { status: 'active' });
  const serviceId = insertService(orderId, customerId, 'h24-factorio');
  const options = shop.listEligibleUpgradePlans(serviceId, customerId);
  expect(options.map((o) => o.productId)).toContain('h24-factorio-big');
  expect(options.map((o) => o.productId)).not.toContain('h24-valheim-big');
  expect(() => shop.createPlanUpgradeInvoice(serviceId, customerId, 'h24-valheim-big'))
    .toThrow();
});

test('admin direct service: no admin override for licensing hold', () => {
  for (const billingMode of ['paid_free', 'unpaid_invoice'] as const) {
    expect(() => shop.adminCreateDirectService({
      accountId: customerId, productId: 'h24-valheim', location,
      termMonths: 1, billingMode, provisionMode: 'pending',
    }, adminId)).toThrow(/giấy phép|licensing/i);
  }
  const services = db.query<{ n: number }, []>(
    "SELECT COUNT(*) AS n FROM orders WHERE product_id = 'h24-valheim'").get()!.n;
  expect(services).toBe(0);
});

test('payment time: pre-existing unpaid invoice for held game credits wallet, creates no service', () => {
  const orderId = insertOrder('h24-valheim', customerId);
  const invoiceId = insertInvoice(orderId, customerId);
  const before = balanceOf(customerId);
  const outcome = shop.applyInvoicePaidTransition(db, {
    invoiceId, orderId, actorId: null, now: Date.now(),
  });
  expect(outcome.creditedAmount).toBe(95_000);
  expect(balanceOf(customerId)).toBe(before + 95_000);
  expect(db.query<{ n: number }, [string]>(
    'SELECT COUNT(*) AS n FROM services WHERE order_id = ?').get(orderId)!.n).toBe(0);
  // Exactly-once stamp so an admin refund cannot credit again.
  const invoice = db.query<{ refunded_at: number | null }, [string]>(
    'SELECT refunded_at FROM invoices WHERE id = ?').get(invoiceId)!;
  expect(invoice.refunded_at).not.toBeNull();
});

test('payment time: renewal invoice for held game does not extend, credits wallet', () => {
  const expiresAt = now + 5 * 86_400_000;
  const orderId = insertOrder('h24-valheim', customerId, { status: 'active' });
  const serviceId = insertService(orderId, customerId, 'h24-valheim', { expiresAt });
  const invoiceId = insertInvoice(orderId, customerId, { periodStart: expiresAt });
  const before = balanceOf(customerId);
  const outcome = shop.applyInvoicePaidTransition(db, {
    invoiceId, orderId, actorId: null, now: Date.now(),
  });
  expect(outcome.creditedAmount).toBe(95_000);
  expect(balanceOf(customerId)).toBe(before + 95_000);
  expect(db.query<{ expires_at: number }, [string]>(
    'SELECT expires_at FROM services WHERE id = ?').get(serviceId)!.expires_at)
    .toBe(expiresAt);
});

test('payment time: upgrade invoice into held game does not upgrade, credits wallet', () => {
  const orderId = insertOrder('h24-factorio', customer2Id, { status: 'active' });
  const serviceId = insertService(orderId, customer2Id, 'h24-factorio');
  const invoiceId = insertInvoice(orderId, customer2Id, {
    amount: 50_000, type: 'upgrade', upgradeTarget: 'h24-valheim-big',
  });
  const before = balanceOf(customer2Id);
  const outcome = shop.applyInvoicePaidTransition(db, {
    invoiceId, orderId, actorId: null, now: Date.now(),
  });
  expect(outcome.creditedAmount).toBe(50_000);
  expect(balanceOf(customer2Id)).toBe(before + 50_000);
  expect(db.query<{ product_id: string }, [string]>(
    'SELECT product_id FROM orders WHERE id = ?').get(orderId)!.product_id)
    .toBe('h24-factorio');
  expect(db.query<{ ram: string }, [string]>(
    'SELECT ram FROM services WHERE id = ?').get(serviceId)!.ram).toBe('4 GB');
});

test('renewal issuance: manual + auto renewal skip held game', () => {
  const orderId = insertOrder('h24-valheim', customer2Id, { status: 'active' });
  const serviceId = insertService(orderId, customer2Id, 'h24-valheim', {
    expiresAt: now + 2 * 86_400_000,
  });
  // Manual renewal needs checkout available; if checkout is off in this
  // env the licensing error must still win or checkout error is fine —
  // assert no invoice is created either way.
  try { shop.createManualRenewalInvoice(serviceId, customer2Id, 1); } catch { /* blocked */ }
  expect(db.query<{ n: number }, [string]>(
    "SELECT COUNT(*) AS n FROM invoices WHERE order_id = ? AND status = 'unpaid'")
    .get(orderId)!.n).toBe(0);
  // Expired-service renewal path is guarded too.
  const expiredOrderId = insertOrder('h24-valheim', customer2Id, { status: 'active' });
  const expiredServiceId = insertService(expiredOrderId, customer2Id, 'h24-valheim', {
    expiresAt: now - 86_400_000,
  });
  try { shop.createExpiredRenewalInvoice(expiredServiceId, customer2Id); } catch { /* blocked */ }
  expect(db.query<{ n: number }, [string]>(
    "SELECT COUNT(*) AS n FROM invoices WHERE order_id = ? AND status = 'unpaid'")
    .get(expiredOrderId)!.n).toBe(0);
  const issued = shop.issueRenewalInvoices(now, 7);
  expect(db.query<{ n: number }, [string]>(
    "SELECT COUNT(*) AS n FROM invoices WHERE order_id = ? AND status = 'unpaid'")
    .get(orderId)!.n).toBe(0);
  expect(issued).toBeGreaterThanOrEqual(0);
});

test('gate: legacy waitlist demand for held game is excluded from committed', () => {
  pub.ensurePublishSchema(db);
  const entryId = randomUUID();
  const waiterId = insertAccount('waiter@hunt24.test');
  db.query(`INSERT INTO plan_waitlist
    (id, account_id, product_id, product_name, ram_gb, status, created_at, updated_at)
    VALUES (?, ?, 'h24-valheim', 'Gói h24-valheim', 4, 'waiting', ?, ?)`)
    .run(entryId, waiterId, now, now);
  const gate = pub.precommitGateState(now);
  expect(gate.waitlistMonthlyVnd).toBe(0);
  expect(gate.waitlistEntryCount).toBe(0);
  expect(gate.interestExcludedMonthlyVnd).toBeGreaterThanOrEqual(95_000);
  db.query('DELETE FROM plan_waitlist WHERE id = ?').run(entryId);
});

test('interest: demand-only registration works even if legacy plan enabled + node on', () => {
  db.query(`INSERT OR IGNORE INTO infra_nodes
    (id, name, driver, endpoint, enabled, created_at, updated_at)
    VALUES ('h24-node', 'H24 node', 'docker', 'http://127.0.0.1:9', 1, ?, ?)`)
    .run(now, now);
  const fanId = insertAccount('fan@hunt24.test');
  const entry = pub.registerInterest(fanId, 'h24-valheim', 'monthly');
  expect(entry.demandOnly).toBe(true);
  // Sellable + enabled + node still says already-open.
  expect(() => pub.registerInterest(fanId, 'h24-factorio', 'monthly'))
    .toThrow(/đã mở bán/);
});

function insertSession(productId: string, opts: {
  status?: string; endsAt?: number | null; total?: number;
} = {}) {
  sessions.ensureSessionRentalTables();
  const sessionId = randomUUID();
  const total = opts.total ?? 60_000;
  db.query(`INSERT INTO rental_sessions
    (id, host_account_id, product_id, product_name, cpu, ram, disk, location,
     duration_hours, split_count, monthly_price, total_amount, status, invite_code,
     collect_deadline_at, created_at, updated_at, ends_at)
    VALUES (?, ?, ?, ?, '2 vCPU', '4 GB', '40 GB NVMe', ?, 3, 2, 95000, ?, ?, ?, ?, ?, ?, ?)`)
    .run(sessionId, customerId, productId, `Gói ${productId}`, location, total,
      opts.status ?? 'collecting', `H24${sessionId.slice(0, 5).toUpperCase()}`,
      now + 3_600_000, now, now, opts.endsAt ?? null);
  db.query(`INSERT INTO rental_session_members
    (id, session_id, account_id, is_host, share_amount, paid_amount, status, joined_at)
    VALUES (?, ?, ?, 1, ?, 0, 'unpaid', ?)`)
    .run(randomUUID(), sessionId, customerId, total / 2, now);
  db.query(`INSERT INTO rental_session_members
    (id, session_id, account_id, is_host, share_amount, paid_amount, status, joined_at)
    VALUES (?, ?, ?, 0, ?, 0, 'unpaid', ?)`)
    .run(randomUUID(), sessionId, customer2Id, total / 2, now);
  return sessionId;
}

test('session legacy: share pay / cover / extend / QR for held game are blocked', () => {
  const collecting = insertSession('h24-valheim');
  const before = balanceOf(customerId);
  expect(() => sessions.payShareWithWallet(collecting, customerId))
    .toThrow('game licensing hold');
  expect(() => sessions.coverRemainingWithWallet(collecting, customerId))
    .toThrow('game licensing hold');
  expect(balanceOf(customerId)).toBe(before);

  const active = insertSession('h24-valheim', {
    status: 'active', endsAt: now + 3_600_000,
  });
  // Active session needs service/order ids for extend paths.
  const orderId = insertOrder('h24-valheim', customerId, { status: 'active' });
  const serviceId = insertService(orderId, customerId, 'h24-valheim');
  db.query('UPDATE rental_sessions SET service_id = ?, order_id = ? WHERE id = ?')
    .run(serviceId, orderId, active);
  expect(() => sessions.extendRentalSession(active, customerId, 1))
    .toThrow('game licensing hold');
  expect(() => sessions.createExtendQrInvoice(active, customerId, 1))
    .toThrow('game licensing hold');
  expect(balanceOf(customerId)).toBe(before);
});

test('session legacy: bundle redeem for held game is blocked, credit kept', () => {
  sessions.ensureSessionRentalTables();
  const bundleId = randomUUID();
  db.query(`INSERT INTO session_bundles
    (id, account_id, product_id, product_name, cpu, ram, disk, location, monthly_price,
     session_hours, sessions_total, sessions_used, list_per_session, price_per_session,
     price_paid, status, expires_at, created_at, updated_at)
    VALUES (?, ?, 'h24-valheim', 'Gói h24-valheim', '2 vCPU', '4 GB', '40 GB NVMe', ?,
     95000, 3, 2, 0, 60000, 54000, 108000, 'active', ?, ?, ?)`)
    .run(bundleId, customerId, location, now + 30 * 86_400_000, now, now);
  expect(() => sessions.redeemSessionBundle({ bundleId, accountId: customerId }))
    .toThrow('game licensing hold');
  expect(db.query<{ sessions_used: number }, [string]>(
    'SELECT sessions_used FROM session_bundles WHERE id = ?').get(bundleId)!
    .sessions_used).toBe(0);
});

test('pay-by-play: converting a held-game service is blocked', async () => {
  const orderId = insertOrder('h24-valheim', customerId, { status: 'active' });
  const serviceId = insertService(orderId, customerId, 'h24-valheim', { docker: true });
  await expect(sleep.convertToPayByPlay(serviceId, customerId))
    .rejects.toThrow(/giấy phép|licensing/i);
});

test('admin candidate: image/egg mismatch is warned (relabel guard)', () => {
  const candidate = pub.listPublishCandidates().find((c) => c.id === 'h24-factorio')!;
  expect(candidate.warning ?? '').toContain('không khớp egg factorio');
});

test('publishable subset recalculation matches licensing rounds', async () => {
  const { gameCatalog, gameDraftProducts, isPinnedDockerImage } =
    await import('./games-catalog');
  const drafts = gameDraftProducts();
  const sellableEggs = gameCatalog().filter((g) => g.gspSellable).map((g) => g.egg.id);
  expect(sellableEggs.sort()).toEqual([
    'factorio', 'garrys-mod', 'minecraft-bedrock', 'minecraft-modded',
    'minecraft-paper', 'project-zomboid', 'rust',
  ]);
  const sellable = drafts.filter((d) => sellableEggs.includes(d.provisionConfig.eggId));
  expect(drafts.length).toBe(57);
  expect(sellable.length).toBe(21);
  expect(drafts.length - sellable.length).toBe(36);
  // No-override publishable today: sellable + pinned + <= quota remaining
  // (8.4GB on the default 32GB node) + monthly price present.
  const noOverride = sellable.filter((d) =>
    parseFloat(d.ram) <= 8
    && d.suggestedMonthlyPriceVnd !== null
    && isPinnedDockerImage(d.provisionConfig.dockerImage));
  expect(noOverride.length).toBe(13);
  const overrideOnly = sellable.filter((d) => parseFloat(d.ram) > 8);
  expect(overrideOnly.length).toBe(8);
  expect(Math.min(...noOverride.map((d) => d.suggestedMonthlyPriceVnd!))).toBe(55_000);
  expect(Math.max(...noOverride.map((d) => d.suggestedMonthlyPriceVnd!))).toBe(169_000);
});
