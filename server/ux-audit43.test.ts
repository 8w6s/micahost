import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isAgeTicketSubject } from './support-notifications';
import { en } from '../src/lib/locales/en';
import { vi } from '../src/lib/locales/vi';
import { legalEn } from '../src/lib/locales/legal-en';
import { legalVi } from '../src/lib/locales/legal-vi';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// UX43 (2026-12-28): mobile comprehension of age/parent surfaces,
// after comp43 (FAQ q34 + terms s1 + privacy s1 + contact truth: no
// minimum-age policy, no age check, no parental consent, Billing
// ticket [Tuổi]/[Age]) and hunt76 (a14 email only when /contact/
// shows an address). Friction measured before the fix: FAQ a34 was
// 6 paragraphs, longest 739 chars VI / 740 EN, with the parent
// action buried in paragraph 4; the [Tuổi] form had generic
// placeholders and no guide/thread hint — unlike security (ux35),
// accessibility (ux36), data (ux38), performance (ux39), clone
// (ux40), domain (ux41) and dispute (ux42); terms s1 age bullet,
// privacy s1 and contact age paragraph were single wall blocks.
// Register (AuthForm) has no age field and no copy implying parental
// consent — left unchanged. Truth unchanged: no invented age
// policy, DOB field, parent process or document list.
describe('ux43 age/parent comprehension', () => {
  test('age subject detection follows the published tag, not server-age mentions', () => {
    expect(isAgeTicketSubject('[Tuổi] Khóa tài khoản của con')).toBe(true);
    expect(isAgeTicketSubject('[Age] Lock my child account')).toBe(true);
    expect(isAgeTicketSubject('(Tuoi) Xét hoàn tiền cho con')).toBe(true);
    expect(isAgeTicketSubject('Phụ huynh muốn đóng tài khoản của con')).toBe(true);
    expect(isAgeTicketSubject('Parent or guardian request to stop a service')).toBe(true);
    expect(isAgeTicketSubject('Độ tuổi tối thiểu để mua gói là bao nhiêu?')).toBe(true);
    expect(isAgeTicketSubject('Minimum age to register?')).toBe(true);
    // A server's age is not a child's account; bare generic mentions
    // must not hijack the form guide.
    expect(isAgeTicketSubject('Tuổi của server này là bao lâu?')).toBe(false);
    expect(isAgeTicketSubject('What is the server age / uptime?')).toBe(false);
    expect(isAgeTicketSubject('Server bị lag khi đông người')).toBe(false);
    expect(isAgeTicketSubject('[Tranh chấp] Hóa đơn MICA-1')).toBe(false);
    expect(isAgeTicketSubject('Muốn hỏi về tuổi thọ của ổ cứng')).toBe(false);
  });

  test('FAQ a34 leads with no-age-check + parent action, short paragraphs VI+EN', () => {
    for (const a34 of [vi.landing.faq.a34, en.landing.faq.a34]) {
      const paras = a34.split(/\n\n+/);
      expect(paras.length).toBeGreaterThanOrEqual(16);
      for (const para of paras) expect(para.length).toBeLessThanOrEqual(300);
      const actionAt = paras.findIndex((p) => p.includes('department=Billing'));
      expect(actionAt).toBeGreaterThanOrEqual(0);
      expect(actionAt).toBeLessThanOrEqual(2);
    }
    expect(vi.landing.faq.a34).toContain('Chưa có kiểm tra tuổi ở Micahost');
    expect(vi.landing.faq.a34).toContain('email hoặc tên đăng nhập của tài khoản, số hóa đơn, số tiền, ngày và kênh thanh toán, và yêu cầu cụ thể');
    expect(vi.landing.faq.a34).toContain('chỉ dùng email hỗ trợ khi trang /contact/ đang hiện địa chỉ email');
    expect(vi.landing.faq.a34).toContain('Đừng gửi mật khẩu, mã OTP, mã PIN thẻ cào hay giấy tờ tùy thân vào ticket khi chưa được yêu cầu');
    expect(vi.landing.faq.a34).toContain('Chủ tài khoản chịu trách nhiệm về mọi thao tác bằng tài khoản của mình');
    expect(en.landing.faq.a34).toContain('There is no age check at Micahost yet');
    expect(en.landing.faq.a34).toContain('the account email or username, invoice number, amount, date and payment method, and exactly what you are asking for');
    expect(en.landing.faq.a34).toContain('use a support email only when the /contact/ page shows one');
    expect(en.landing.faq.a34).toContain('Do not send passwords, OTP codes, scratch-card PINs or identity documents in a ticket unless asked');
    expect(en.landing.faq.a34).toContain('The account holder is responsible for everything done with their account');
    // Truth anchors survive (comp43/hunt76): still no policy invented.
    expect(vi.landing.faq.a34).toContain('chưa có chính sách độ tuổi tối thiểu được công bố');
    expect(vi.landing.faq.a34).toContain('chưa công bố quy trình đóng hay xóa tài khoản theo yêu cầu phụ huynh');
    expect(en.landing.faq.a34).toContain('does not currently publish a minimum-age policy');
    expect(en.landing.faq.a34).toContain('has not published a parent-request account closure or deletion process');
  });

  test('terms s1 / privacy s1 / contact age blocks read as short blocks VI+EN', () => {
    for (const legal of [legalVi, legalEn]) {
      const termsAge = (legal.terms.sections[0].bullets ?? []).filter((b: string) =>
        b.includes('/faq/#faq-q34') || b.includes('Độ tuổi và phụ huynh: Micahost hiện') || b.includes('Age and parents: Micahost does not currently'));
      expect(termsAge.length).toBe(2);
      for (const b of termsAge) expect(b.length).toBeLessThan(650);
      const privacyAge = legal.privacy.sections[0].paragraphs.filter((p: string) => p.includes('/faq/#faq-q34') || p.includes('trẻ em và độ tuổi') || p.includes("Children's data and age"));
      expect(privacyAge.length).toBe(2);
      for (const p of privacyAge) expect(p.length).toBeLessThan(400);
      const contactAge = legal.contact.sections[0].paragraphs.filter((p: string) => p.includes('/faq/#faq-q34') || p.includes('Độ tuổi và phụ huynh: Micahost chưa') || p.includes('Age and parents: Micahost does not publish'));
      expect(contactAge.length).toBe(2);
    }
    // Labelled prefill links already exist for both tags/locales.
    const legalViSrc = read('src/lib/locales/legal-vi.ts');
    const legalEnSrc = read('src/lib/locales/legal-en.ts');
    expect(legalViSrc).toContain('"/customer/support/new/?department=Billing&subject=%5BTu%E1%BB%95i%5D%20": "trang tạo ticket [Tuổi]"');
    expect(legalEnSrc).toContain('"/customer/support/new/?department=Billing&subject=%5BAge%5D%20": "the [Age] ticket form"');
  });

  test('[Age] ticket guide is wired like the other tagged formats, Billing department', () => {
    const customer = read('src/components/CustomerWorkspace.astro');
    expect(customer).toContain('data-ticket-age-guide');
    expect(customer).toContain('c.support.ageGuideTitle');
    expect(customer).toContain('c.support.agePrefillLink');
    expect(customer).toContain('c.support.ageSubjectPlaceholder');
    expect(customer).toContain('c.support.ageBodyPlaceholder');
    expect(customer).toContain("department=Billing&subject=${encodeURIComponent(lang === 'en' ? '[Age] ' : '[Tuổi] ')}");
    // Prefill group stays collapsed (ux42) with the age link inside.
    expect(customer).toContain('<details class="ticket-prefill-group" data-ticket-prefill-group>');
    const thread = read('src/components/TicketThread.astro');
    expect(thread).toContain('data-ticket-age-reply-hint');
    expect(thread).toContain('t.ageReplyHint');
    expect(thread).toContain("department=Billing&subject=${encodeURIComponent(lang === 'en' ? '[Age] ' : '[Tuổi] ')}");
    const viCust = read('src/lib/locales/customer-vi.ts');
    const enCust = read('src/lib/locales/customer-en.ts');
    expect(viCust).toContain('chưa có quy trình đóng/xóa tài khoản theo yêu cầu phụ huynh hay danh sách giấy tờ cố định');
    expect(viCust).toContain('Đừng dán mật khẩu, mã OTP, mã PIN thẻ cào hay giấy tờ tùy thân khi chưa được yêu cầu');
    expect(enCust).toContain('has no parent-request account closure/deletion process or fixed document list yet');
    expect(enCust).toContain('Do not paste passwords, OTP codes, scratch-card PINs or identity documents unless asked');
  });

  test('register still collects no age and implies no parental consent', () => {
    const auth = read('src/components/AuthForm.astro');
    expect(auth).not.toContain('name="age"');
    expect(auth).not.toContain('name="dob"');
    expect(auth).not.toContain('type="date"');
    expect(auth.toLowerCase()).not.toContain('phụ huynh đồng ý');
    expect(auth.toLowerCase()).not.toContain('parental consent');
  });
});
