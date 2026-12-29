import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isCopyrightTicketSubject } from './support-notifications';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

// Hunt77 (2026-12-28): adversarial pass over comp44 copyright/DMCA
// truth. No copy promises DMCA compliance/protection, a 24h/72h
// removal time, a DMCA safe harbor, or pre-review of customer
// content — the only "safe harbor" wording is the security-report
// one saying there is none. What was wrong/missing:
// 1. The [Bản quyền]/[Copyright] ticket (Other department) had no
//    point-of-writing guide, placeholders, plain-form prefill entry
//    or thread reply hint, unlike every other published tag
//    (ux35-ux43); a rights holder arriving via the FAQ q35 link saw
//    only the generic form.
// 2. Terms s3 enforcement + the order-page abuseShort told a locked
//    account to email support unconditionally, while FAQ a14/a35
//    correctly condition that on /contact/ currently showing an
//    address (no support email is open until configured).
// 3. FAQ a35 did not state the suspended-service export truth for
//    a copyright suspension (.micasnap inside the download window
//    + ready managed backups; both close on termination), the
//    exact recipe auto-hide rule (3 reports from accounts at
//    least 7 days old; newer reports recorded but not counted),
//    or that Modrinth/recipe installs only check hash/size —
//    not the licence or the customer's right to use the content.
// 4. The addon installer said "Micahost verifies every file"
//    (hash/size vs the Modrinth record only) and the recipe
//    report prompt/hidden/recorded copy did not separate recipe
//    moderation from removing content on a customer server.
// DMCA agent / counter-notice / repeat-infringer policy remains a
// user/legal decision (comp44 backlog); nothing here invents one.
describe('bughunt77 copyright/DMCA adversarial truth', () => {
  test('copyright ticket subject detection follows the published tag', () => {
    expect(isCopyrightTicketSubject('[Bản quyền] World sao chép')).toBe(true);
    expect(isCopyrightTicketSubject('[Copyright] Copied world')).toBe(true);
    expect(isCopyrightTicketSubject('(Ban quyen) Plugin trả phí bị chia sẻ')).toBe(true);
    expect(isCopyrightTicketSubject('DMCA takedown request')).toBe(true);
    expect(isCopyrightTicketSubject('Copyright report: my map')).toBe(true);
    expect(isCopyrightTicketSubject('Server bị lag khi đông người')).toBe(false);
    expect(isCopyrightTicketSubject('Kháng cáo: plugin của tôi không vi phạm bản quyền')).toBe(false);
    expect(isCopyrightTicketSubject('[Tranh chấp] Hóa đơn MICA-1')).toBe(false);
    expect(isCopyrightTicketSubject('[Tuổi] Khóa tài khoản của con')).toBe(false);
  });

  test('ticket form and thread carry the copyright guide VI+EN, Other department', () => {
    const ws = read('src/components/CustomerWorkspace.astro');
    expect(ws).toContain('isCopyrightTicketSubject(ticketSubjectPrefill)');
    expect(ws).toContain('data-ticket-copyright-guide');
    expect(ws).toContain("department=Other&subject=${encodeURIComponent(lang === 'en' ? '[Copyright] ' : '[Bản quyền] ')}");
    expect(ws).toContain('c.support.copyrightPrefillLink');
    expect(ws).toContain('c.support.copyrightSubjectPlaceholder');
    expect(ws).toContain('c.support.copyrightBodyPlaceholder');
    // Prefill alias: department=Other must select the stored Khác option.
    expect(ws).toContain("Other: 'Khác'");
    const thread = read('src/components/TicketThread.astro');
    expect(thread).toContain('isCopyrightTicketSubject(ticket.subject)');
    expect(thread).toContain('data-ticket-copyright-reply-hint');
    const customerVi = read('src/lib/locales/customer-vi.ts');
    expect(customerVi).toContain('copyrightGuideTitle: \'Báo cáo nội dung vi phạm bản quyền\'');
    expect(customerVi).toContain('chưa đăng ký đại diện DMCA (designated agent), chưa có hộp thư bản quyền riêng, form gỡ nội dung, form phản đối (counter-notice) hay cam kết thời gian gỡ');
    expect(customerVi).toContain('cần tài khoản Micahost');
    const customerEn = read('src/lib/locales/customer-en.ts');
    expect(customerEn).toContain("copyrightGuideTitle: 'Report copyright-infringing content'");
    expect(customerEn).toContain('has not registered a DMCA designated agent and has no dedicated copyright mailbox, takedown form, counter-notice form, or promised removal time yet');
    expect(customerEn).toContain('a Micahost account is required');
    expect(read('src/lib/locales/vi.ts')).toContain('copyrightReplyHint:');
    expect(read('src/lib/locales/en.ts')).toContain('copyrightReplyHint:');
  });

  test('locked-account appeal email is conditional everywhere', () => {
    const legalVi = read('src/lib/locales/legal-vi.ts');
    expect(legalVi).toContain('gửi email hỗ trợ từ chính email tài khoản, chỉ khi trang liên hệ đang hiện địa chỉ email — chưa hiện nghĩa là chưa mở email hỗ trợ. Micahost chưa có form kháng cáo riêng');
    expect(legalVi).not.toContain('gửi email hỗ trợ từ chính email tài khoản. Micahost chưa có form kháng cáo riêng');
    const legalEn = read('src/lib/locales/legal-en.ts');
    expect(legalEn).toContain('email support from the account email itself, only if the contact page currently shows an email address');
    expect(legalEn).not.toContain('email support from the account email itself. Micahost has no separate appeal form');
    expect(read('src/lib/locales/surfaces-vi.ts')).toContain('chỉ khi trang /contact/ đang hiện địa chỉ');
    expect(read('src/lib/locales/surfaces-en.ts')).toContain('only if /contact/ currently shows an address');
    // Contact page only shows the email section when configured.
    const contact = read('src/pages/contact/index.astro');
    expect(contact).toContain('resolveSupportEmail(process.env.MICAHOST_SUPPORT_EMAIL)');
    expect(contact).toContain('emailConfigured ? page.sections : page.sections.slice(0, 1)');
  });

  test('FAQ a35 states suspended export, recipe threshold and hash-not-licence', () => {
    const vi = read('src/lib/locales/vi.ts');
    expect(vi).toContain('game/code đang tạm ngưng vẫn xuất file .micasnap được nếu panel hỗ trợ và còn trong cửa sổ tải (mặc định tới 7 ngày sau ngày hết hạn), đồng thời tải được bản sao lưu quản lý đã sẵn sàng còn trên panel');
    expect(vi).toContain('Dịch vụ đã bị chấm dứt thì không còn xuất .micasnap hay tải bản sao lưu nữa');
    expect(vi).toContain('đủ 3 báo cáo từ các tài khoản khác nhau đã tạo ít nhất 7 ngày thì công thức tự ẩn chờ kiểm duyệt');
    expect(vi).toContain('ẩn công thức không gỡ nội dung trên server của khách, không phải kết luận về giấy phép và không phải quy trình xử lý bản quyền');
    expect(vi).toContain('chỉ đối chiếu hash/kích thước tệp với nguồn đã ghim, không phải Micahost kiểm tra giấy phép hay bảo đảm bạn có quyền dùng nội dung đó');
    const en = read('src/lib/locales/en.ts');
    expect(en).toContain('a suspended game/code service can still export a .micasnap file where the panel supports it and the download window is still open (by default until 7 days after expiry), and can download ready managed backups still on the panel');
    expect(en).toContain('Once a service is terminated, neither .micasnap export nor backup download is available');
    expect(en).toContain('3 reports from different accounts created at least 7 days ago auto-hide the recipe pending moderation');
    expect(en).toContain('hiding a recipe does not remove content from a customer server, is not a finding about any licence, and is not a copyright process');
    expect(en).toContain('only checks the file hash/size against the pinned source — it is not Micahost checking the licence');
    // Code anchors for those claims.
    const recipes = read('server/egg-recipes.ts');
    expect(recipes).toContain('export const RECIPE_REPORT_AUTO_HIDE = 3;');
    expect(recipes).toContain('export const RECIPE_REPORT_MIN_ACCOUNT_AGE_MS = 7 * 86_400_000;');
    const snap = read('server/micasnap.ts');
    expect(snap).toContain("['active', 'suspended'].includes(ctx.status)");
    expect(snap).toContain("window.state !== 'closed'");
    const backups = read('server/service-backups.ts');
    expect(backups).toContain("if (svc?.status === 'terminated')");
  });

  test('addon and recipe copy does not imply a licence/safety check', () => {
    const panelVi = read('src/lib/locales/panel-vi.ts');
    expect(panelVi).toContain('đó không phải kiểm tra giấy phép hay độ an toàn của nội dung; bạn tự chịu trách nhiệm về quyền dùng plugin/mod mình cài');
    const panelEn = read('src/lib/locales/panel-en.ts');
    expect(panelEn).toContain('that is not a licence or safety check of the content; you are responsible for your right to use the plugins/mods you install');
    expect(panelEn).not.toContain('Micahost verifies every file before installing it');
    const surfacesVi = read('src/lib/locales/surfaces-vi.ts');
    expect(surfacesVi).toContain('Hash khớp chỉ chứng minh đúng tệp đã ghim, không phải Micahost kiểm tra giấy phép');
    expect(surfacesVi).toContain('Báo cáo này chỉ kiểm duyệt công thức — không gỡ nội dung trên server khách và không phải quy trình DMCA');
    expect(surfacesVi).toContain('đã đủ 3 báo cáo từ tài khoản đủ tuổi và tạm ẩn chờ kiểm duyệt; việc ẩn này không gỡ nội dung trên server của khách');
    const surfacesEn = read('src/lib/locales/surfaces-en.ts');
    expect(surfacesEn).toContain('A matching hash only proves it is the pinned file — it is not Micahost checking the licence');
    expect(surfacesEn).toContain('This report only moderates the recipe — it does not remove content from a customer server and is not a DMCA process');
    expect(surfacesEn).toContain('reached 3 reports from aged accounts and is temporarily hidden for moderation; hiding it does not remove content from a customer server');
  });

  test('no false DMCA promise; anchor, chip, count and abuse flow intact', () => {
    for (const rel of ['src/lib/locales/vi.ts', 'src/lib/locales/en.ts', 'src/lib/locales/legal-vi.ts', 'src/lib/locales/legal-en.ts']) {
      const text = read(rel).toLowerCase();
      expect(text).not.toContain('dmca compliant');
      expect(text).not.toContain('dmca-compliant');
      expect(text).not.toContain('protected by dmca');
      expect(text).not.toContain('gỡ trong 24 giờ');
      expect(text).not.toContain('gỡ trong 72 giờ');
      expect(text).not.toContain('remove within 24');
      expect(text).not.toContain('remove within 72');
    }
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('[m.landing.faq.q35, m.landing.faq.a35]');
    expect(index).toContain('href="#faq-q35"');
    expect(read('src/lib/locales/vi.ts')).toContain('chỉ lọc 35 câu hiện có');
    expect(read('src/lib/locales/en.ts')).toContain('only filters these 35 questions');
    const abuse = read('server/shop/abuse.ts');
    expect(abuse).toContain("'dmca',");
    expect(abuse).toContain('notifyAbuseSuspension');
    expect(abuse).not.toContain('counterNotice');
    expect(abuse).not.toContain('repeatInfringer');
  });
});
