import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isCopyrightTicketSubject } from './support-notifications';
import { en } from '../src/lib/locales/en';
import { vi } from '../src/lib/locales/vi';
import { legalEn } from '../src/lib/locales/legal-en';
import { legalVi } from '../src/lib/locales/legal-vi';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// UX44 (2026-12-28): mobile comprehension of copyright/DMCA
// surfaces, after comp44 (FAQ q35 + terms s3 + contact truth: no
// registered DMCA agent, no mailbox/takedown/counter-notice form,
// no removal SLA, Other ticket [Bản quyền]/[Copyright]) and hunt77
// (ticket guide, suspended .micasnap 7-day export + backup,
// terminated closes both, recipe 3-report/7-day auto-hide).
// Friction measured before the fix: FAQ a35 was 7 wall paragraphs,
// longest 897 chars VI / 975 EN, with where-to-report buried after
// the no-agent sentence; terms s3 copyright bullet and contact
// first copyright paragraph were single blocks; the guide body
// bullet was 577/616 chars; recipe reportHidden did not say hiding
// is not a licence finding. Truth unchanged: no invented DMCA
// agent, SLA, counter-notice process or repeat-infringer policy.
describe('ux44 copyright/DMCA comprehension', () => {
  test('copyright subject detection follows the tag, not mid-sentence mentions', () => {
    expect(isCopyrightTicketSubject('[Bản quyền] World sao chép')).toBe(true);
    expect(isCopyrightTicketSubject('[Copyright] Copied world')).toBe(true);
    expect(isCopyrightTicketSubject('DMCA takedown request')).toBe(true);
    // Appeal / generic mentions must not hijack the form guide.
    expect(isCopyrightTicketSubject('Kháng cáo: plugin của tôi không vi phạm bản quyền')).toBe(false);
    expect(isCopyrightTicketSubject('Hỏi về giấy phép plugin và bản quyền nhạc nền')).toBe(false);
    expect(isCopyrightTicketSubject('Server bị lag khi đông người')).toBe(false);
    expect(isCopyrightTicketSubject('[Tuổi] Khóa tài khoản của con')).toBe(false);
  });

  test('FAQ a35 leads with where/what to send, short paragraphs VI+EN', () => {
    for (const a35 of [vi.landing.faq.a35, en.landing.faq.a35]) {
      const paras = a35.split(/\n\n+/);
      expect(paras.length).toBeGreaterThanOrEqual(20);
      for (const para of paras) expect(para.length).toBeLessThanOrEqual(300);
      const actionAt = paras.findIndex((p) => p.includes('department=Other'));
      expect(actionAt).toBe(0);
      const sendAt = paras.findIndex((p) => p.includes('Gửi gì') || p.includes('What to send'));
      expect(sendAt).toBeGreaterThanOrEqual(0);
      expect(sendAt).toBeLessThanOrEqual(3);
    }
    // No agent/form/SLA/counter-notice, stated plainly.
    expect(vi.landing.faq.a35).toContain('chưa đăng ký đại diện DMCA (designated agent) với Văn phòng Bản quyền Hoa Kỳ');
    expect(vi.landing.faq.a35).toContain('chưa có hộp thư bản quyền/DMCA riêng, form yêu cầu gỡ nội dung, form phản đối (counter-notice) hay cam kết thời gian gỡ cố định');
    expect(vi.landing.faq.a35).toContain('chưa có quy trình khôi phục nội dung theo mốc phản đối kiểu DMCA (10–14 ngày làm việc)');
    expect(en.landing.faq.a35).toContain('has not registered a DMCA designated agent with the U.S. Copyright Office');
    expect(en.landing.faq.a35).toContain('no dedicated copyright/DMCA mailbox, takedown form, counter-notice form, or promised fixed removal time yet');
    expect(en.landing.faq.a35).toContain('no DMCA-style counter-notice restoration timeline (10-14 business days)');
    // Suspended export/backup vs terminated closes both (hunt77).
    expect(vi.landing.faq.a35).toContain('mặc định tới 7 ngày sau ngày hết hạn');
    expect(vi.landing.faq.a35).toContain('Dịch vụ đã bị chấm dứt thì không còn xuất .micasnap hay tải bản sao lưu nữa');
    expect(en.landing.faq.a35).toContain('by default until 7 days after expiry');
    expect(en.landing.faq.a35).toContain('Once a service is terminated, neither .micasnap export nor backup download is available');
    // Anchor/chip/count survive.
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('[m.landing.faq.q35, m.landing.faq.a35]');
    expect(index).toContain('href="#faq-q35"');
  });

  test('[Copyright] guide wired, prefill label, collapsed group intact', () => {
    const customer = read('src/components/CustomerWorkspace.astro');
    expect(customer).toContain('data-ticket-copyright-guide');
    expect(customer).toContain('c.support.copyrightPrefillLink');
    expect(customer).toContain("department=Other&subject=${encodeURIComponent(lang === 'en' ? '[Copyright] ' : '[Bản quyền] ')}");
    expect(customer).toContain('<details class="ticket-prefill-group" data-ticket-prefill-group>');
    const thread = read('src/components/TicketThread.astro');
    expect(thread).toContain('data-ticket-copyright-reply-hint');
    const viCust = read('src/lib/locales/customer-vi.ts');
    const enCust = read('src/lib/locales/customer-en.ts');
    expect(viCust).toContain('Mở form đã điền sẵn phòng Khác + thẻ [Bản quyền] (cần tài khoản Micahost)');
    expect(enCust).toContain('Open the form pre-filled with Other + the [Copyright] tag (a Micahost account is required)');
    // Guide body trimmed from the 577/616-char wall bullet.
    for (const src of [viCust, enCust]) {
      const body = src.match(/copyrightGuideBody: '((?:[^'\\]|\\.)*)'/)?.[1] ?? '';
      expect(body.length).toBeGreaterThan(0);
      expect(body.length).toBeLessThan(500);
    }
  });

  test('terms s3 and contact copyright blocks read as short blocks VI+EN', () => {
    for (const legal of [legalVi, legalEn]) {
      const terms = (legal.terms.sections[2].bullets ?? []).filter((b: string) =>
        b.includes('/faq/#faq-q35') || b.startsWith('Báo cáo bản quyền:') || b.startsWith('Copyright reports:'));
      expect(terms.length).toBe(2);
      for (const b of terms) expect(b.length).toBeLessThan(560);
      const contact = legal.contact.sections[0].paragraphs.filter((p: string) =>
        p.includes('/faq/#faq-q35') || p.startsWith('Bản quyền và DMCA:') || p.startsWith('Copyright and DMCA:') ||
        p.startsWith('Nội dung trên server của khách vi phạm quyền') || p.startsWith('If content on a customer server infringes'));
      expect(contact.length).toBe(3);
      for (const p of contact) expect(p.length).toBeLessThan(420);
    }
    // Labelled prefill + faq links exist for drawer/anchor rendering.
    expect(read('src/lib/locales/legal-vi.ts')).toContain('"/customer/support/new/?department=Other&subject=%5BB%E1%BA%A3n%20quy%E1%BB%81n%5D%20": "trang tạo ticket [Bản quyền]"');
    expect(read('src/lib/locales/legal-en.ts')).toContain('"/customer/support/new/?department=Other&subject=%5BCopyright%5D%20": "the [Copyright] ticket page"');
  });

  test('recipe report/hidden copy: hiding is not removal or a licence finding', () => {
    const viS = read('src/lib/locales/surfaces-vi.ts');
    expect(viS).toContain('Báo cáo này chỉ kiểm duyệt công thức — không gỡ nội dung trên server khách và không phải quy trình DMCA');
    expect(viS).toContain('việc ẩn này không gỡ nội dung trên server của khách và không phải kết luận về giấy phép');
    const enS = read('src/lib/locales/surfaces-en.ts');
    expect(enS).toContain('This report only moderates the recipe — it does not remove content from a customer server and is not a DMCA process');
    expect(enS).toContain('hiding it does not remove content from a customer server and is not a finding about any licence');
  });
});
