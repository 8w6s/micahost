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
  monthlyCapVnd,
  payByPlayHourlyVnd,
  sessionExtendPriceVnd,
  sessionPriceForRamVnd,
  suggestedMonthlyPriceVnd,
  topupBonusVnd,
} from './pricing';

const cfg = DEFAULT_PRICING_CONFIG;

test('session tiers by RAM: 3h 8/14/20/26k, 5h = 1.5x', () => {
  expect(sessionPriceForRamVnd(2, 3, cfg)).toBe(8_000);
  expect(sessionPriceForRamVnd(4, 3, cfg)).toBe(8_000);
  expect(sessionPriceForRamVnd(6, 3, cfg)).toBe(14_000);
  expect(sessionPriceForRamVnd(8, 3, cfg)).toBe(14_000);
  expect(sessionPriceForRamVnd(12, 3, cfg)).toBe(20_000);
  expect(sessionPriceForRamVnd(16, 3, cfg)).toBe(26_000);
  expect(sessionPriceForRamVnd(4, 5, cfg)).toBe(12_000);
  expect(sessionPriceForRamVnd(8, 5, cfg)).toBe(21_000);
  expect(sessionPriceForRamVnd(12, 5, cfg)).toBe(30_000);
  expect(sessionPriceForRamVnd(16, 5, cfg)).toBe(39_000);
  // Không bán buổi 1h rẻ hơn block 3h (sàn buổi).
  expect(sessionPriceForRamVnd(4, 1, cfg)).toBe(8_000);
  // Override admin thắng mặc định.
  expect(sessionPriceForRamVnd(4, 3, cfg, 12_000)).toBe(12_000);
});

test('extend +1h by RAM 2-6.5k, never the session floor', () => {
  expect(sessionExtendPriceVnd(4, 1, cfg)).toBe(2_000);
  expect(sessionExtendPriceVnd(8, 1, cfg)).toBe(3_500);
  expect(sessionExtendPriceVnd(12, 1, cfg)).toBe(5_000);
  expect(sessionExtendPriceVnd(16, 1, cfg)).toBe(6_500);
  expect(sessionExtendPriceVnd(4, 2, cfg)).toBe(4_000);
});

test('pay-by-play hourly ladder + 30-day cap ladder + disk fee table', () => {
  expect(payByPlayHourlyVnd(0.5, cfg)).toBe(50);
  expect(payByPlayHourlyVnd(1, cfg)).toBe(100);
  expect(payByPlayHourlyVnd(2, cfg)).toBe(200);
  expect(payByPlayHourlyVnd(3, cfg)).toBe(280);
  expect(payByPlayHourlyVnd(4, cfg)).toBe(360);
  expect(payByPlayHourlyVnd(6, cfg)).toBe(520);
  expect(payByPlayHourlyVnd(8, cfg)).toBe(680);
  expect(payByPlayHourlyVnd(10, cfg)).toBe(840);
  expect(payByPlayHourlyVnd(12, cfg)).toBe(1_000);
  expect(payByPlayHourlyVnd(16, cfg)).toBe(1_240);
  // Trong khung đã duyệt: 4GB 350-400/trần 89-99k, 8GB 650-700/159-179k,
  // 16GB 1.200-1.300/299-349k.
  expect(monthlyCapVnd(4, cfg)).toBe(95_000);
  expect(monthlyCapVnd(8, cfg)).toBe(169_000);
  expect(monthlyCapVnd(16, cfg)).toBe(319_000);
  expect(monthlyCapVnd(2, cfg)).toBe(55_000);
  expect(diskFeeMonthlyForRamVnd(2, cfg)).toBe(3_000);
  expect(diskFeeMonthlyForRamVnd(4, cfg)).toBe(5_000);
  expect(diskFeeMonthlyForRamVnd(6, cfg)).toBe(7_000);
  expect(diskFeeMonthlyForRamVnd(8, cfg)).toBe(9_000);
  expect(diskFeeMonthlyForRamVnd(12, cfg)).toBe(13_000);
  expect(diskFeeMonthlyForRamVnd(16, cfg)).toBe(17_000);
});

test('monthly ladder equals cap ladder, CS2 surcharge, 32GB not publishable', () => {
  expect(suggestedMonthlyPriceVnd(2, cfg)).toBe(55_000);
  expect(suggestedMonthlyPriceVnd(3, cfg)).toBe(75_000);
  expect(suggestedMonthlyPriceVnd(4, cfg)).toBe(95_000);
  expect(suggestedMonthlyPriceVnd(6, cfg)).toBe(135_000);
  expect(suggestedMonthlyPriceVnd(8, cfg)).toBe(169_000);
  expect(suggestedMonthlyPriceVnd(10, cfg)).toBe(209_000);
  expect(suggestedMonthlyPriceVnd(12, cfg)).toBe(249_000);
  expect(suggestedMonthlyPriceVnd(16, cfg)).toBe(319_000);
  expect(suggestedMonthlyPriceVnd(4, cfg, 'cs2')).toBe(145_000);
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
  const merged = mergePricingConfig({ session3hVnd: { le4Gb: 18_000 }, hourlyLadderVnd: { '4': -5 } });
  expect(merged.session3hVnd.le4Gb).toBe(18_000);
  expect(merged.session3hVnd.gb16).toBe(26_000); // phần không sửa giữ mặc định
  expect(merged.hourlyLadderVnd['4']).toBe(360); // số âm bị loại
  // Cấu hình cũ đã lưu (trước duyệt giá) vẫn thắng mặc định mới: seed
  // không ghi đè giá admin đã đặt, operator áp preset để chuyển đổi.
  const legacy = mergePricingConfig({ session3hVnd: { le4Gb: 20_000, gb6To8: 25_000, gb12: 35_000, gb16: 45_000 } });
  expect(legacy.session3hVnd.le4Gb).toBe(20_000);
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
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES ('pricing-game', 'hosting', 'game', 'Minecraft Giá', '2 vCPU', '4 GB', '20 GB', 'test', 95000, '["Singapore"]', 1, 0,
     '{"eggId":"minecraft-paper","dockerImage":"itzg/minecraft-server:2026.1.0"}', 0)`).run();
  rental.setSessionProvisionForTests(async () => ({ triggered: false, status: 'pending' }));
  db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES
    ('bank_name', 'Test Bank', 0), ('bank_bin', '970422', 0),
    ('account_number', '1234567890', 0), ('account_name', 'Test Account', 0)`).run();
  shop.seedCatalog();
  shop.seedPromoCoupons(); // seedCatalog có cờ module-global khi test đổi DB
});

afterAll(() => {
  rental.setSessionProvisionForTests(null);
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('admin pricing config persists and drives session price', () => {
  expect(pricing.getPricingConfig().session3hVnd.le4Gb).toBe(8_000);
  pricing.savePricingConfig({
    ...pricing.getPricingConfig(),
    session3hVnd: { ...pricing.getPricingConfig().session3hVnd, le4Gb: 22_000 },
  });
  expect(rental.sessionPriceVnd('4 GB', 3)).toBe(22_000);
  pricing.savePricingConfig(pricing.DEFAULT_PRICING_CONFIG);
  expect(rental.sessionPriceVnd('4 GB', 3)).toBe(8_000);
});

test('promo coupons seeded; first-month guard once per account, first month only', () => {
  const codes = database().query<{ code: string; enabled: number }, []>(
    "SELECT code, enabled FROM coupons WHERE code IN ('THANGDAU25', 'CODEMINI50', 'CODEMINI9K') ORDER BY code",
  ).all();
  expect(codes).toEqual([
    { code: 'CODEMINI50', enabled: 1 },
    { code: 'THANGDAU25', enabled: 1 },
  ]);
  // -25% chỉ tháng đầu: kỳ 3 tháng 285k -> giảm 25% của 95k.
  const ok = shop.evaluateCoupon('THANGDAU25', 285_000, 'game', {
    accountId, termMonths: 3, productId: 'pricing-game',
  });
  expect(ok).toMatchObject({ valid: true, discountAmount: 23_750 });
  // Chưa đăng nhập / sai dòng dịch vụ bị chặn.
  expect(shop.evaluateCoupon('THANGDAU25', 95_000, 'game', {}).valid).toBe(false);
  expect(shop.evaluateCoupon('CODEMINI50', 9_000, 'game', { accountId }).valid).toBe(false);
  const mini = shop.evaluateCoupon('CODEMINI50', 9_000, 'code', {
    accountId, termMonths: 1, productId: 'code-discord-bot-node-mini',
  });
  expect(mini).toMatchObject({ valid: true, discountAmount: 4_500, finalAmount: 4_500 });
  // Đã có đơn game trả tiền -> không còn là đơn đầu.
  database().query(`INSERT INTO orders
    (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'pricing-game', 'Minecraft Giá', 'hosting', 'game', 'Singapore', '-', '4 GB', '-', 1, 95000, 95000, 'active', ?)`)
    .run(crypto.randomUUID(), account2Id, Date.now());
  expect(shop.evaluateCoupon('THANGDAU25', 95_000, 'game', {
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

test('first session promo 4k once, then full RAM price; split math integer VND', () => {
  const first = rental.createRentalSession({
    hostAccountId: accountId, productId: 'pricing-game', durationHours: 3, splitCount: 1,
  });
  expect(first.total_amount).toBe(4_000);
  rental.payShareWithWallet(first.id, accountId);
  const second = rental.createRentalSession({
    hostAccountId: accountId, productId: 'pricing-game', durationHours: 3, splitCount: 1,
  });
  expect(second.total_amount).toBe(8_000);
  rental.cancelRentalSession(second.id, accountId);
});

test('session split shares at new prices stay integer VND, host absorbs remainder', () => {
  // Buổi 8.000 chia 3: bạn bè 2.666, chủ 2.668 — tổng đúng 8.000.
  expect(rental.splitShares(8_000, 3)).toEqual({ friendShare: 2_666, hostShare: 2_668 });
  expect(rental.splitShares(8_000, 4)).toEqual({ friendShare: 2_000, hostShare: 2_000 });
  expect(rental.splitShares(4_000, 4)).toEqual({ friendShare: 1_000, hostShare: 1_000 });
});

test('seed defaults: fresh game/code drafts carry approved prices, admin price preserved', () => {
  const db = database();
  shop.seedCodeCatalogDrafts(db); // seedCatalog có cờ once khi chạy chung suite
  const game = db.query<{ monthly_price: number }, []>(
    "SELECT monthly_price FROM catalog_products WHERE id LIKE 'game-%' AND ram = '4 GB' AND is_template = 1 LIMIT 1",
  ).get();
  if (game) expect(game.monthly_price).toBe(95_000);
  const mini = db.query<{ monthly_price: number; ram: string }, []>(
    "SELECT monthly_price, ram FROM catalog_products WHERE id = 'code-discord-bot-node-mini'",
  ).get();
  expect(mini).toMatchObject({ monthly_price: 9_000, ram: '512 MB' });
  const free = db.query<{ monthly_price: number; ram: string }, []>(
    "SELECT monthly_price, ram FROM catalog_products WHERE id = 'code-discord-bot-node-free'",
  ).get();
  expect(free).toMatchObject({ monthly_price: 0, ram: '256 MB' });
  // Giá admin đã đặt không bị seed ghi đè.
  db.query("UPDATE catalog_products SET monthly_price = 123456, enabled = 1, is_template = 0 WHERE id = 'code-discord-bot-node-mini'").run();
  shop.seedCodeCatalogDrafts(db);
  const after = db.query<{ monthly_price: number }, []>(
    "SELECT monthly_price FROM catalog_products WHERE id = 'code-discord-bot-node-mini'",
  ).get();
  expect(after?.monthly_price).toBe(123_456);
});
