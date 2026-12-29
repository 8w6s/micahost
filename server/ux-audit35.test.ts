import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { splitLegalText } from '../src/lib/legal-links';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// UX35 (2026-12-28): mobile comprehension of security reporting,
// after comp36 (FAQ q27) + hunt69 (subject redacted in email,
// privateNote truth, terms §3 route, no safe harbor/bounty).
// Friction: FAQ/contact linked a blank ticket form, so the reporter
// had to retype the [Bảo mật] tag, pick Technical and invent the
// body structure from a wall of text; the form itself never mentioned
// security reporting; subject-vs-body and split-into-replies guidance
// lived only in q27, not where the reporter writes; a closed
// security ticket's "new ticket" lost the tag/department; the locked
// login message told users to email support even when no support
// email is configured; privateNote rendered 11px dim.
describe('ux35 security reporting comprehension', () => {
  test('prefill query linkifies same-site, label drops the query', () => {
    const parts = splitLegalText('gửi tại /customer/support/new/?department=Technical&subject=%5BB%E1%BA%A3o%20m%E1%BA%ADt%5D%20 nhé');
    const link = parts.find((p) => p.href);
    expect(link?.href).toBe('/customer/support/new/?department=Technical&subject=%5BB%E1%BA%A3o%20m%E1%BA%ADt%5D%20');
    expect(link?.text).toBe('/customer/support/new/');
    // Query cannot smuggle an off-site or glued target.
    expect(splitLegalText('https://evil.example/customer/support/new/?department=Technical').some((p) => p.href)).toBe(false);
    // Round6: a truncated external query value does not linkify at all.
    expect(splitLegalText('/customer/support/new/?next=https://evil.example/').some((p) => p.href)).toBe(false);
  });

  test('FAQ q27 and contact deep-link the pre-tagged Technical form', () => {
    expect(read('src/lib/locales/vi.ts')).toContain('subject=%5BB%E1%BA%A3o%20m%E1%BA%ADt%5D%20');
    expect(read('src/lib/locales/en.ts')).toContain('subject=%5BSecurity%5D%20');
    expect(read('src/lib/locales/legal-vi.ts')).toContain('department=Technical&subject=%5BB');
    expect(read('src/lib/locales/legal-en.ts')).toContain('department=Technical&subject=%5BSecurity%5D%20');
    expect(read('src/components/LegalPage.astro')).toContain("part.href.split('?')[0]");
  });

  test('ticket form guides security reporters at the point of writing', () => {
    const ws = read('src/components/CustomerWorkspace.astro');
    expect(ws).toContain('isSecurityTicketSubject(ticketSubjectPrefill)');
    expect(ws).toContain('data-ticket-security-guide');
    expect(ws).toContain('c.support.securityGuideSubject');
    expect(ws).toContain('c.support.securityGuideSplit');
    expect(ws).toContain('c.support.securityPrefillLink');
    expect(ws).toContain('ticketIsSecurity ? c.support.securityBodyPlaceholder');
    for (const f of ['src/lib/locales/customer-vi.ts', 'src/lib/locales/customer-en.ts']) {
      const s = read(f);
      for (const k of ['securityPrefillLink', 'securityGuideTitle', 'securityGuideSubject', 'securityGuideBody', 'securityGuideSplit', 'securitySubjectPlaceholder', 'securityBodyPlaceholder']) {
        expect(s).toContain(k);
      }
      expect(s).toMatch(/5[.,]000/);
    }
    const css = read('src/styles/workspace/base.css');
    expect(css).toContain('.ticket-security-guide');
    expect(css).toContain('.ticket-security-link a { display: inline-flex; align-items: center; min-height: 44px;');
    // privateNote is the visibility warning: readable size/contrast.
    expect(css).toContain('.client-form-foot small { color: var(--muted); font-size: 13px; line-height: 1.6; }');
  });

  test('security thread keeps split guidance; closed reopens pre-tagged', () => {
    const thread = read('src/components/TicketThread.astro');
    expect(thread).toContain('isSecurityTicketSubject(ticket.subject)');
    expect(thread).toContain('data-ticket-security-reply-hint');
    expect(thread).toContain('href={newTicketHref}');
    // Old subject (vuln summary) is never copied into the reopen URL.
    expect(thread).not.toContain('subject=${encodeURIComponent(ticket.subject)}');
    expect(read('src/lib/locales/vi.ts')).toContain('securityReplyHint');
    expect(read('src/lib/locales/en.ts')).toContain('securityReplyHint');
  });

  test('locked login only promises support email when one is configured', () => {
    const auth = read('src/components/AuthForm.astro');
    expect(auth).toContain('resolveSupportEmail(process.env.MICAHOST_SUPPORT_EMAIL) ? t.errBanned : t.errBannedNoEmail');
    expect(read('src/lib/locales/vi.ts')).toContain('errBannedNoEmail');
    expect(read('src/lib/locales/en.ts')).toContain('errBannedNoEmail');
  });
});
