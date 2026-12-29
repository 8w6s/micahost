import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Ux23 (2026-12-28): mobile-first price/total/fee comprehension at pay
// points after comp24+hunt57. Fixes anchored here: order summaries
// (public + customer) lacked the gross plan-price row, so discount /
// coupon / setup rows never visibly summed to the total; public order
// had no tax note and an unexplained disabled wallet checkbox when the
// balance was short; coupon fields never said coupons skip the setup
// fee and feedback was not announced; renewal term prices hid the term
// discount % and the no-setup-recharge truth; PayPal/crypto quote
// banners showed the full invoice amount on partially paid invoices
// while the gateway charges only the remainder; wallet top-up never
// previewed the exact credited amount incl. the VietQR bonus. Plain
// VI+EN, no price changes.
describe('ux-audit23 price/total/fee comprehension', () => {
  const pub = read('src/pages/order/index.astro');
  const cw = read('src/components/CustomerWorkspace.astro');
  const vi = read('src/lib/locales/customer-vi.ts');
  const en = read('src/lib/locales/customer-en.ts');

  test('both order summaries show gross plan price row that sums to total', () => {
    expect(pub).toContain('data-pub-plan-row');
    expect(pub).toContain('currency(initialTermCalc.grossSubtotal)');
    expect(pub).toContain('data-pub-plan-price');
    expect(cw).toContain('data-summary-plan-row');
    expect(cw).toContain('currency(initialTermCalc.grossSubtotal)');
    // JS keeps the row in sync on plan/term/custom changes.
    expect(pub).toContain("'[data-pub-plan-price]'");
    expect(cw).toContain("'[data-summary-plan-price]'");
    expect(vi).toContain("planPriceRowLabel: 'Giá gói'");
    expect(en).toContain("planPriceRowLabel: 'Plan price'");
  });

  test('public order carries tax note, term-labelled total, wallet shortfall', () => {
    expect(pub).toContain('data-order-tax-note');
    expect(pub).toContain('{pc.taxShort}');
    expect(pub).toContain('data-pub-total-term');
    expect(pub).toContain('data-pub-wallet-short');
    expect(pub).toContain('walletShortPrefix');
  });

  test('coupon hint says plan-only; feedback is announced', () => {
    expect(pub).toContain('c.order.couponPlanOnlyHint');
    expect(cw).toContain('c.order.couponPlanOnlyHint');
    expect(pub).toContain('data-pub-coupon-msg role="status" aria-live="polite"');
    expect(cw).toContain('data-coupon-feedback role="status" aria-live="polite"');
    expect(vi).toContain('không giảm phí cài đặt');
    expect(en).toContain('not the setup fee');
  });

  test('renewal options name term discount and no setup recharge', () => {
    expect(cw).toContain('data-renewal-no-setup');
    expect(cw).toContain('không tính lại phí cài đặt một lần');
    expect(cw).toContain('the one-time setup fee is not charged again');
    expect(cw).toContain('termDiscountPrefix} 15%');
  });

  test('gateway quote banners show remainder on partial invoices', () => {
    expect(cw).toContain('invoicePartialPaid > 0 ? c.invoices.remainingAmountLabel : c.invoices.originalAmount');
    expect(cw).toContain('invoicePartialPaid > 0 ? c.invoices.remainingAmountLabel : c.invoices.invoiceValue');
    expect(cw).toContain('currency(invoiceRemainingAmount(invoice))');
    expect(vi).toContain("remainingAmountLabel: 'Còn thiếu'");
    expect(en).toContain("remainingAmountLabel: 'Still due'");
  });

  test('wallet top-up previews exact credited amount incl. VietQR bonus', () => {
    expect(cw).toContain('data-topup-preview');
    expect(cw).toContain('data-topup-bonus-bps');
    expect(cw).toContain('Math.floor(amount * bps / 10_000)');
    expect(cw).toContain('Trả bằng VietQR: ví nhận');
    expect(cw).toContain('Paying by VietQR: wallet receives');
  });
});
