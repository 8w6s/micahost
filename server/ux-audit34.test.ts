import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// UX34 (2026-12-28): mobile comprehension of privacy/cookie truth,
// after comp35 (FAQ q26 + privacy cookie table) and hunt68 (telemetry
// auth-only/path-normalized, logout clears remembered identifier,
// baseline CSP). Walked privacy/FAQ/account/login signed-out at
// 390px. Friction: the 3-column cookie table squeezed the purpose
// column to ~90px (one word per line, cookie names broken mid-word);
// section 5 was last with no anchor/jump and the lead never said
// "no banner"; account data card linked /privacy/ top and never
// mentioned the telemetry running in that very area; signed_out=1
// cleared storage silently with no visible confirmation; Turnstile
// and OAuth exceptions were only explained in privacy/FAQ, not where
// the user meets them.
describe('ux34 privacy/cookie comprehension', () => {
  test('cookie table stacks full-width on mobile with labeled cells', () => {
    const legal = read('src/components/LegalPage.astro');
    expect(legal).toContain('data-label={sec.table!.head[ci]}');
    expect(legal).toContain('@media (max-width: 640px)');
    expect(legal).toContain('.legal-table td[data-label]::before');
    expect(legal).toContain('content: attr(data-label)');
    // UX37: jump chips became the SectionDrawer contents (all
    // sections, 44px rows in global.css); related links keep 44px.
    expect(legal).toContain('<SectionDrawer');
    expect(legal).toContain('min-height: 44px');
    expect(legal).toContain('scroll-margin-top: 96px');
  });

  test('privacy lead answers no-banner up top; sections are anchored', () => {
    const en = read('src/lib/locales/legal-en.ts');
    const vi = read('src/lib/locales/legal-vi.ts');
    expect(en).toContain('No analytics or advertising cookies, so there is no cookie consent banner');
    expect(vi).toContain('Không cookie phân tích hay quảng cáo nên không có banner xin phép cookie');
    for (const s of [en, vi]) {
      expect(s).toContain('"id": "cookies"');
      expect(s).toContain('"id": "retention"');
      expect(s).toContain('"navLabel"');
    }
    expect(read('src/pages/privacy/index.astro')).toContain('navLabel');
    // FAQ q26 deep-links the cookie section, chip reaches q26.
    expect(read('src/lib/locales/en.ts')).toContain('/privacy/#cookies');
    expect(read('src/lib/locales/vi.ts')).toContain('/privacy/#cookies');
    expect((read('src/pages/index.astro') + read('src/components/FaqSection.astro'))).toContain('href="#faq-q26"');
  });

  test('account surfaces telemetry truth and anchored privacy links', () => {
    const ws = read('src/components/Workspace.astro');
    expect(ws).toContain('data-account-telemetry-note');
    expect(ws).toContain('href="/privacy/#cookies"');
    expect(ws).toContain('href="/privacy/#retention"');
    expect(ws).toContain('data-shared-device-note');
    const en = read('src/lib/locales/en.ts');
    const vi = read('src/lib/locales/vi.ts');
    expect(en).toContain('no analytics or ad cookies and no consent banner');
    expect(en).toContain('for 90 days');
    expect(vi).toContain('không banner xin phép');
    expect(vi).toContain('90 ngày');
    expect(en).toContain('On a shared device, sign out when you finish');
    expect(vi).toContain('Dùng máy chung thì xong việc hãy đăng xuất');
  });

  test('signed-out landing confirms visibly and names what stays', () => {
    const auth = read('src/components/AuthForm.astro');
    expect(auth).toContain("searchParams.get('signed_out') === '1'");
    expect(auth).toContain('data-signed-out-note');
    expect(auth).toContain('You are signed out on this device');
    expect(auth).toContain('Bạn đã đăng xuất trên máy này');
    expect(auth).toContain('href="/privacy/#cookies"');
  });

  test('Turnstile/OAuth/PayPal exceptions explained where met', () => {
    const auth = read('src/components/AuthForm.astro');
    expect(auth).toContain('data-oauth-cookie-note');
    expect(auth).toContain('they set their own cookies under their own policies');
    expect(auth).toContain('họ đặt cookie riêng theo chính sách của họ');
    const ts = read('src/components/TurnstileWidget.astro');
    expect(ts).toContain('Bot check by Cloudflare Turnstile');
    expect(ts).toContain('Kiểm tra chống bot của Cloudflare Turnstile');
    expect(read('src/lib/locales/customer-en.ts')).toContain('PayPal sets its own cookies on its pages');
    expect(read('src/lib/locales/customer-vi.ts')).toContain('PayPal đặt cookie riêng trên trang của họ');
  });
});

describe('ux34 readability (user feedback: hard to read)', () => {
  // Contrast computed with WCAG relative-luminance formula, worst case
  // is --surface-hover #1f1f27: muted #a1a1aa 6.38 -> #bcbcc4 8.67;
  // dim #8a8a94 4.79 (barely AA at 11-12px) -> #a6a6b0 6.78;
  // placeholder #83838d 4.36 (below AA) -> var(--dim) 6.78.
  test('muted/dim tokens brightened globally, placeholder uses dim', () => {
    const css = read('src/styles/global.css');
    expect(css).toContain('--muted: #b8bfc8');
    expect(css).toContain('--dim: #a7aeb8');
    expect(css).not.toContain('#83838d');
    expect(read('docs/design-system.md')).toContain('`#b8bfc8`');
  });

  test('body reading text is larger, brighter, looser', () => {
    const css = read('src/styles/global.css');
    expect(css).toContain('.faq-list details p { color: var(--ink-soft); font-size: 15px; line-height: 1.75;');
    expect((read('src/pages/index.astro') + read('src/components/FaqSection.astro'))).toContain('answer.split(/\\n\\n+/)');
    const legal = read('src/components/LegalPage.astro');
    // UX37 loosened legal paragraph line-height 1.75 -> 1.8.
    expect(legal).toContain('.legal-card p { margin: 0; color: var(--ink-soft); font-size: 15px; line-height: 1.8;');
    const base = read('src/styles/workspace/base.css');
    expect(base).toContain('.service-detail-note { margin: 14px 0 0; color: var(--muted); font-size: 14px;');
    expect(base).toContain('.client-alert { margin: 16px 0; padding: 12px 14px;');
    expect(base).toContain('font-size: 14px; line-height: 1.65; }');
    const panel = read('src/styles/game-server-panel.css');
    expect(panel).toContain('.pt-card-hint { margin: 0; font-size: 13px; line-height: 1.6; color: var(--muted); }');
  });
});
