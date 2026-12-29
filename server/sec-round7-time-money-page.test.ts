import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { readFileSync } from 'node:fs';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Security round7 — time/clock/timezone/expiry boundaries, integer
 * overflow, currency rounding, pagination/sorting/search filters:
 * billing months anchored in UTC while copy promises Vietnam time,
 * rate-limiter pruning blocked by a future (clock-step) hit, NaN /
 * fractional / negative LIMITs throwing or unbounding list queries,
 * admin search/status filters applied AFTER the 1000-row slice so
 * matching rows beyond it are unreachable, ASCII-only LIKE search
 * missing Vietnamese text, OVH sourceCurrency prototype lookup,
 * FX ceil epsilon smaller than float spacing at large minor units,
 * crypto overpay excess overflowing past the reconciliation hold,
 * fractional coupon money, future age attestation, custom-plan NaN
 * sliders and unbounded RAM parsing.
 */
const dbPath = join(tmpdir(), `micahost-sec-round7-${crypto.randomUUID()}.sqlite`);
const DAY = 86_400_000;
let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let shop: typeof import('./shop');
let payments: typeof import('./payments');
let ovhcloud: typeof import('./ovhcloud');
let customerId: number;
let seq = 0;

function seedOrder(opts: {
  productName?: string; status?: string; createdAt?: number; email?: string;
} = {}) {
  seq += 1;
  const db = database();
  const accountId = opts.email
    ? Number(db.query('INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, ?, ?, 0)')
      .run(opts.email, 'test', 'customer').lastInsertRowid)
    : customerId;
  const orderId = crypto.randomUUID();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, setup_fee, amount, status, created_at, billing_anchor_at)
    VALUES (?, ?, 'r7-game', ?, 'hosting', 'game', 'Singapore, SG', '2 vCPU', '4 GB', '20 GB', 1, 72000, 0, 72000, ?, ?, ?)`)
    .run(orderId, accountId, opts.productName ?? 'R7 Game', opts.status ?? 'active',
      opts.createdAt ?? Date.now(), opts.createdAt ?? Date.now());
  return { orderId, accountId };
}

function seedInvoice(orderId: string, accountId: number, opts: {
  status?: string; dueAt?: number; number?: string;
} = {}) {
  seq += 1;
  const id = crypto.randomUUID();
  const now = Date.now();
  database().query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, paid_at, period_start, period_end)
    VALUES (?, ?, ?, ?, 72000, ?, 'service', 1, ?, ?, ?, ?)`)
    .run(id, orderId, accountId, opts.number ?? `R7-${seq}`, opts.status ?? 'unpaid',
      opts.dueAt ?? now + DAY, opts.status === 'paid' ? now : null, now, now + 30 * DAY);
  return id;
}

function seedService(orderId: string, accountId: number, opts: {
  status?: string; createdAt?: number; expiresAt?: number; productName?: string;
} = {}) {
  const id = crypto.randomUUID();
  const now = Date.now();
  database().query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at)
    VALUES (?, ?, ?, ?, 'hosting', 'game', 'Singapore, SG', '2 vCPU', '4 GB', '20 GB', ?, ?, ?)`)
    .run(id, orderId, accountId, opts.productName ?? 'R7 Game', opts.status ?? 'active',
      opts.createdAt ?? now, opts.expiresAt ?? now + 30 * DAY);
  return id;
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  shop = await import('./shop');
  payments = await import('./payments');
  ovhcloud = await import('./ovhcloud');
  const db = database();
  customerId = Number(db.query("INSERT INTO accounts (email, password_hash, role, balance) VALUES ('r7@example.test', 'test', 'customer', 0)").run().lastInsertRowid);
  db.query(`INSERT OR REPLACE INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES ('r7-game', 'hosting', 'game', 'R7 Game', '2 vCPU', '4 GB', '20 GB', '-', 72000, '["Singapore, SG"]', 1, 0, '{}', 0)`).run();
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
});

/* ---------------- time / timezone / expiry ---------------- */

test('billing months anchor on the Vietnam calendar day, not UTC', () => {
  // Jan 31 00:30 Vietnam = Jan 30 17:30 UTC. One month later must be
  // Feb 28 00:30 Vietnam (month-end anchor), not Mar 1.
  const jan31Vn = Date.UTC(2027, 0, 30, 17, 30);
  expect(shop.addBillingMonths(jan31Vn, 1)).toBe(Date.UTC(2027, 1, 27, 17, 30));
  // Mar 31 00:30 Vietnam + 1 month = Apr 30 00:30 Vietnam.
  const mar31Vn = Date.UTC(2027, 2, 30, 17, 30);
  expect(shop.addBillingMonths(mar31Vn, 1)).toBe(Date.UTC(2027, 3, 29, 17, 30));
  // Mid-month timestamps keep wall-clock time of day in Vietnam.
  const mid = Date.UTC(2027, 0, 14, 20, 0); // Jan 15 03:00 VN
  expect(shop.addBillingMonths(mid, 1)).toBe(Date.UTC(2027, 1, 14, 20, 0));
  // Renewal from a stored anchor: anchor Jan 31 VN, period start
  // Feb 28 VN, +1 month lands Mar 31 VN (anchor day restored).
  const feb28Vn = Date.UTC(2027, 1, 27, 17, 30);
  expect(shop.addBillingMonths(feb28Vn, 1, jan31Vn)).toBe(Date.UTC(2027, 2, 30, 17, 30));
});

test('billing months reject non-finite input instead of minting NaN expiry', () => {
  const now = Date.now();
  expect(() => shop.addBillingMonths(now, Number.NaN)).toThrow();
  expect(() => shop.addBillingMonths(Number.NaN, 1)).toThrow();
  expect(() => shop.addBillingMonths(now, Number.POSITIVE_INFINITY)).toThrow();
  // Fractional months truncate toward the whole term already paid for.
  expect(shop.addBillingMonths(now, 1.9)).toBe(shop.addBillingMonths(now, 1));
});

test('rate limiter prunes expired hits behind a future clock-step hit', async () => {
  const { RateLimiter } = await import('./rate-limit');
  const limiter = new RateLimiter();
  // Hit recorded before a backward clock step sits in the future.
  expect(limiter.allow('k', 3, 60_000, 100_000)).toBe(true);
  expect(limiter.allow('k', 3, 60_000, 0)).toBe(true);
  expect(limiter.allow('k', 3, 60_000, 1_000)).toBe(true);
  expect(limiter.allow('k', 3, 60_000, 2_000)).toBe(false);
  // At t=62s the two post-step hits expired; only the future hit is
  // still inside its window, so the bucket must not stay full.
  expect(limiter.allow('k', 3, 60_000, 62_000)).toBe(true);
  expect(limiter.exhausted('k', 3, 62_000)).toBe(false);
});

test('rate limiter validates now/limit/window instead of storing NaN hits', async () => {
  const { RateLimiter } = await import('./rate-limit');
  const limiter = new RateLimiter();
  expect(limiter.allow('n', 2, 60_000, Number.NaN)).toBe(true);
  expect(limiter.allow('n', 2, 60_000, Number.NaN)).toBe(true);
  expect(limiter.allow('n', 2, 60_000, Number.NaN)).toBe(false);
  expect(limiter.exhausted('n', Number.NaN)).toBe(true);
  limiter.record('r', Number.NaN, 1_000);
  expect(limiter.exhausted('r', 1, 1_000)).toBe(false);
  limiter.record('r', 60_000, Number.NaN);
  expect(limiter.exhausted('r', 1)).toBe(true);
});

test('age gate rejects a future-dated attestation', async () => {
  const { evaluateAgeGate, readAgeGateConfig } = await import('./age-gate');
  const config = readAgeGateConfig({
    MICAHOST_MIN_AGE_REGISTER: '13', MICAHOST_MIN_AGE_PURCHASE: '18',
  });
  const now = 1_800_000_000_000;
  expect(evaluateAgeGate(config, 'purchase',
    { attestedMinAge: 18, attestedAt: now + 365 * DAY }, now).allowed).toBe(false);
  expect(evaluateAgeGate(config, 'purchase',
    { attestedMinAge: 18, attestedAt: now }, now).allowed).toBe(true);
});

/* ---------------- pagination / sorting / search ---------------- */

test('admin invoice search/status filters apply before LIMIT', () => {
  const now = Date.now();
  // Six unpaid invoices shadow the paid target in the default order.
  for (let i = 0; i < 6; i++) {
    const { orderId, accountId } = seedOrder({ productName: 'Shadow Plan' });
    seedInvoice(orderId, accountId, { status: 'unpaid', dueAt: now + i * DAY });
  }
  const target = seedOrder({ productName: 'Đơn Hàng Đặc Biệt', email: 'target-invoice@example.test' });
  const targetId = seedInvoice(target.orderId, target.accountId,
    { status: 'paid', number: 'R7-TARGET-INV' });
  // Diacritic-free query must find the Vietnamese product name even
  // though the row sits beyond the first page of the default order.
  const byQuery = shop.listAdminInvoices(5, { query: 'don hang dac biet' });
  expect(byQuery.map((i) => i.id)).toContain(targetId);
  const byStatus = shop.listAdminInvoices(5, { status: 'paid' });
  expect(byStatus.map((i) => i.id)).toContain(targetId);
  expect(byStatus.every((i) => i.status === 'paid')).toBe(true);
  // LIKE wildcards in the query stay literal.
  expect(shop.listAdminInvoices(5, { query: '%' })).toHaveLength(0);
});

test('admin order search applies before LIMIT', () => {
  const now = Date.now();
  const target = seedOrder({
    productName: 'Gói Cũ Cần Tìm', createdAt: now - 90 * DAY,
    email: 'target-order@example.test',
  });
  for (let i = 0; i < 6; i++) {
    seedOrder({ productName: 'Newer Plan', createdAt: now - i * DAY });
  }
  const rows = shop.listAdminOrders(5, { query: 'goi cu can tim' });
  expect(rows.map((o) => o.id)).toContain(target.orderId);
});

test('admin service search/status filters apply before LIMIT', () => {
  const now = Date.now();
  for (let i = 0; i < 6; i++) {
    const { orderId, accountId } = seedOrder({});
    seedService(orderId, accountId, { status: 'pending', createdAt: now - 60 * DAY + i });
  }
  const target = seedOrder({ email: 'target-service@example.test' });
  const targetId = seedService(target.orderId, target.accountId, {
    status: 'active', createdAt: now, productName: 'Máy Chủ Riêng',
    expiresAt: now - DAY,
  });
  const byQuery = shop.listAdminServices(5, { query: 'may chu rieng' });
  expect(byQuery.map((s) => s.id)).toContain(targetId);
  const expired = shop.listAdminServices(5, { status: 'expired' });
  expect(expired.map((s) => s.id)).toContain(targetId);
  // Targeted lookup never depends on the list window.
  expect(shop.getAdminServiceById(targetId)?.id).toBe(targetId);
  expect(shop.getAdminServiceById('missing')).toBeNull();
});

test('audit search folds Vietnamese diacritics and case', () => {
  database().query(`INSERT INTO admin_audit_logs (actor_email, action, target_type, target_id, detail, created_at)
    VALUES ('admin@example.test', 'admin.export_csv', 'invoices', 'x', 'Xuất Đơn Hàng Má', ?)`)
    .run(Date.now());
  expect(shop.listAdminAuditLogs(10, 'xuat don hang ma').length).toBeGreaterThan(0);
  expect(shop.listAdminAuditLogs(10, 'XUẤT ĐƠN').length).toBeGreaterThan(0);
  // NFD-encoded query matches NFC-stored text.
  expect(shop.listAdminAuditLogs(10, 'Đơn'.normalize('NFD')).length).toBeGreaterThan(0);
});

test('list limits survive NaN, fractional, negative and infinite input', async () => {
  const { listProvisionings } = await import('./ovh/provisioning');
  const { listGuestRefundHolds } = await import('./guest-refund-holds');
  const { listPaymentReconciliationHolds } = await import('./payment-reconciliation');
  const { listSystemUpdates } = await import('./updates');
  const { listSessionNotices } = await import('./session-rental');
  const { listAccountCardTopups, listAdminCardTopups } = await import('./card-topup');
  for (const bad of [Number.NaN, 2.5, -1, Number.POSITIVE_INFINITY]) {
    expect(Array.isArray(listProvisionings(bad))).toBe(true);
    expect(Array.isArray(shop.listAccountWalletTransactions(customerId, bad))).toBe(true);
    expect(Array.isArray(listGuestRefundHolds('all', bad))).toBe(true);
    expect(Array.isArray(listPaymentReconciliationHolds('all', bad))).toBe(true);
    expect(Array.isArray(listSessionNotices(customerId, bad))).toBe(true);
    expect(Array.isArray(listAccountCardTopups(customerId, bad))).toBe(true);
    expect(Array.isArray(listAdminCardTopups('all', bad))).toBe(true);
    expect(Array.isArray(listSystemUpdates(bad, bad))).toBe(true);
  }
  // Negative limit must clamp to 1 row, never SQLite-unlimited.
  const db = database();
  for (let i = 0; i < 3; i++) {
    db.query(`INSERT INTO wallet_transactions (id, account_id, type, amount, balance_after, created_at)
      VALUES (?, ?, 'topup', 1000, 1000, ?)`)
      .run(crypto.randomUUID(), customerId, 1_700_000_000_000 + i);
  }
  expect(shop.listAccountWalletTransactions(customerId, -1)).toHaveLength(1);
  // Same-millisecond rows truncate deterministically (newest rowid).
  const tied = shop.listAccountWalletTransactions(customerId, 2);
  expect(tied[0].created_at).toBe(1_700_000_000_002);
});

test('admin page passes search/status into SQL-filtered lists', () => {
  const page = readFileSync(join(import.meta.dir, '..', 'src/pages/admin/[...section].astro'), 'utf8');
  expect(page).toContain("listAbuseReports(section === 'vi-pham' ? abuseStatus : undefined)");
  expect(page).toContain('getAdminServiceById(serviceId)');
  expect(page).toContain('getAdminInvoiceById(invoiceId)');
  const exportRoute = readFileSync(join(import.meta.dir, '..', 'src/pages/api/admin/export.ts'), 'utf8');
  // Customers: filter first, slice after — never slice-then-filter.
  expect(exportRoute).not.toContain('allCustomers.slice(0, 1000).filter');
});

/* ---------------- integer overflow / currency rounding ---------------- */

test('OVH sourceCurrency cannot ride the Object prototype', () => {
  const saved = ovhcloud.saveOvhCloudSettings(
    { sourceCurrency: 'toString' as never, exchangeRateVnd: 25_000 });
  expect(saved.sourceCurrency).not.toBe('toString' as never);
  expect(Number.isFinite(saved.exchangeRateVnd)).toBe(true);
  // Planted stored settings with a prototype key fall back too.
  database().query(`INSERT INTO shop_settings (key, value, updated_at) VALUES ('ovh_cloud_settings', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(JSON.stringify({ sourceCurrency: 'constructor' }), Date.now());
  const loaded = ovhcloud.getOvhCloudSettings();
  expect(loaded.sourceCurrency).not.toBe('constructor' as never);
  expect(Number.isFinite(loaded.exchangeRateVnd)).toBe(true);
  expect(loaded.exchangeRateVnd).toBeGreaterThan(0);
});

test('FX ceil epsilon scales past float spacing at large minor units', () => {
  // At 1e7 minor units float spacing is ~1.9e-9, so the old fixed
  // 1e-9 epsilon could not absorb representation noise and charged
  // one minor unit over an exact boundary.
  expect(payments.ceilMinor(10_000_000.000000004)).toBe(10_000_000);
  expect(payments.ceilMinor(10_000_000.001)).toBe(10_000_001);
  expect(payments.ceilMinor(110.00000000000001)).toBe(110);
  expect(payments.ceilMinor(110.2)).toBe(111);
});

test('crypto overpay excess stays a recordable hold amount', () => {
  const excess = payments.cryptoOverpayExcessVnd(100_000, 1e308, 1e-320);
  expect(Number.isSafeInteger(excess)).toBe(true);
  expect(excess).toBeGreaterThan(0);
  expect(payments.cryptoOverpayExcessVnd(100_000, 1.1, 1)).toBe(10_000);
  expect(payments.cryptoOverpayExcessVnd(100_000, 1, 1)).toBe(0);
  expect(payments.cryptoOverpayExcessVnd(100_000, Number.NaN, 1)).toBe(0);
});

test('coupon evaluation never returns fractional VND', () => {
  const db = database();
  db.query(`INSERT OR REPLACE INTO coupons (code, description, discount_type, discount_value, max_discount, min_amount, applies_to, max_uses, used_count, expires_at, enabled, created_at)
    VALUES ('R7OK', '', 'percent', 10, 5000, 0, 'all', 0, 0, NULL, 1, ?)`)
    .run(Date.now());
  const ok = shop.evaluateCoupon('R7OK', 100_000, 'game', { termMonths: Number.NaN });
  expect(ok.valid).toBe(true);
  if (ok.valid) {
    expect(Number.isSafeInteger(ok.discountAmount)).toBe(true);
    expect(Number.isSafeInteger(ok.finalAmount)).toBe(true);
  }
  expect(shop.evaluateCoupon('R7OK', 100_000.5, 'game').valid).toBe(false);
});

test('custom plan sliders and RAM parsing bound non-finite/huge input', async () => {
  const priced = shop.calculateCustomPlanMonthlyPrice('game', Number.NaN, Number.NaN, Number.NaN);
  expect(Number.isSafeInteger(priced.monthlyPrice)).toBe(true);
  expect(priced.monthlyPrice).toBeGreaterThan(0);
  expect(Number.isFinite(priced.cpu)).toBe(true);
  const { parseRamGb } = await import('./pricing');
  expect(parseRamGb('999999999 GB')).toBeLessThanOrEqual(4096);
  expect(parseRamGb(1e12)).toBeLessThanOrEqual(4096);
  expect(parseRamGb('999999999x999999999 GB')).toBeLessThanOrEqual(4096);
  expect(parseRamGb('4 GB')).toBe(4);
});
