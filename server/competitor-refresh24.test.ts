import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp24 (2026-12-28): prices, taxes, fees and VAT invoice (hóa đơn GTGT).
// Competitors publish the tax basis: VinaHost's Minecraft VPS page
// (crawl 1 day) states prices exclude 10% VAT and checkout offers an
// invoice option; MDIGI game hosting (crawl 1 day) states prices
// exclude VAT and full VAT invoices are issued; Comugi (crawl 15
// hours) publishes a price/VAT policy — listed prices exclude VAT,
// checkout splits tax lines to the exact VietQR total, and a legal
// VAT e-invoice is issued automatically on payment; VMST (crawl 5
// hours) advertises full 10% VAT invoices with ex-VAT prices.
// Micahost truth: no VAT/tax line exists anywhere in pricing — order
// charge = term price (after term discount) + one-time setup fee
// (coupon on plan price only), renewal = term price only, invoice
// amount = that charge exactly, so VietQR/wallet total shown is the
// total paid. Exceptions shown before paying: scratch-card top-up
// credits part of face value (default 82%), PayPal may add a gateway
// fee percent. Mismatch fixed: the paid-invoice print sheet called
// itself an automatically issued "electronic invoice" (hóa đơn điện
// tử) while it is an internal payment receipt with no seller tax
// code or VAT breakdown; no VAT invoice is issued, including on
// ticket request. No legal status invented, no price change.
const dir = mkdtempSync(join(tmpdir(), 'micahost-comp24-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const pricing = await import('./pricing');
const payments = await import('./payments');
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

describe('comp24 price/tax/fee truth anchored to code', () => {
  test('term charge has no tax line; setup fee is first-order only', () => {
    expect(shop.calculateTermCharge(95_000, 1)).toEqual({
      grossSubtotal: 95_000, rate: 0, termDiscount: 0, finalSubtotal: 95_000,
    });
    expect(shop.calculateTermCharge(95_000, 12).finalSubtotal).toBe(969_000);
    const orders = read('server/shop/orders.ts');
    // charge = term price + setup; coupon applies to plan price only.
    expect(orders).toContain('let charge = baseCharge + setupFee;');
    expect(orders).toContain('charge = evaluated.finalAmount + setupFee;');
    expect(orders).toContain('evaluateCoupon(normalizedCoupon, baseCharge');
    // Invoice amount is exactly that charge — nothing added at payment.
    expect(orders).toContain(".run(invoiceId, orderId, accountId, number, charge, dueAt, now, periodEnd);");
    const shopSrc = read('server/shop.ts');
    // Renewal invoices are term price only (no setup fee again).
    expect(shopSrc).toContain('const amount = calculateTermCharge(service.monthly_price, service.term_months).finalSubtotal;');
    // No VAT/tax computation in the money paths.
    for (const src of [orders, read('server/pricing.ts')]) {
      expect(src).not.toMatch(/\bvat\b|gtgt/i);
    }
  });

  test('fee exceptions are real and disclosed before paying', () => {
    // Scratch-card top-up credits part of face value (default 82%).
    expect(pricing.DEFAULT_PRICING_CONFIG.cardTopupCreditBps).toBe(8_200);
    expect(pricing.cardTopupCreditVnd(20_000)).toBe(16_400);
    // VietQR top-up bonus exists and is VietQR-only.
    expect(pricing.topupBonusVnd(100_000, 'vietqr')).toBe(2_000);
    expect(pricing.topupBonusVnd(100_000, 'card')).toBe(0);
    // PayPal quote can add a gateway fee percent on top.
    const quote = payments.computePaypalQuote(100_000, {
      enabled: true, mode: 'live', client_id: 'x', client_secret: 'y',
      webhook_id: '', currency: 'VND', fee_percent: 5,
    } as never);
    expect(quote?.feePercent).toBe(5);
    const noFee = payments.computePaypalQuote(100_000, {
      enabled: true, mode: 'live', client_id: 'x', client_secret: 'y',
      webhook_id: '', currency: 'VND', fee_percent: 0,
    } as never);
    expect((quote?.amount ?? 0)).toBeGreaterThan(noFee?.amount ?? 0);
    // Customer invoice surface shows the gateway fee percent.
    expect(read('src/components/CustomerWorkspace.astro')).toContain('paypalQuote.feePercent');
  });

  test('copy publishes total-is-total and no-VAT-invoice, receipt is not an e-invoice', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    const legalVi = read('src/lib/locales/legal-vi.ts');
    const legalEn = read('src/lib/locales/legal-en.ts');
    const surfVi = read('src/lib/locales/surfaces-vi.ts');
    const surfEn = read('src/lib/locales/surfaces-en.ts');
    const customer = read('src/components/CustomerWorkspace.astro');
    const admin = read('src/components/AdminCommerce.astro');
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));

    expect(index).toContain('[m.landing.faq.q15, m.landing.faq.a15]');
    for (const s of [vi, legalVi]) {
      expect(s).toContain('không cộng thêm thuế GTGT (VAT)');
      expect(s).toContain('chưa xuất hóa đơn GTGT');
      expect(s).toContain('không phải hóa đơn GTGT');
      expect(s).not.toContain('đã bao gồm VAT');
      expect(s).not.toContain('đã gồm thuế GTGT');
    }
    for (const s of [en, legalEn]) {
      expect(s).toContain('adds no VAT');
      expect(s).toContain('does not currently issue VAT');
      expect(s).toContain('not a VAT invoice');
      expect(s).not.toContain('VAT included');
      expect(s).not.toContain('including VAT');
    }
    expect(vi).toContain('chỉ tính ở đơn đầu, không tính lại khi gia hạn');
    expect(legalVi).toContain('mã giảm giá áp dụng trên giá gói, không áp dụng trên phí cài đặt');
    expect(surfVi).toContain('taxShort:');
    expect(surfVi).toContain('chưa xuất hóa đơn GTGT');
    expect(surfEn).toContain('taxShort:');
    expect(surfEn).toContain('no VAT invoice yet');
    expect(customer).toContain('data-order-tax-note');
    expect(customer).toContain('data-mobile-tax-tag');
    // Print sheet (customer + admin) is a receipt, not an e-invoice.
    for (const s of [customer, admin]) {
      expect(s).toContain('Biên nhận thanh toán');
      expect(s).toContain('không phải hóa đơn GTGT');
      expect(s).not.toContain('Hóa đơn điện tử được xuất');
      expect(s).not.toContain('Electronic invoice generated');
    }
  });
});
