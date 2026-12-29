import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatVndLang, intlLocale } from '../src/lib/i18n';
import { PAYPAL_CURRENCIES, SUPPORTED_FIATS, convertVndToFiat, formatFiat } from './payments';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

// Comp34 (2026-12-28): languages/currency/international customers.
// Competitors publish it: Shockbyte (crawl 5h) PayPal/Paymentwall/card,
// website/support in NL/EN/DE/FR/ES per listing (crawl <1h); Apex
// (crawl 3h listing) PayPal/Stripe cards, EN site with DE/ES sections,
// USD storefront; BisectHosting (crawl 17h) cards/PayPal/Apple Pay/
// Google Pay/Paysafecard; Sparked Host (crawl 3h listing) card/PayPal/
// crypto/Paysafecard; KingHost VN (crawl 1d) VND prices, VietQR, panel
// + support in Vietnamese 24/7, no international card/PayPal needed.
// Micahost truth: UI VI/EN only (default VI, no Accept-Language
// auto-detect, no third language), bilingual transactional email,
// ticket VI/EN 08:30-22:30 GMT+7; prices/wallet/invoices VND only
// (EN only changes thousands separator, no display-currency picker);
// VietQR needs a VN bank; PayPal/crypto only when shown on the invoice,
// converted from VND at the admin-configured FX rate + fee % shown
// before confirm (not a live market rate; PayPal has no VND); signup
// asks no country, no country/VPN block; all times Asia/Ho_Chi_Minh
// GMT+7, dates dd/mm/yyyy in both languages, no per-account timezone.
describe('comp34 language/currency/international truth anchored to code', () => {
  test('only vi/en languages, default vi, no browser auto-detect', () => {
    const i18n = read('src/lib/i18n.ts');
    expect(i18n).toContain("export type Lang = 'vi' | 'en';");
    expect(i18n).toContain("return 'vi';");
    expect(i18n).not.toMatch(/accept-language|navigator\.language/i);
    expect(intlLocale('vi')).toBe('vi-VN');
    expect(intlLocale('en')).toBe('en-GB'); // hunt67: en-US printed MM/DD, FAQ promises dd/mm
  });

  test('prices are VND in both languages; EN only regroups thousands', () => {
    expect(formatVndLang(20000, 'vi')).toBe('20.000 ₫');
    expect(formatVndLang(20000, 'en')).toBe('20,000 ₫');
    // PayPal cannot settle VND; conversion starts from the VND total.
    expect(PAYPAL_CURRENCIES).not.toContain('VND' as never);
    expect(SUPPORTED_FIATS[0]).toBe('VND');
    expect(convertVndToFiat(20000, 'VND')).toBe(20000);
    expect(formatFiat(20000, 'VND')).toContain('₫');
    const payments = read('server/payments.ts');
    expect(payments).toContain('getFxRates()'); // admin-configured rate, not live FX
  });

  test('times are pinned to Vietnam timezone, dates day-first', () => {
    for (const rel of ['src/components/CustomerWorkspace.astro', 'src/components/GameServerPanel.astro', 'src/components/TicketThread.astro']) {
      expect(read(rel)).toContain("timeZone: 'Asia/Ho_Chi_Minh'");
    }
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toMatch(/day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Asia\/Ho_Chi_Minh'/);
  });

  test('FAQ q25 + order/account notes publish the truth VI+EN', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('q25:');
    expect(vi).toContain('giao diện chỉ có tiếng Việt và English, giá/ví/hóa đơn chỉ tính bằng VNĐ, mọi mốc giờ theo giờ Việt Nam (GMT+7)');
    expect(vi).toContain('không chặn đăng ký/đăng nhập theo quốc gia hay VPN');
    expect(vi).toContain('không phải tỷ giá thị trường trực tiếp');
    expect(en).toContain('q25:');
    expect(en).toContain('the interface is Vietnamese and English only, prices/wallet/invoices are VND only');
    expect(en).toContain('does not block sign-up/sign-in by country or VPN');
    expect(en).toContain('that is not a live market rate');
    // a24 filter count stays truthful after q25 lands.
    expect(vi).toContain('chỉ lọc 35 câu hiện có');
    expect(en).toContain('only filters these 35 questions');
    // Payment heading no longer promises PayPal while it is gated off.
    expect(vi).toContain("paymentHeading: 'Cách thanh toán'");
    expect(en).toContain("paymentHeading: 'Ways to pay'");
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('[m.landing.faq.q25, m.landing.faq.a25]');
    const order = read('src/pages/order/index.astro');
    expect(order).toContain('data-order-locale-note');
    expect(order).toContain('pc.localeShort');
    const account = read('src/components/CustomerWorkspace.astro');
    expect(account).toContain('data-order-locale-note');
    expect(account).toContain('pricingCompareCopy.localeShort');
    expect(account).toContain('data-mobile-locale-tag');
    expect(read('src/lib/locales/surfaces-vi.ts')).toContain('chỉ VI/EN · giá VNĐ · giờ GMT+7');
    expect(read('src/lib/locales/surfaces-en.ts')).toContain('VI/EN only · VND prices · GMT+7 times');
  });
});
