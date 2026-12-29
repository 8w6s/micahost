import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_PRICING_CONFIG,
  PROMO_COUPON_CODE_MINI,
  PROMO_COUPON_FIRST_MONTH,
  cardTopupCreditVnd,
  topupBonusVnd,
} from './pricing';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp29 (2026-12-28): referral / affiliate / coupon / promo / loyalty.
// Competitors publish it: VN hosting Tino (crawl 5 hours) 30% affiliate
// + 10% tier-2 incl. renewals; VPSTTT (crawl 2 hours) 17% affiliate or
// 100k per referred paying user, friend gets 200k credit; DNCloud
// (crawl 1 day) lifetime commission 20/10/5/2% with 90-day cookie;
// MONA Cloud (crawl 8 hours) 20% year one then 10% for life. Global
// game hosting: Sparked Host (crawl 2-10 hours) 10% recurring forever,
// $30 minimum payout; Shockbyte (crawl 2 hours) 70% of first month
// plus an exclusive 25% coupon to share; PlayNHost (crawl 11 hours)
// referral credit 25% of the friend's first order; PaperChunk (crawl
// <1 hour) friend 10% off first month, referrer €1 per monthly payment.
// Micahost truth: no referral/affiliate/loyalty system at all — invite
// links are split-bill/wake/recipe only. What exists: two seeded
// first-month coupons (THANGDAU25 game -25%, CODEMINI50 Code Mini to
// 4,500 ₫), once per account on the first paid game/code order, one
// code per order, first-month amount only, never setup/renewal/
// upgrade/session/bundle/free; term discount stacks separately; first
// session ≤4GB/3h 4,000 ₫ once for accounts that never paid a session
// or bundle; bundle discounts 5/10/15%; VietQR top-up bonus +2% from
// 100,000 ₫, scratch card credits 82% with no bonus, split-bill QR
// earns no bonus, wallet balance is non-cashable. Mismatches fixed:
// session copy said "new accounts", coupon placeholder invented a
// MICA20 example code, bundle top-up note hid the VietQR-only bonus.
describe('comp29 referral/affiliate/coupon/promo truth anchored to code', () => {
  test('no referral/affiliate/loyalty system exists in server code', () => {
    const accounts = read('server/accounts.ts');
    expect(accounts).not.toContain('referral');
    expect(accounts).not.toContain('affiliate');
    expect(accounts).not.toContain('loyalty');
    const serverFiles = readdirSync(join(import.meta.dir))
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    for (const f of serverFiles) {
      const src = readFileSync(join(import.meta.dir, f), 'utf8');
      expect(src.toLowerCase()).not.toContain('affiliate');
      expect(src.toLowerCase()).not.toContain('loyalty');
    }
    // Invite surfaces that exist are split-bill / wake / recipe only.
    expect(read('server/session-rental.ts')).toContain('invite_code');
    expect(read('src/lib/locales/surfaces-vi.ts')).toContain('link mời chia tiền chỉ để bạn bè trả phần buổi của họ');
  });

  test('seeded promo coupons: scope, once-per-account, first paid order', () => {
    expect(PROMO_COUPON_FIRST_MONTH).toBe('THANGDAU25');
    expect(PROMO_COUPON_CODE_MINI).toBe('CODEMINI50');
    const cfg = DEFAULT_PRICING_CONFIG;
    expect(cfg.promo.firstMonthDiscountPercent).toBe(25);
    expect(cfg.promo.codeMiniFirstMonthVnd).toBe(4_500);
    // Seeded enabled with no expiry / no max uses; admin can toggle off.
    const shop = read('server/shop.ts');
    expect(shop).toContain('export function seedPromoCoupons');
    expect(shop).toContain("VALUES (?, ?, ?, ?, 0, 0, ?, 0, 0, NULL, 1, ?)");
    const evaluate = read('server/shop/coupons-audit.ts');
    expect(evaluate).toContain("row.enabled !== 1");
    expect(evaluate).toContain('row.expires_at !== null && row.expires_at <= Date.now()');
    expect(evaluate).toContain("code === promoFirst && panelType !== 'game'");
    expect(evaluate).toContain("code === promoMini && panelType !== 'code'");
    expect(evaluate).toContain("prod.code_tier === 'mini'");
    expect(evaluate).toContain('Mã ưu đãi tháng đầu chỉ dùng một lần cho mỗi tài khoản.');
    expect(evaluate).toContain('Mã ưu đãi chỉ dành cho đơn game/code đầu tiên của tài khoản.');
    // Session/free/pay-by-play/refunded prior orders keep eligibility.
    expect(evaluate).toContain("o.panel_type IN ('game', 'code')");
    expect(evaluate).toContain("<> 'pay_by_play'");
    // Discount base is one monthly list price, not the whole term.
    expect(evaluate).toContain('options.monthlyPriceVnd');
  });

  test('one code per order; never setup, renewal, session, bundle or free', () => {
    const orders = read('server/shop/orders.ts');
    // Single coupon_code column and setup fee added back undiscounted.
    expect(orders).toContain('charge = evaluated.finalAmount + setupFee;');
    expect(orders).toContain("throw new Error('free tier is one month, no coupon')");
    // Unpaid coupon order holds the code for 2 hours.
    expect(orders).toContain('const dueAt = now + (appliedCoupon ? 2 : 24) * 60 * 60 * 1000;');
    // Sessions/bundles take no coupon at all.
    expect(read('server/session-rental.ts').toLowerCase()).not.toContain('coupon');
    // Term discount is a separate, stacking calculation.
    const shop = read('server/shop.ts');
    expect(shop).toContain('export const TERM_DISCOUNT_RATES');
    expect(shop).toContain('3: 0.05');
    expect(shop).toContain('6: 0.10');
    expect(shop).toContain('12: 0.15');
    // Repeat/renewal row in the summary excludes the coupon discount.
    const ws = read('src/components/CustomerWorkspace.astro');
    expect(ws).toContain("setText(summary, '[data-summary-repeat-total]', formatVnd(termCalc.finalSubtotal));");
  });

  test('first-session promo and bundle discounts match published copy', () => {
    const cfg = DEFAULT_PRICING_CONFIG;
    expect(cfg.promo.firstSessionEnabled).toBe(true);
    expect(cfg.promo.firstSessionVnd).toBe(4_000);
    expect(cfg.bundleDiscountBps).toEqual({ sessions5: 500, sessions10: 1_000, sessions20: 1_500 });
    const sessions = read('server/session-rental.ts');
    expect(sessions).toContain('input.durationHours === 3');
    expect(sessions).toContain('ramGb <= 4');
    expect(sessions).toContain('export function firstSessionPromoEligible');
    // A prior bundle purchase also uses up the first-session offer.
    expect(sessions).toContain('FROM session_bundles');
    // Copy no longer claims "new accounts" only.
    expect(read('src/lib/locales/surfaces-vi.ts')).not.toContain('cho tài khoản mới');
    expect(read('src/lib/locales/surfaces-en.ts')).not.toContain('for new accounts');
    expect(read('src/lib/locales/surfaces-vi.ts')).toContain('chưa từng trả tiền buổi/gói buổi');
  });

  test('wallet bonus/card truth: VietQR-only bonus, non-cashable balance', () => {
    const cfg = DEFAULT_PRICING_CONFIG;
    expect(cfg.topupBonusMinVnd).toBe(100_000);
    expect(cfg.topupBonusBps).toBe(200);
    expect(cfg.cardTopupCreditBps).toBe(8_200);
    expect(topupBonusVnd(100_000, 'vietqr', cfg)).toBe(2_000);
    expect(topupBonusVnd(99_999, 'vietqr', cfg)).toBe(0);
    expect(topupBonusVnd(100_000, 'card', cfg)).toBe(0);
    expect(cardTopupCreditVnd(20_000, cfg)).toBe(16_400);
    // Split-bill share QR earns no top-up bonus (snapshot 0).
    expect(read('server/session-rental.ts')).toContain('QR phần chia buổi không hưởng bonus nạp ví');
    // Wallet copy states non-cashable + no referral program.
    const ws = read('src/components/CustomerWorkspace.astro');
    expect(ws).toContain('không rút thành tiền mặt; nạp thẻ cào và QR chia tiền buổi không được tặng thêm VietQR');
    expect(ws).toContain('There is no referral, affiliate or loyalty-points program yet.');
    expect(read('src/lib/locales/customer-vi.ts')).toContain('Số dư ví đã nạp không rút lại thành tiền mặt');
  });

  test('copy surfaces: FAQ q20, order notes, sticky tag, terms, placeholder', () => {
    expect(read('src/lib/locales/vi.ts')).toContain("q20: 'Giới thiệu bạn bè, affiliate, tích điểm và mã giảm giá hoạt động thế nào?'");
    expect(read('src/lib/locales/en.ts')).toContain("q20: 'How do friend referrals, affiliates, loyalty points and coupon codes work?'");
    expect((read('src/pages/index.astro') + read('src/components/FaqSection.astro'))).toContain('[m.landing.faq.q20, m.landing.faq.a20]');
    const vi = read('src/lib/locales/surfaces-vi.ts');
    const en = read('src/lib/locales/surfaces-en.ts');
    for (const src of [vi, en]) {
      expect(src).toContain('promoShort:');
      expect(src).toContain('codePromoShort:');
      expect(src).toContain('promoStickyTag:');
      expect(src).toContain('THANGDAU25');
      expect(src).toContain('CODEMINI50');
    }
    const ws = read('src/components/CustomerWorkspace.astro');
    expect(ws).toContain('data-order-promo-note');
    expect(ws).toContain('data-mobile-promo-tag');
    expect(read('src/lib/locales/legal-vi.ts')).toContain('chưa có chương trình giới thiệu bạn bè, affiliate/hoa hồng hay tích điểm thành viên');
    expect(read('src/lib/locales/legal-en.ts')).toContain('does not currently run a friend-referral, affiliate/commission or loyalty-points program');
    // Placeholder no longer invents an example code that does not exist.
    expect(read('src/lib/locales/customer-vi.ts')).not.toContain('VD: MICA20');
    expect(read('src/lib/locales/customer-en.ts')).not.toContain('e.g. MICA20');
  });
});
