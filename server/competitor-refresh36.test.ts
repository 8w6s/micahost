import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

// Comp36 (2026-12-28): security disclosure / vulnerability reporting.
// Absence verified first: FAQ q1-q26, terms/privacy/refund/SLA/contact
// and public copy had no WCAG/accessibility statement, no security
// disclosure route, no subprocessor list, no age/minor rule, no
// chargeback wording; service credits already live on the SLA page
// and IPv6 is already answered in q16 + terms, so those two were out.
// Competitors publish it: Shockbyte (crawl 3h) has a /security bug
// bounty page, reports to security@shockbyte.com, scope = main site +
// panel + discord subdomain, CVSS severity, $100-$3000 payouts, no
// third-party disclosure, abuse removes eligibility. VN: TrumVPS bug
// bounty page updated 2026-12-21 (crawl 1d), 500k-5,000k VND by
// severity, in scope = site + client area, out of scope = other
// customers' VPS/IPs/data and third-party systems, own-account testing
// only, keep details private until fixed, good-faith safe harbor,
// report by email with [Bug Bounty] subject, ack in 2 business days.
// Micahost truth: NO security.txt, NO security@ mailbox, NO bounty,
// NO safe-harbor carve-out (terms section 3 bans unauthorized port
// scanning / password guessing / DDoS outright). Only channels: a
// client-area ticket (account required, departments are Services /
// Billing / Technical / Other, body capped at 5000 chars, no file
// attachments) or the support email, which only exists when
// MICAHOST_SUPPORT_EMAIL is configured to a monitored inbox.
describe('comp36 security-disclosure truth anchored to code', () => {
  test('no security.txt, no security mailbox, ticket is the only always-on channel', () => {
    expect(existsSync(join(root, 'public/.well-known/security.txt'))).toBe(false);
    expect(existsSync(join(root, 'public/security.txt'))).toBe(false);
    const accounts = read('server/accounts.ts');
    expect(accounts).toContain("const departments = ['Dịch vụ', 'Thanh toán', 'Kỹ thuật', 'Khác'];");
    expect(accounts).toContain('body.length > 5000');
    const contact = read('src/pages/contact/index.astro');
    expect(contact).toContain('resolveSupportEmail(process.env.MICAHOST_SUPPORT_EMAIL)');
    // Section 2 (direct channels) is hidden without a support email,
    // so the security paragraph must live in section 1.
    expect(contact).toContain('page.sections.slice(0, 1)');
  });

  test('terms ban the testing a safe harbor would carve out', () => {
    const legalVi = read('src/lib/locales/legal-vi.ts');
    expect(legalVi).toContain('quét cổng trái phép, dò mật khẩu (brute-force/credential stuffing)');
    const legalEn = read('src/lib/locales/legal-en.ts');
    expect(legalEn.toLowerCase()).toContain('port scanning');
  });

  test('FAQ q27 + contact copy publish the truth VI+EN', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('Phát hiện lỗ hổng bảo mật thì báo ở đâu?');
    expect(vi).toContain('chưa có chương trình thưởng lỗ hổng (bug bounty), chưa có hộp thư security@ riêng và chưa có file /.well-known/security.txt');
    expect(vi).toContain('link đã điền sẵn phòng Kỹ thuật và thẻ [Bảo mật]');
    expect(vi).toContain('Ticket tối đa năm nghìn ký tự và chưa đính kèm tệp được');
    expect(vi).toContain('chưa công bố ngoại lệ nghiên cứu thiện chí (safe harbor)');
    expect(vi).toContain('chưa cam kết thời gian xác nhận riêng cho báo cáo bảo mật');
    expect(en).toContain('Where do I report a security vulnerability?');
    expect(en).toContain('there is no bug bounty program, no dedicated security@ mailbox and no /.well-known/security.txt file yet');
    expect(en).toContain('pre-fills the Technical department and the [Security] subject tag');
    expect(en).toContain('Tickets are capped at five thousand characters with no file attachments yet');
    expect(en).toContain('has not published a good-faith research (safe harbor) exception');
    // a24 filter count stays truthful after q27 lands.
    expect(vi).toContain('chỉ lọc 35 câu hiện có');
    expect(en).toContain('only filters these 35 questions');
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('[m.landing.faq.q27, m.landing.faq.a27]');
    expect(index).toContain('href="#faq-q27"');
    const legalVi = read('src/lib/locales/legal-vi.ts');
    const legalEn = read('src/lib/locales/legal-en.ts');
    expect(legalVi).toContain('Báo lỗ hổng bảo mật: Micahost chưa có hộp thư security@ riêng');
    expect(legalVi).toContain('/faq/#faq-q27');
    expect(legalEn).toContain('Reporting a security vulnerability: Micahost has no dedicated security@ mailbox');
    expect(legalEn).toContain('/faq/#faq-q27');
  });
});
