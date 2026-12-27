/// <reference path="../src/env.d.ts" />
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Ux28 (2026-12-28): coupon/promo comprehension, mobile.
// Walk found: guest applying the published THANGDAU25 got a generic
// "invalid" (anti-oracle shaping swallowed the sign-in reason);
// mobile sticky total stayed pre-coupon after async apply; switching
// to pay-by-play/Free silently deleted a typed code; a code held by
// the buyer's own unpaid order read as burned forever; a rejected
// coupon at submit vanished on redirect behind a generic banner;
// EN feedback leaked the Vietnamese server description; coupon box
// summary/input/apply were under 44px on desktop; Free-plan validate
// said "plan unavailable"; wallet preview under the bonus threshold
// never said where the bonus starts. No new promo system.
const dir = mkdtempSync(join(tmpdir(), 'micahost-ux28-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
let db = accounts.database();
const location = shop.listLocations()[0];
const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

function insertAccount(email: string) {
  return Number(db.query(
    'INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, ?, ?, ?)',
  ).run(email, 'test', 'customer', 5_000_000).lastInsertRowid);
}

beforeAll(() => {
  accounts.closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'ux28.sqlite');
  db = accounts.database();
  shop.seedCatalog();
  shop.seedPromoCoupons(db);
  shop.savePaymentSettings({
    bank_name: 'Test Bank', bank_bin: '', account_number: '1234567890',
    account_name: 'Test', note: '',
  });
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at, provision_config)
    VALUES ('ux28-game', 'hosting', 'game', 'ux28-game', '2 vCPU', '4 GB', '20 GB', '-', 99000, ?, 1, 0, 0, ?)
    ON CONFLICT(id) DO UPDATE SET monthly_price = 99000, locations = excluded.locations, enabled = 1`)
    .run(JSON.stringify([location]), JSON.stringify({ dockerImage: 'example/mc:1', eggId: 'minecraft-paper' }));
});
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

describe('ux28 coupon comprehension anchored', () => {
  test('held-by-own-unpaid reads as a 2h hold, used reads as used, promo flag set', () => {
    const held = insertAccount('ux28-held@micahost.demo');
    const order = shop.createOrder(held, 'ux28-game', location, 1, '11111111-2222-4333-8444-555555555555', '', 'THANGDAU25', '', false);
    expect(order.amount).toBe(74_250);
    const heldResult = shop.evaluateCoupon('THANGDAU25', 99_000, 'game',
      { accountId: held, termMonths: 1, productId: 'ux28-game', monthlyPriceVnd: 99_000 });
    expect(heldResult.valid).toBe(false);
    if (!heldResult.valid) {
      expect(heldResult.error).toContain('đang được giữ cho đơn chưa thanh toán của bạn (tối đa 2 giờ)');
      expect(heldResult.error).toContain('Thanh toán hoặc hủy đơn đó');
    }
    // Pay it: now the code is genuinely used, not held.
    shop.payInvoiceWithBalance(order.invoiceId, held);
    const usedResult = shop.evaluateCoupon('THANGDAU25', 99_000, 'game',
      { accountId: held, termMonths: 1, productId: 'ux28-game', monthlyPriceVnd: 99_000 });
    expect(usedResult.valid).toBe(false);
    if (!usedResult.valid) expect(usedResult.error).toContain('đã dùng mã đó rồi');

    const fresh = insertAccount('ux28-fresh@micahost.demo');
    const ok = shop.evaluateCoupon('THANGDAU25', 99_000, 'game',
      { accountId: fresh, termMonths: 1, productId: 'ux28-game', monthlyPriceVnd: 99_000 });
    expect(ok.valid).toBe(true);
    if (ok.valid) {
      expect(ok.firstMonthPromo).toBe(true);
      expect(ok.discountAmount).toBe(24_750);
    }
  });

  test('guest specificity: published promos + plan facts, unpublished stays generic', () => {
    const route = read('src/pages/api/coupons/validate.ts');
    expect(route).toContain('PROMO_COUPON_CODES');
    expect(route).toContain('guestSpecific');
    expect(route).toContain("couponError('coupon free plan', lang)");
    expect(route).toContain('đang được giữ');
    expect(route).toContain('This coupon needs an order of at least');
    const errVi = read('src/lib/locales/errors-vi.ts');
    const errEn = read('src/lib/locales/errors-en.ts');
    expect(errVi).toContain("'coupon free plan': 'Mã giảm giá không áp dụng cho gói Free.");
    expect(errEn).toContain("'coupon free plan': 'Coupons do not apply to the Free plan.");
  });

  test('customer order: sticky sync, cleared-code notice, localized feedback, aria', () => {
    const ws = read('src/components/CustomerWorkspace.astro');
    expect(ws).toContain("window.dispatchEvent(new Event('mica:order-updated'));");
    expect(ws).toContain('data-coupon-cleared');
    expect(ws).toContain('couponClearedPbp');
    expect(ws).toContain('couponClearedFree');
    expect(ws).toContain('isFreePlan');
    expect(ws).toContain('couponBoxLabel');
    expect(ws).toContain('aria-describedby="checkout-coupon-hint checkout-coupon-feedback"');
    expect(ws).toContain("couponInput?.setAttribute('aria-invalid', 'true')");
    // EN feedback must not compose from the VI server description.
    expect(ws).not.toContain('${data.description ||');
    expect(ws).toContain('couponFirstMonthNote');
    expect(ws).toContain('data-topup-bonus-hint');
    const vi = read('src/lib/locales/customer-vi.ts');
    const en = read('src/lib/locales/customer-en.ts');
    expect(vi).toContain("couponBoxLabel: 'Mã giảm giá — có mã thì nhập ở đây'");
    expect(en).toContain("couponBoxLabel: 'Coupon code — enter it here if you have one'");
    expect(vi).toContain("repeatSub: 'từ ngày kích hoạt · không gồm mã tháng đầu'");
    expect(en).toContain("repeatSub: 'from activation · first-month code not included'");
    expect(vi).toContain('mã của bạn vẫn được giữ ở ô mã giảm giá');
    expect(en).toContain('your code is kept in the coupon box');
    expect(vi).toContain('topupBonusThresholdHint');
    expect(en).toContain('topupBonusThresholdHint');
  });

  test('public order + submit redirect keep the code and name the box', () => {
    const pub = read('src/pages/order/index.astro');
    expect(pub).toContain('c.order.couponBoxLabel');
    expect(pub).toContain('Mã tháng đầu cần đăng nhập mới áp được');
    expect(pub).toContain('First-month codes need sign-in');
    expect(pub).toContain('data-coupon-first-month-suffix');
    expect(pub).toContain('aria-describedby="pub-coupon-hint pub-coupon-msg"');
    const section = read('src/pages/customer/[...section].astro');
    expect(section).toContain("params.set('coupon', keptCoupon)");
    expect(section).toContain("'#checkout-coupon'");
  });

  test('session/bundle/renewal say no coupon; targets at least 44px', () => {
    const vi = read('src/lib/locales/surfaces-vi.ts');
    const en = read('src/lib/locales/surfaces-en.ts');
    expect(vi).toContain('Buổi chơi không nhập mã giảm giá.');
    expect(vi).toContain('Gói buổi không nhập mã giảm giá.');
    expect(en).toContain('Play sessions take no coupon code.');
    expect(en).toContain('Session bundles take no coupon code.');
    const ws = read('src/components/CustomerWorkspace.astro');
    expect(ws).toContain('không áp lại mã tháng đầu');
    expect(ws).toContain('the first-month code does not apply again');
    expect(read('src/styles/workspace/base.css')).toContain(
      '.gp-checkout-extra > summary { display: flex; align-items: center; gap: 7px; min-height: 48px;');
    const features = read('src/styles/workspace/features.css');
    expect(features).toContain('.gp-coupon-row input { min-height: 44px;');
    expect(features).toContain('.gp-coupon-row button { min-height: 44px; }');
  });
});
