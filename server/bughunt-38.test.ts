import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * Bughunt38: adversarial comp12 upgrade terms vs logic.
 * Published: active monthly, bigger plan same type+location, prorated
 * diff for days left, world/data/address/expiry stay, new price next
 * renewal, no downgrade, hourly/session excluded, expired/suspended/
 * quota-full at payment -> wallet credit.
 */
const dir = mkdtempSync(join(tmpdir(), 'micahost-hunt38-'));
process.env.MICAHOST_DB = join(dir, 'hunt38.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const pub = await import('./publish');
let db = accounts.database();
const DAY = 86_400_000;
const now = Date.now();
const location = shop.listLocations()[0];
const PINNED = 'ghcr.io/example/server@sha256:' + 'd'.repeat(64);
let customerId = 0;

function insertAccount(email: string, balance = 5_000_000) {
  return Number(db.query(
    'INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, ?, ?, ?)',
  ).run(email, 'test', 'customer', balance).lastInsertRowid);
}
const balanceOf = (id: number) => db.query<{ balance: number }, [number]>(
  'SELECT balance FROM accounts WHERE id = ?').get(id)!.balance;

function product(id: string, panel: string, price: number, cfg: unknown, opts: {
  ram?: string; disk?: string; backups?: number; setupFee?: number;
  preorder?: number; stock?: Record<string, number>;
} = {}) {
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations,
     enabled, is_template, provision_config, ptero_backups, setup_fee, is_preorder,
     location_stock, updated_at)
    VALUES (?, 'hosting', ?, ?, '2 vCPU', ?, ?, '-', ?, ?, 1, 0, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET panel_type=excluded.panel_type,
      monthly_price=excluded.monthly_price, provision_config=excluded.provision_config,
      ram=excluded.ram, disk=excluded.disk, ptero_backups=excluded.ptero_backups,
      setup_fee=excluded.setup_fee, is_preorder=excluded.is_preorder,
      location_stock=excluded.location_stock, locations=excluded.locations, enabled=1`)
    .run(id, panel, id, opts.ram ?? '4 GB', opts.disk ?? '40 GB', price,
      JSON.stringify([location]), JSON.stringify(cfg), opts.backups ?? 3,
      opts.setupFee ?? 0, opts.preorder ?? 0,
      JSON.stringify(opts.stock ?? {}), now);
}

function service(opts: {
  accountId?: number; productId?: string; panel?: string; price?: number;
  status?: string; expiresAt?: number; ram?: string; disk?: string;
  backups?: number; statusNote?: string; termMonths?: number;
} = {}) {
  const oid = randomUUID(); const sid = randomUUID();
  const acct = opts.accountId ?? customerId;
  const panel = opts.panel ?? 'game';
  const price = opts.price ?? 50_000;
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type,
      location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at,
      ptero_backups)
    VALUES (?, ?, ?, ?, 'hosting', ?, ?, '2 vCPU', ?, ?, ?, ?, ?, 'active', ?, ?)`)
    .run(oid, acct, opts.productId ?? 'h38-mc-4', opts.productId ?? 'h38-mc-4', panel,
      location, opts.ram ?? '4 GB', opts.disk ?? '40 GB', opts.termMonths ?? 1,
      price, price, now - 10 * DAY, opts.backups ?? 3);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type,
      location, cpu, ram, disk, status, status_note, created_at, expires_at, ip_address)
    VALUES (?, ?, ?, ?, 'hosting', ?, ?, '2 vCPU', ?, ?, ?, ?, ?, ?, '127.0.0.1')`)
    .run(sid, oid, acct, opts.productId ?? 'h38-mc-4', panel, location,
      opts.ram ?? '4 GB', opts.disk ?? '40 GB', opts.status ?? 'active',
      opts.statusNote ?? null, now - 10 * DAY, opts.expiresAt ?? now + 20 * DAY);
  return { oid, sid };
}

const mc = (extra: object = {}) => ({ eggId: 'minecraft-paper', dockerImage: PINNED, ...extra });
const code = (egg: string, tier: string) => ({ codeEggId: egg, codeTier: tier, dockerImage: PINNED });

beforeAll(() => {
  accounts.closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'hunt38b.sqlite');
  db = accounts.database();
  shop.seedCatalog();
  shop.savePaymentSettings({
    bank_name: 'Test Bank', bank_bin: '', account_number: '1234567890',
    account_name: 'Test', note: '',
  });
  customerId = insertAccount('khach@hunt38.test');
  db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(pub.PUBLISH_CONFIG_KEY, JSON.stringify({
      nodeRamGb: 4096, hostReserveRamGb: 4, quotaPercent: 100,
      waitlistHoldHours: 48, waitlistNotifyMode: 'auto', freePoolPercentOfNode: 5,
    }), now);
  product('h38-mc-4', 'game', 50_000, mc());
  product('h38-mc-8', 'game', 100_000, mc(), { ram: '8 GB', disk: '80 GB' });
  product('h38-factorio-8', 'game', 100_000,
    { eggId: 'factorio', dockerImage: PINNED }, { ram: '8 GB', disk: '80 GB' });
  product('h38-mc-pbp', 'game', 100_000, mc({ billingType: 'pay_by_play' }),
    { ram: '8 GB', disk: '80 GB' });
  product('h38-mc-preorder', 'game', 100_000, mc(),
    { ram: '8 GB', disk: '80 GB', preorder: 1 });
  product('h38-mc-stock0', 'game', 100_000, mc(),
    { ram: '8 GB', disk: '80 GB', stock: { [location]: 0 } });
  product('h38-mc-setup', 'game', 100_000, mc(),
    { ram: '8 GB', disk: '80 GB', setupFee: 200_000 });
  product('h38-mc-diskshrink', 'game', 100_000, mc(), { ram: '8 GB', disk: '10 GB' });
  product('h38-mc-backupshrink', 'game', 100_000, mc(),
    { ram: '8 GB', disk: '80 GB', backups: 1 });
  product('h38-code-free', 'code', 0, code('discord-bot-node', 'free'), { ram: '256 MB', disk: '1 GB' });
  product('h38-code-mini', 'code', 9_000, code('discord-bot-node', 'mini'), { ram: '512 MB', disk: '2 GB' });
  product('h38-code-telegram', 'code', 19_000, code('telegram-bot-node', 'standard'),
    { ram: '1 GB', disk: '4 GB' });
});
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

test('H1: upgrade list is same game/runtime monthly only, no preorder/stock/setup/disk/backup traps', () => {
  const { sid } = service({});
  const ids = shop.listEligibleUpgradePlans(sid, customerId).map((o) => o.productId);
  expect(ids).toContain('h38-mc-8');
  for (const bad of ['h38-factorio-8', 'h38-mc-pbp', 'h38-mc-preorder',
    'h38-mc-stock0', 'h38-mc-setup', 'h38-mc-diskshrink', 'h38-mc-backupshrink']) {
    expect(ids).not.toContain(bad);
    expect(() => shop.createPlanUpgradeInvoice(sid, customerId, bad)).toThrow();
  }
  const free = service({
    panel: 'code', price: 0, productId: 'h38-code-free', ram: '256 MB', disk: '1 GB',
  });
  const codeIds = shop.listEligibleUpgradePlans(free.sid, customerId).map((o) => o.productId);
  expect(codeIds).toContain('h38-code-mini');
  expect(codeIds).not.toContain('h38-code-telegram');
});

test('H2: stacked prepaid term prorates all days left, not one capped cycle', () => {
  const { sid } = service({ expiresAt: now + 365 * DAY, termMonths: 1 });
  const opt = shop.listEligibleUpgradePlans(sid, customerId)
    .find((o) => o.productId === 'h38-mc-8')!;
  expect(opt.remainingDays).toBeGreaterThanOrEqual(365);
  // 50k/mo diff x ~12.2 months of days left; capped code charged 50k.
  expect(opt.proratedAmount).toBeGreaterThanOrEqual(600_000);
});

test('H2b: a 31-day calendar month prorates to exactly one month of diff', () => {
  const { oid, sid } = service({ expiresAt: now + 31 * DAY, termMonths: 1 });
  db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status,
      invoice_type, term_months, due_at, period_start, period_end, paid_at)
    VALUES (?, ?, ?, ?, 50000, 'paid', 'service', 1, ?, ?, ?, ?)`)
    .run(randomUUID(), oid, customerId, `MICA-H38-${randomUUID().slice(0, 6)}`,
      now, now, now + 31 * DAY, now);
  const opt = shop.listEligibleUpgradePlans(sid, customerId)
    .find((o) => o.productId === 'h38-mc-8')!;
  expect(opt.proratedAmount).toBe(50_000);
});

test('H3: stale upgrade invoice after renewal extension credits wallet, no cheap year', () => {
  const acct = insertAccount('stale-renew@hunt38.test', 1_000_000);
  const { oid, sid } = service({ accountId: acct, expiresAt: now + 2 * DAY });
  const inv = shop.createPlanUpgradeInvoice(sid, acct, 'h38-mc-8');
  expect(inv.amount).toBeLessThan(10_000);
  // Renewal paid first: expiry jumps a year before upgrade money lands.
  db.query('UPDATE services SET expires_at = ? WHERE id = ?').run(now + 367 * DAY, sid);
  const before = balanceOf(acct);
  const outcome = shop.payInvoiceWithBalance(inv.id, acct);
  expect(outcome.isUpgrade).toBe(false);
  expect(balanceOf(acct)).toBe(before);
  expect(db.query<{ product_id: string }, [string]>(
    'SELECT product_id FROM orders WHERE id = ?',).get(oid)!.product_id).toBe('h38-mc-4');
});

test('H3b: stale upgrade invoice after another upgrade cannot downgrade', () => {
  const acct = insertAccount('stale-down@hunt38.test', 1_000_000);
  const { oid, sid } = service({ accountId: acct, expiresAt: now + 20 * DAY });
  const inv = shop.createPlanUpgradeInvoice(sid, acct, 'h38-mc-8');
  // A different upgrade already landed (bigger than this invoice target).
  db.query(`UPDATE orders SET product_id = 'h38-mc-8', monthly_price = 150000,
    ram = '16 GB' WHERE id = ?`).run(oid);
  db.query("UPDATE services SET ram = '16 GB' WHERE id = ?").run(sid);
  const before = balanceOf(acct);
  const outcome = shop.payInvoiceWithBalance(inv.id, acct);
  expect(outcome.isUpgrade).toBe(false);
  expect(balanceOf(acct)).toBe(before);
  expect(db.query<{ monthly_price: number }, [string]>(
    'SELECT monthly_price FROM orders WHERE id = ?',).get(oid)!.monthly_price).toBe(150_000);
});

test('H4: pre-issued renewal invoice reprices to new plan when upgrade lands', () => {
  const acct = insertAccount('renew-reprice@hunt38.test', 1_000_000);
  const { oid, sid } = service({ accountId: acct, expiresAt: now + 5 * DAY });
  const renewalId = randomUUID();
  db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status,
      invoice_type, term_months, due_at, period_start, period_end)
    VALUES (?, ?, ?, ?, 50000, 'unpaid', 'service', 1, ?, ?, ?)`)
    .run(renewalId, oid, acct, `MICA-H38-${renewalId.slice(0, 6)}`,
      now + 5 * DAY, now + 5 * DAY, now + 35 * DAY);
  const inv = shop.createPlanUpgradeInvoice(sid, acct, 'h38-mc-8');
  const outcome = shop.payInvoiceWithBalance(inv.id, acct);
  expect(outcome.isUpgrade).toBe(true);
  expect(db.query<{ amount: number }, [string]>(
    'SELECT amount FROM invoices WHERE id = ?',).get(renewalId)!.amount).toBe(100_000);
  // Refunding the upgrade downgrades the plan, so the open renewal
  // must fall back to the old price too.
  shop.adminRefundInvoiceToWallet(inv.id, customerId, 'hunt38 refund check', false);
  expect(db.query<{ amount: number }, [string]>(
    'SELECT amount FROM invoices WHERE id = ?',).get(renewalId)!.amount).toBe(50_000);
});

test('H5: free code suspended (in-term or admin) is not upgradeable; expiry suspension is', () => {
  const inTerm = service({
    panel: 'code', price: 0, productId: 'h38-code-free', ram: '256 MB', disk: '1 GB',
    status: 'suspended', statusNote: 'Tạm ngưng do lạm dụng', expiresAt: now + 10 * DAY,
  });
  expect(shop.listEligibleUpgradePlans(inTerm.sid, customerId)).toEqual([]);
  const adminExpired = service({
    panel: 'code', price: 0, productId: 'h38-code-free', ram: '256 MB', disk: '1 GB',
    status: 'suspended', statusNote: 'Tạm ngưng do lạm dụng', expiresAt: now - DAY,
  });
  expect(shop.listEligibleUpgradePlans(adminExpired.sid, customerId)).toEqual([]);
  const expiryExpired = service({
    panel: 'code', price: 0, productId: 'h38-code-free', ram: '256 MB', disk: '1 GB',
    status: 'suspended', statusNote: 'Tự động tạm ngưng do quá hạn gia hạn',
    expiresAt: now - DAY,
  });
  const opts = shop.listEligibleUpgradePlans(expiryExpired.sid, customerId);
  const mini = opts.find((o) => o.productId === 'h38-code-mini')!;
  expect(mini).toBeTruthy();
  expect((mini as { freeExpired?: boolean }).freeExpired).toBe(true);
});

test('H5b: payment for admin-suspended free code credits wallet, does not extend', () => {
  const acct = insertAccount('free-admin@hunt38.test', 100_000);
  const { oid, sid } = service({
    accountId: acct, panel: 'code', price: 0, productId: 'h38-code-free',
    ram: '256 MB', disk: '1 GB', status: 'suspended',
    statusNote: 'Tự động tạm ngưng do quá hạn gia hạn', expiresAt: now - DAY,
  });
  const inv = shop.createPlanUpgradeInvoice(sid, acct, 'h38-code-mini');
  db.query("UPDATE services SET status_note = 'Tạm ngưng do lạm dụng' WHERE id = ?").run(sid);
  const before = balanceOf(acct);
  const outcome = shop.payInvoiceWithBalance(inv.id, acct);
  expect(outcome.isUpgrade).toBe(false);
  expect(balanceOf(acct)).toBe(before);
  expect(db.query<{ product_id: string }, [string]>(
    'SELECT product_id FROM orders WHERE id = ?',).get(oid)!.product_id).toBe('h38-code-free');
  expect(db.query<{ expires_at: number }, [string]>(
    'SELECT expires_at FROM services WHERE id = ?',).get(sid)!.expires_at).toBeLessThan(now);
});

test('H6: target turned pay-by-play/other-game before payment credits wallet', () => {
  const acct = insertAccount('target-swap@hunt38.test', 1_000_000);
  const { oid, sid } = service({ accountId: acct, expiresAt: now + 20 * DAY });
  const inv = shop.createPlanUpgradeInvoice(sid, acct, 'h38-mc-8');
  product('h38-mc-8', 'game', 100_000,
    { eggId: 'factorio', dockerImage: PINNED, billingType: 'pay_by_play' },
    { ram: '8 GB', disk: '80 GB' });
  try {
    const before = balanceOf(acct);
    const outcome = shop.payInvoiceWithBalance(inv.id, acct);
    expect(outcome.isUpgrade).toBe(false);
    expect(balanceOf(acct)).toBe(before);
    expect(db.query<{ product_id: string }, [string]>(
      'SELECT product_id FROM orders WHERE id = ?',).get(oid)!.product_id).toBe('h38-mc-4');
  } finally {
    product('h38-mc-8', 'game', 100_000, mc(), { ram: '8 GB', disk: '80 GB' });
  }
});

test('H7: target specs snapshot at invoice creation, catalog edit cannot shrink delivery', () => {
  const acct = insertAccount('snapshot@hunt38.test', 1_000_000);
  const { oid, sid } = service({ accountId: acct, expiresAt: now + 20 * DAY });
  const inv = shop.createPlanUpgradeInvoice(sid, acct, 'h38-mc-8');
  product('h38-mc-8', 'game', 100_000, mc(), { ram: '5 GB', disk: '41 GB', backups: 1 });
  try {
    const outcome = shop.payInvoiceWithBalance(inv.id, acct);
    expect(outcome.isUpgrade).toBe(true);
    const order = db.query<{ ram: string; disk: string; ptero_backups: number }, [string]>(
      'SELECT ram, disk, ptero_backups FROM orders WHERE id = ?',).get(oid)!;
    expect(order.ram).toBe('8 GB');
    expect(order.disk).toBe('80 GB');
    expect(order.ptero_backups).toBe(3);
  } finally {
    product('h38-mc-8', 'game', 100_000, mc(), { ram: '8 GB', disk: '80 GB' });
  }
});

test('H8: UI shows eligible expired-free upgrade with honest copy, terms say same game/runtime', () => {
  const hosting = readFileSync(join(import.meta.dir, '../src/components/HostingPanel.astro'), 'utf8');
  const customer = readFileSync(join(import.meta.dir, '../src/components/CustomerWorkspace.astro'), 'utf8');
  expect(hosting).not.toContain('!isExpired && upgradeOptions.length > 0');
  expect(customer).not.toContain('!serviceIsExpired && !serviceNeedsInfrastructure(service) && upgradeOptions.length > 0');
  expect(hosting).toContain('freeExpired');
  expect(customer).toContain('freeExpired');
  expect(customer).toContain("['active', 'suspended'].includes(service.status) || upgradeOptions.length > 0");
  const legalVi = readFileSync(join(import.meta.dir, '../src/lib/locales/legal-vi.ts'), 'utf8');
  const legalEn = readFileSync(join(import.meta.dir, '../src/lib/locales/legal-en.ts'), 'utf8');
  expect(legalVi).toContain('cùng game/runtime');
  expect(legalEn).toContain('same game/runtime');
  expect(legalVi).toContain('gia hạn thêm hoặc đổi gói trước khi hóa đơn nâng cấp được thanh toán');
  expect(legalEn).toContain('renewed or changed plan before the upgrade invoice is paid');
});
