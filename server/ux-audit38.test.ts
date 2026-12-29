import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDataTicketSubject } from './support-notifications';
import { legalEn } from '../src/lib/locales/legal-en';
import { legalVi } from '../src/lib/locales/legal-vi';
import { en } from '../src/lib/locales/en';
import { vi } from '../src/lib/locales/vi';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// UX38 (2026-12-28): mobile comprehension of data sharing /
// subprocessors, after comp38 (FAQ q29 + privacy section 4 truth),
// hunt71 (payloads) and ux37 (section drawer). Friction measured in
// Chrome at 390px: privacy section 4 was one 2,960-char paragraph
// (1,782px tall, 0 bullets, 12 categories chained by semicolons);
// FAQ a29 repeated it as a 1,272px middle paragraph; its /privacy/
// link rendered as a raw path and landed at the page top, not
// section 4; and the [Dữ liệu]/[Data] ticket prefill had none of
// the point-of-writing guidance security (ux35) and accessibility
// (ux36) get — no guide, no placeholders, no plain-form prefill
// link, no thread hint, no contact paragraph. Truth unchanged: no
// named subprocessor list, no template DPA, no advance notice.
describe('ux38 data-sharing comprehension', () => {
  test('data subject detection follows the published tag, not bare generic words', () => {
    expect(isDataTicketSubject('[Dữ liệu] Server Minecraft')).toBe(true);
    expect(isDataTicketSubject('[Data] Which parties apply?')).toBe(true);
    expect(isDataTicketSubject('[Subprocessor] danh sách')).toBe(true);
    expect(isDataTicketSubject('DPA cho công ty mình')).toBe(true);
    expect(isDataTicketSubject('subprocessor list please')).toBe(true);
    // A bare generic opener is a data-loss report, not a DPA question.
    expect(isDataTicketSubject('Dữ liệu server bị mất')).toBe(false);
    expect(isDataTicketSubject('Data loss after restart')).toBe(false);
    expect(isDataTicketSubject('[Bảo mật] Khu vực khách hàng')).toBe(false);
    expect(isDataTicketSubject('Server không khởi động được')).toBe(false);
  });

  test('privacy section 4 scans as summary + category bullets, VI+EN', () => {
    for (const legal of [legalVi, legalEn]) {
      const sec = legal.privacy.sections[3];
      expect(sec.id).toBe('sharing');
      expect(sec.navLabel).toBeTruthy();
      expect(sec.bullets?.length).toBe(12);
      // No wall paragraph left: summary + lead-in only.
      for (const p of sec.paragraphs) expect(p.length).toBeLessThan(700);
      for (const b of sec.bullets ?? []) expect(b.length).toBeLessThan(700);
      // Summary carries the negative truth + prefill before the list.
      expect(sec.paragraphs[0]).toContain('/faq/#faq-q29');
      expect(sec.paragraphs[0]).toContain('/customer/support/new/?department=Technical&subject=');
    }
    expect(legalVi.privacy.sections[3].navLabel).toBe('Bên thứ ba & DPA');
    expect(legalEn.privacy.sections[3].navLabel).toBe('Third parties & DPA');
    // Drawer label matches the FAQ topic wording on both pages.
    expect(vi.landing.faqTopicSubprocessors).toBe(legalVi.privacy.sections[3].navLabel);
    expect(en.landing.faqTopicSubprocessors).toBe(legalEn.privacy.sections[3].navLabel);
  });

  test('FAQ a29 deep-links section 4 with a word label and short paragraphs', () => {
    for (const [faq, legal] of [[vi, legalVi], [en, legalEn]] as const) {
      const paras = faq.landing.faq.a29.split('\n\n');
      expect(paras.length).toBeGreaterThanOrEqual(14);
      for (const p of paras) expect(p.length).toBeLessThan(700);
      expect(faq.landing.faq.a29).toContain('/privacy/#sharing');
      expect(faq.landing.faq.a29).not.toContain('trang Bảo mật /privacy/ ');
      expect((legal.links as Record<string, string>)['/privacy/#sharing']).toBeTruthy();
      expect((legal.links as Record<string, string>)['/faq/#faq-q29']).toBeTruthy();
    }
  });

  test('contact carries the data paragraph with prefill, like security/a11y', () => {
    expect(legalVi.contact.sections[0].paragraphs.length).toBe(10); // ux42 dispute + comp43 age (split in two by ux43) + comp44 copyright (split in three by ux44)
    expect(legalEn.contact.sections[0].paragraphs.length).toBe(10); // ux42 dispute + comp43 age (split in two by ux43) + comp44 copyright (split in three by ux44)
    expect(read('src/lib/locales/legal-vi.ts'))
      .toContain('/customer/support/new/?department=Technical&subject=%5BD%E1%BB%AF%20li%E1%BB%87u%5D%20');
    expect(read('src/lib/locales/legal-en.ts'))
      .toContain('/customer/support/new/?department=Technical&subject=%5BData%5D%20');
  });

  test('ticket form guides data questions at the point of writing', () => {
    const ws = read('src/components/CustomerWorkspace.astro');
    expect(ws).toContain('isDataTicketSubject(ticketSubjectPrefill)');
    expect(ws).toContain('data-ticket-data-guide');
    expect(ws).toContain('c.support.dataGuideBody');
    expect(ws).toContain('c.support.dataPrefillLink');
    expect(ws).toContain('ticketIsData ? c.support.dataBodyPlaceholder');
    for (const f of ['src/lib/locales/customer-vi.ts', 'src/lib/locales/customer-en.ts']) {
      const s = read(f);
      for (const k of ['dataPrefillLink', 'dataGuideTitle', 'dataGuideSubject', 'dataGuideBody', 'dataGuideSplit', 'dataSubjectPlaceholder', 'dataBodyPlaceholder']) {
        expect(s).toContain(k);
      }
    }
    const thread = read('src/components/TicketThread.astro');
    expect(thread).toContain('data-ticket-data-reply-hint');
    expect(thread).toContain("'[Data] '");
    expect(read('src/lib/locales/vi.ts')).toContain('dataReplyHint');
    expect(read('src/lib/locales/en.ts')).toContain('dataReplyHint');
  });
});
