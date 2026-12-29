import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// UX33 (2026-12-28): EN/international comprehension on mobile, after
// comp34 + hunt67 (VI/EN default VI, VND only, en-GB dd/mm/yyyy 24h
// GMT+7, PayPal/crypto gated with admin rate + fee on the banner).
// Walked EN home/games/order/invoice quote/panel/account/FAQ q25.
// Friction: EN invoice opened on the VietQR tab (needs a VN bank app)
// with PayPal/crypto hidden; due/expiry/clock showed Vietnam time with
// no GMT+7 label; panel days-left (ceil) disagreed with customer
// (floor) by a day; games/services showed ₫ prices with no "VND"
// anywhere; FAQ chips had no q25 entry; wallet preset copy assumed
// VietQR; crypto network warning read "TRC20 . network only".
describe('ux33 EN/international comprehension', () => {
  test('EN invoice defaults to PayPal/crypto, VI keeps bank, ?tab= wins', () => {
    const cw = read('src/components/CustomerWorkspace.astro');
    expect(cw).toContain("requestedPayTab === 'bank' && bankMethodReady ? 'bank'");
    expect(cw).toContain("lang === 'en' && paypalMethodReady ? 'paypal'");
    expect(cw).toContain("lang === 'en' && cryptoMethodReady ? 'crypto'");
    // Quote banner still shows rate + fee next to the converted total.
    expect(cw).toContain('1 {cryptoQuote.fiat} = {currency(fxRates[cryptoQuote.fiat])}');
    expect(cw).toContain('1 {paypalSettings.currency} = {currency(fxRates[paypalSettings.currency])}');
    expect(cw).toContain('{paypalQuote.feePercent}%');
    expect(cw).toContain('{cryptoSettings?.markup_percent ?? 0}%');
  });

  test('deadlines and clocks carry the GMT+7 label', () => {
    const cw = read('src/components/CustomerWorkspace.astro');
    expect(cw).toContain('{fmtDateTimeVN(invoice.due_at)} (GMT+7)');
    expect(cw).toContain('{fmtDateTimeVN(service.expires_at)} (GMT+7)');
    for (const f of ['src/components/Workspace.astro', 'src/components/PanelWorkspaceFrame.astro']) {
      const s = read(f);
      expect(s).toContain('(GMT+7)');
      expect(s).toContain("timeZone: 'Asia/Ho_Chi_Minh'");
    }
    expect(read('src/components/HostingPanel.astro')).toContain('{fmtDate(service.expires_at)} (GMT+7)');
    expect(read('src/components/GameServerPanel.astro')).toContain('${formattedExpiresDate} (GMT+7)');
  });

  test('panel days-left uses customer floor semantics, spelled out in EN', () => {
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain("import { daysUntilStamp } from '../lib/next-action';");
    expect(panel).toContain('Math.max(0, daysUntilStamp(expiresTimestamp))');
    expect(panel).not.toContain('Math.ceil((expiresTimestamp');
    expect(panel).toContain("'expires today'");
    expect(panel).toContain("'1 day left'");
    expect(panel).not.toContain('d left');
    expect(read('src/components/HostingPanel.astro')).toContain('Math.floor((service.expires_at - now) / 86_400_000)');
  });

  test('games/services name the currency; FAQ chip reaches q25', () => {
    expect(read('src/lib/locales/surfaces-en.ts')).toContain("priceCurrencyNote: 'Prices in VND (₫) · all times GMT+7'");
    expect(read('src/lib/locales/surfaces-vi.ts')).toContain('priceCurrencyNote:');
    expect(read('src/lib/locales/en.ts')).toContain("priceCurrencyNote: 'Prices in VND (₫) · all times GMT+7'");
    expect(read('src/lib/locales/vi.ts')).toContain('priceCurrencyNote:');
    expect(read('src/pages/games/index.astro')).toContain('data-price-currency-note');
    expect(read('src/pages/services/index.astro')).toContain('data-price-currency-note');
    expect((read('src/pages/index.astro') + read('src/components/FaqSection.astro'))).toContain('href="#faq-q25">{m.landing.faqTopicLocale}');
    expect(read('src/lib/locales/en.ts')).toContain("faqTopicLocale: 'Language, currency & time'");
    expect(read('src/lib/locales/vi.ts')).toContain('faqTopicLocale:');
  });

  test('wallet/crypto copy does not assume VietQR or break punctuation', () => {
    const en = read('src/lib/locales/customer-en.ts');
    const vi = read('src/lib/locales/customer-vi.ts');
    expect(en).toContain('create the top-up invoice below and choose a payment method on it');
    expect(en).not.toContain('create the VietQR below');
    expect(vi).not.toContain('tạo mã VietQR ở dưới');
    expect(en).toContain("wrongNetworkWarnPrefix: 'Send only via'");
    expect(en).toContain("wrongNetworkWarnSuffix: 'Wrong network may cause permanent loss.'");
  });

  test('account states language/currency/time; toggle active is not colour-only', () => {
    expect(read('src/components/Workspace.astro')).toContain('data-account-locale');
    expect(read('src/lib/locales/en.ts')).toContain('all times GMT+7, dates dd/mm/yyyy');
    expect(read('src/lib/locales/vi.ts')).toContain('localeValue:');
    const css = read('src/styles/global.css');
    expect(css).toContain('.lang-toggle .active { color: var(--accent); font-weight: 800; text-decoration: underline;');
    expect(css).toContain('.lang-toggle { display: inline-flex;');
    expect(css).toContain('height: 40px; padding: 0 11px;');
    expect(css).toContain('.lang-toggle { height: 44px; }');
    // Mobile: toggle in the header row (one tap from the VI default),
    // in-menu copy hidden at the collapse breakpoint (no duplicate).
    expect(read('src/components/PublicHeader.astro')).toContain('className="header-lang-mobile"');
    expect(css).toContain('.header-lang-mobile { display: inline-flex; order: 2; margin-left: auto; }');
    expect(css).toContain('.product-nav-actions .lang-toggle { display: none; }');
  });
});
