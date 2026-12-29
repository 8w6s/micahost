import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

// Comp37 (2026-12-28): accessibility / WCAG statement.
// Absence verified first: FAQ q1-q27, terms/privacy/refund/SLA/contact
// and public copy had no accessibility/WCAG statement, no subprocessor
// list, no age/minor rule, no chargeback wording; data residency is
// already partly answered (q6 Singapore location, q25 region) and
// custom-domain/SSL already surfaces in the panel, so those were out.
// Age/minor and chargeback need a policy decision, a subprocessor list
// would name providers not yet contracted — accessibility is the one
// topic publishable from code truth alone.
// Competitors publish it: Hostinger accessibility statement (revised
// 2025-09-02, crawl 7d) aims at WCAG 2.2 AA, currently partially
// conformant, lists audit findings, barrier reports to support email.
// HiTechCloud VN (published 2026-12-18, crawl 2d) takes WCAG 2.1 AA as
// its reference target. OVHcloud (statement updated 2025-12-23, crawl
// 1d) declares itself non-compliant with RGAA, 40.74% of criteria met.
// Micahost truth: NO accessibility statement page, NO WCAG conformance
// claim, NO independent audit, NO real screen-reader pass (internal
// DOM/ARIA/keyboard check 2026-12-27 only). What exists: skip links,
// focus-visible outlines, labelled icon buttons/navs, img alt, token
// contrast guarded by src/lib/a11y.test.ts, global reduced-motion
// kill-switch, arrow-key selects/tabs, zoom not locked. Known limits:
// console/log aria-live="off", wide tables scroll sideways, disabled
// controls faded, Turnstile + OAuth sign-in are third-party UI.
describe('comp37 accessibility truth anchored to code', () => {
  test('no accessibility statement page; the features q28 names exist', () => {
    expect(existsSync(join(root, 'src/pages/accessibility'))).toBe(false);
    expect(existsSync(join(root, 'public/accessibility.html'))).toBe(false);
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('class="skip-link" href="#main"');
    expect(index).not.toContain('maximum-scale');
    expect(index).not.toContain('user-scalable=no');
    const css = read('src/styles/global.css');
    expect(css).toContain(':focus-visible');
    expect(css).toContain('@media (prefers-reduced-motion: reduce)');
    // Contrast claim is guarded, not just asserted in copy.
    expect(existsSync(join(root, 'src/lib/a11y.test.ts'))).toBe(true);
  });

  test('known limitations q28 discloses are real in code', () => {
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain('role="log" aria-live="off"');
    // Third-party bot check whose accessibility Micahost cannot control.
    expect(existsSync(join(root, 'src/components/TurnstileWidget.astro'))).toBe(true);
    const contact = read('src/pages/contact/index.astro');
    expect(contact).toContain('resolveSupportEmail(process.env.MICAHOST_SUPPORT_EMAIL)');
    // Section 1 always shows, so the barrier paragraph must live there.
    expect(contact).toContain('page.sections.slice(0, 1)');
  });

  test('FAQ q28 + contact copy publish the truth VI+EN', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('Micahost có đạt WCAG không?');
    expect(vi).toContain('chưa có tuyên bố trợ năng (accessibility statement) riêng và chưa khẳng định đạt WCAG 2.2 mức AA');
    expect(vi).toContain('chưa kiểm tra bằng trình đọc màn hình thật như NVDA, VoiceOver hay TalkBack');
    expect(vi).toContain('console và log server không tự đọc từng dòng mới');
    expect(vi).toContain('kiểm tra chống bot Turnstile');
    expect(vi).toContain('link đã điền sẵn thẻ [Trợ năng] ở tiêu đề');
    expect(en).toContain('Does Micahost meet WCAG?');
    expect(en).toContain('has no separate accessibility statement yet and does not claim to meet WCAG 2.2 level AA');
    expect(en).toContain('no testing with a real screen reader such as NVDA, VoiceOver or TalkBack');
    expect(en).toContain('do not announce each new line to a screen reader');
    expect(en).toContain('the Turnstile bot check');
    expect(en).toContain('pre-fills the [Accessibility] subject tag');
    // a24 filter count stays truthful after q28 lands.
    expect(vi).toContain('chỉ lọc 35 câu hiện có');
    expect(en).toContain('only filters these 35 questions');
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('[m.landing.faq.q28, m.landing.faq.a28]');
    expect(index).toContain('href="#faq-q28"');
    const legalVi = read('src/lib/locales/legal-vi.ts');
    const legalEn = read('src/lib/locales/legal-en.ts');
    expect(legalVi).toContain('Rào cản trợ năng: Micahost chưa có tuyên bố trợ năng riêng');
    expect(legalVi).toContain('/faq/#faq-q28');
    expect(legalEn).toContain('Accessibility barriers: Micahost has no separate accessibility statement yet');
    expect(legalEn).toContain('/faq/#faq-q28');
  });
});
