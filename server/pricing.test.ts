import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_PRICING_CONFIG,
  cardTopupCreditVnd,
  diskFeeMonthlyForRamVnd,
  mergePricingConfig,
  monthlyPublishWarning,
  parseRamGb,
  payByPlayHourlyVnd,
  sessionExtendPriceVnd,
  sessionPriceForRamVnd,
  suggestedMonthlyPriceVnd,
  topupBonusVnd,
} from './pricing';

const cfg = DEFAULT_PRICING_CONFIG;

test('session tiers by RAM: 3h 20/25/35/45k, 5h = 1.5x rounded up', () => {
  expect(sessionPriceForRamVnd(2, 3, cfg)).toBe(20_000);
  expect(sessionPriceForRamVnd(4, 3, cfg)).toBe(20_000);
  expect(sessionPriceForRamVnd(6, 3, cfg)).toBe(25_000);
  expect(sessionPriceForRamVnd(8, 3, cfg)).toBe(25_000);
  expect(sessionPriceForRamVnd(12, 3, cfg)).toBe(35_000);
  expect(sessionPriceForRamVnd(16, 3, cfg)).toBe(45_000);
  expect(sessionPriceForRamVnd(4, 5, cfg)).toBe(30_000);
  expect(sessionPriceForRamVnd(8, 5, cfg)).toBe(38_000);
  expect(sessionPriceForRamVnd(12, 5, cfg)).toBe(53_000);
  expect(sessionPriceForRamVnd(16, 5, cfg)).toBe(68_000);
  // Không bán buổi 1h rẻ hơn block 3h (sàn buổi).
  expect(sessionPriceForRamVnd(4, 1, cfg)).toBe(20_000);
  // Override admin thắng mặc định.
  expect(sessionPriceForRamVnd(4, 3, cfg, 12_000)).toBe(12_000);
});

test('extend +1h by RAM 5-13k, never the 20k session floor', () => {
  expect(sessionExtendPriceVnd(4, 1, cfg)).toBe(5_000);
  expect(sessionExtendPriceVnd(8, 1, cfg)).toBe(7_000);
  expect(sessionExtendPriceVnd(12, 1, cfg)).toBe(10_000);
  expect(sessionExtendPriceVnd(16, 1, cfg)).toBe(13_000);
  expect(sessionExtendPriceVnd(4, 2, cfg)).toBe(10_000);
});

test('pay-by-play 200/GB-hour and disk fee table', () => {
  expect(payByPlayHourlyVnd(0.25, cfg)).toBe(50); // Code Mini
  expect(payByPlayHourlyVnd(0.5, cfg)).toBe(100); // Code Standard
  expect(payByPlayHourlyVnd(1, cfg)).toBe(200); // Code Pro
  expect(payByPlayHourlyVnd(4, cfg)).toBe(800);
  expect(payByPlayHourlyVnd(16, cfg)).toBe(3_200);
  expect(diskFeeMonthlyForRamVnd(2, cfg)).toBe(3_000);
  expect(diskFeeMonthlyForRamVnd(4, cfg)).toBe(5_000);
  expect(diskFeeMonthlyForRamVnd(6, cfg)).toBe(7_000);
  expect(diskFeeMonthlyForRamVnd(8, cfg)).toBe(9_000);
  expect(diskFeeMonthlyForRamVnd(12, cfg)).toBe(13_000);
  expect(diskFeeMonthlyForRamVnd(16, cfg)).toBe(17_000);
});

test('monthly premium ladder, CS2 disk surcharge, 32GB not publishable', () => {
  expect(suggestedMonthlyPriceVnd(2, cfg)).toBe(79_000);
  expect(suggestedMonthlyPriceVnd(3, cfg)).toBe(115_000);
  expect(suggestedMonthlyPriceVnd(4, cfg)).toBe(149_000);
  expect(suggestedMonthlyPriceVnd(6, cfg)).toBe(219_000);
  expect(suggestedMonthlyPriceVnd(8, cfg)).toBe(289_000);
  expect(suggestedMonthlyPriceVnd(10, cfg)).toBe(359_000);
  expect(suggestedMonthlyPriceVnd(12, cfg)).toBe(429_000);
  expect(suggestedMonthlyPriceVnd(16, cfg)).toBe(569_000);
  expect(suggestedMonthlyPriceVnd(4, cfg, 'cs2')).toBe(199_000);
  expect(suggestedMonthlyPriceVnd(32, cfg)).toBeNull();
  expect(monthlyPublishWarning(32, cfg)).toContain('không xuất bản');
  expect(monthlyPublishWarning(4, cfg)).toBeNull();
});

test('topup bonus VietQR +2% from 100k; card credits 82% face', () => {
  expect(topupBonusVnd(99_999, 'vietqr', cfg)).toBe(0);
  expect(topupBonusVnd(100_000, 'vietqr', cfg)).toBe(2_000);
  expect(topupBonusVnd(500_000, 'vietqr', cfg)).toBe(10_000);
  expect(topupBonusVnd(500_000, 'crypto', cfg)).toBe(0);
  expect(cardTopupCreditVnd(20_000, cfg)).toBe(16_400);
  expect(cardTopupCreditVnd(50_000, cfg)).toBe(41_000);
});

test('parseRamGb + config merge validation', () => {
  expect(parseRamGb('4 GB')).toBe(4);
  expect(parseRamGb('512 MB')).toBe(0.5);
  expect(parseRamGb('1GB')).toBe(1);
  expect(parseRamGb('-')).toBeNull();
  const merged = mergePricingConfig({ session3hVnd: { le4Gb: 18_000 }, payByPlayPerGbHourVnd: -5 });
  expect(merged.session3hVnd.le4Gb).toBe(18_000);
  expect(merged.session3hVnd.gb16).toBe(45_000); // phần không sửa giữ mặc định
  expect(merged.payByPlayPerGbHourVnd).toBe(200); // số âm bị loại
});

/* Integration: config lưu DB, coupon promo guard, bonus nạp ví, buổi đầu. */
const dbPath = join(tmpdir(), `micahost-pricing-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let shop: typeof import('./shop');
let rental: typeof import('./session-rental');
let pricing: typeof import('./pricing');
let accountId: number;
let account2Id: number;

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  shop = await import('./shop');
  rental = await import('./session-rental');
  pricing = await import('./pricing');
  const db = database();
  const insert = db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, 'test', 'customer', 0)",
  );
  accountId = Number(insert.run('pricing@example.test').lastInsertRowid);
  account2Id = Number(insert.run('pricing2@example.test').lastInsertRowid);
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('pricing-game', 'hosting', 'game', 'Minecraft Giá', '2 vCPU', '4 GB', '20 GB', 'test', 149000, '["Singapore"]', 1, 0, 0)`).run();
  db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES
    ('bank_name', 'Test Bank', 0), ('bank_bin', '970422', 0),
    ('account_number', '1234567890', 0), ('account_name', 'Test Account', 0)`).run();
  shop.seedCatalog();
  shop.seedPromoCoupons(); // seedCatalog có cờ module-global khi test đổi DB
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('admin pricing config persists and drives session price', () => {
  expect(pricing.getPricingConfig().session3hVnd.le4Gb).toBe(20_000);
  pricing.savePricingConfig({
    ...pricing.getPricingConfig(),
    session3hVnd: { ...pricing.getPricingConfig().session3hVnd, le4Gb: 22_000 },
  });
  expect(rental.sessionPriceVnd('4 GB', 3)).toBe(22_000);
  pricing.savePricingConfig(pricing.DEFAULT_PRICING_CONFIG);
  expect(rental.sessionPriceVnd('4 GB', 3)).toBe(20_000);
});

test('promo coupons seeded; first-month guard once per account, first month only', () => {
  const codes = database().query<{ code: string; enabled: number }, []>(
    "SELECT code, enabled FROM coupons WHERE code IN ('THANGDAU25', 'CODEMINI9K') ORDER BY code",
  ).all();
  expect(codes).toEqual([
    { code: 'CODEMINI9K', enabled: 1 },
    { code: 'THANGDAU25', enabled: 1 },
  ]);
  // -25% chỉ tháng đầu: kỳ 3 tháng 447k -> giảm 25% của 149k.
  const ok = shop.evaluateCoupon('THANGDAU25', 447_000, 'game', {
    accountId, termMonths: 3, productId: 'pricing-game',
  });
  expect(ok).toMatchObject({ valid: true, discountAmount: 37_250 });
  // Chưa đăng nhập / sai dòng dịch vụ bị chặn.
  expect(shop.evaluateCoupon('THANGDAU25', 149_000, 'game', {}).valid).toBe(false);
  expect(shop.evaluateCoupon('CODEMINI9K', 19_000, 'game', { accountId }).valid).toBe(false);
  const mini = shop.evaluateCoupon('CODEMINI9K', 19_000, 'code', {
    accountId, termMonths: 1, productId: 'code-discord-bot-node-mini',
  });
  expect(mini).toMatchObject({ valid: true, discountAmount: 10_000, finalAmount: 9_000 });
  // Đã có đơn game trả tiền -> không còn là đơn đầu.
  database().query(`INSERT INTO orders
    (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'pricing-game', 'Minecraft Giá', 'hosting', 'game', 'Singapore', '-', '4 GB', '-', 1, 149000, 149000, 'active', ?)`)
    .run(crypto.randomUUID(), account2Id, Date.now());
  expect(shop.evaluateCoupon('THANGDAU25', 149_000, 'game', {
    accountId: account2Id, termMonths: 1, productId: 'pricing-game',
  }).valid).toBe(false);
});

test('VietQR wallet topup >=100k credits +2% bonus once', () => {
  const topup = shop.createWalletTopupInvoice(accountId, 100_000);
  const settled = shop.settleInvoiceAutomatically({
    invoiceId: topup.invoiceId, provider: 'sepay', externalId: 'pricing-topup-1',
    reference: topup.number, amountVnd: 100_000, currency: 'VND', amountDisplay: '100.000 ₫',
  });
  expect(settled.settled).toBe(true);
  expect(settled.creditedAmount).toBe(102_000);
  const balance = database().query<{ balance: number }, [number]>(
    'SELECT balance FROM accounts WHERE id = ?',
  ).get(accountId)!.balance;
  expect(balance).toBe(102_000);
  const bonusRows = database().query<{ amount: number; note: string }, [number]>(
    "SELECT amount, note FROM wallet_transactions WHERE account_id = ? AND note LIKE 'Tặng thêm%'",
  ).all(accountId);
  expect(bonusRows).toHaveLength(1);
  expect(bonusRows[0].amount).toBe(2_000);
});

test('first session promo 9k once, then full RAM price', () => {
  const first = rental.createRentalSession({
    hostAccountId: accountId, productId: 'pricing-game', durationHours: 3, splitCount: 1,
  });
  expect(first.total_amount).toBe(9_000);
  rental.payShareWithWallet(first.id, accountId);
  const second = rental.createRentalSession({
    hostAccountId: accountId, productId: 'pricing-game', durationHours: 3, splitCount: 1,
  });
  expect(second.total_amount).toBe(20_000);
  rental.cancelRentalSession(second.id, accountId);
});
