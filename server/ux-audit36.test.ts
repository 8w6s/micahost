import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isAccessibilityTicketSubject } from './support-notifications';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// UX36 (2026-12-28): mobile comprehension of accessibility, after
// comp37 (FAQ q28 truth) + hunt70 (skip links, 320px reflow, focus
// ring, menu focus, labels). Friction measured in Chrome at
// 390/320/240px: contact's barrier paragraph had no prefill link
// (security's did); the ticket form gave barrier reporters no
// checklist/template and the plain form only linked the security
// prefill; FAQ answer links rendered as raw paths; standalone card
// links were 21-39px tall and inline legal/FAQ links 18px; at 240px
// (200% zoom on a narrow phone) home/services/code clipped content
// behind fixed-px grid floors; /code/ example env inputs were
// disabled but full-opacity, reading as editable. No WCAG claim
// change: q28 still says no level is claimed.
describe('ux36 accessibility comprehension', () => {
  test('barrier subject detection follows the published tag', () => {
    expect(isAccessibilityTicketSubject('[Trợ năng] Trang thanh toán')).toBe(true);
    expect(isAccessibilityTicketSubject('[Accessibility] Checkout')).toBe(true);
    expect(isAccessibilityTicketSubject('tro nang: khong tab duoc')).toBe(true);
    expect(isAccessibilityTicketSubject('[WCAG] focus')).toBe(true);
    expect(isAccessibilityTicketSubject('Server không khởi động được')).toBe(false);
    expect(isAccessibilityTicketSubject('[Bảo mật] Khu vực khách hàng')).toBe(false);
  });

  test('contact barrier paragraph deep-links the pre-tagged form, VI+EN', () => {
    expect(read('src/lib/locales/legal-vi.ts'))
      .toContain('/customer/support/new/?department=Technical&subject=%5BTr%E1%BB%A3%20n%C4%83ng%5D%20');
    expect(read('src/lib/locales/legal-en.ts'))
      .toContain('/customer/support/new/?department=Technical&subject=%5BAccessibility%5D%20');
    // FAQ q28 keeps the same prefill and the no-claim truth.
    expect(read('src/lib/locales/vi.ts')).toContain('chưa khẳng định đạt WCAG');
    expect(read('src/lib/locales/en.ts')).toContain('does not claim to meet WCAG');
  });

  test('ticket form guides barrier reporters at the point of writing', () => {
    const ws = read('src/components/CustomerWorkspace.astro');
    expect(ws).toContain('isAccessibilityTicketSubject(ticketSubjectPrefill)');
    expect(ws).toContain('data-ticket-accessibility-guide');
    expect(ws).toContain('c.support.accessibilityGuideBody');
    expect(ws).toContain('c.support.accessibilityPrefillLink');
    expect(ws).toContain('ticketIsAccessibility ? c.support.accessibilityBodyPlaceholder');
    for (const f of ['src/lib/locales/customer-vi.ts', 'src/lib/locales/customer-en.ts']) {
      const s = read(f);
      for (const k of ['accessibilityPrefillLink', 'accessibilityGuideTitle', 'accessibilityGuideSubject', 'accessibilityGuideBody', 'accessibilityGuideSplit', 'accessibilitySubjectPlaceholder', 'accessibilityBodyPlaceholder']) {
        expect(s).toContain(k);
      }
    }
    const thread = read('src/components/TicketThread.astro');
    expect(thread).toContain('data-ticket-accessibility-reply-hint');
    expect(thread).toContain("'[Accessibility] '");
    expect(read('src/lib/locales/vi.ts')).toContain('accessibilityReplyHint');
    expect(read('src/lib/locales/en.ts')).toContain('accessibilityReplyHint');
  });

  test('FAQ answer links read as words, not raw paths', () => {
    const home = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(home).toContain('m.legal.links as Record<string, string>');
    expect(home).toContain("part.href.split('?')[0]");
  });

  test('standalone links meet the 44px tap floor; inline links grow', () => {
    const css = read('src/styles/global.css');
    expect(css).toContain('.catalog-empty a { display: inline-flex; align-items: center; min-height: 44px;');
    expect(css).toContain('.choice-grid a { display: inline-flex; align-items: center; min-height: 44px;');
    expect(css).toContain('.plans-bottom a { display: inline-flex; align-items: center; min-height: 44px;');
    expect(css).toContain('.service-bottom a { display: inline-flex; align-items: center; min-height: 44px; }');
    expect(css).toContain('a.breadcrumb { display: inline-flex; align-items: center; min-height: 44px; }');
    expect(css).toContain('.faq-inline-link { color: var(--brand); font-weight: 600; overflow-wrap: anywhere; padding-block: 14px; }'); // ux42: 38px -> 46px tap target
    expect(read('src/components/LegalPage.astro')).toContain('padding-block: 14px');
  });

  test('240px reflow: no fixed-px grid floor clips key pages', () => {
    const css = read('src/styles/global.css');
    for (const floor of ['minmax(min(235px, 100%), 1fr)', 'minmax(min(260px, 100%), 1fr)', 'minmax(min(220px, 100%), 1fr)']) {
      expect(css).toContain(floor);
    }
    expect(css).toContain('.hero-facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(180px, 100%), 1fr));');
    expect(css).toContain('.faq-layout > * { min-width: 0; }');
    const pc = read('src/components/PricingCompare.astro');
    expect(pc).toContain('minmax(min(260px, 100%), 5fr) minmax(0, 7fr)');
    expect(pc).toContain('minmax(min(280px, 100%), 1fr)');
  });

  test('disabled example env fields read as not editable', () => {
    const code = read('src/pages/code/index.astro');
    expect(code).toContain('.code-env-field input:disabled { opacity: .55; cursor: not-allowed; border-style: dashed; }');
    expect(code).toContain('aria-describedby="code-env-note"');
    expect(code).toContain('id="code-env-note"');
    expect(code).toContain('role="group" aria-label={t.envCardAria}');
  });
});
