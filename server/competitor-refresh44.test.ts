import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

// Comp44 (2026-12-28): copyright / DMCA takedown + repeat infringer.
// Competitors (public, crawl dates from search index 2026-12-28):
// Play Strawberry DMCA/Copyright Policy v1.2 published 2026-12-03
// (crawl 10d) — designated agent registered with the US Copyright
// Office (DMCA-1084633), six notice elements, counter-notice with
// 10-14 business-day restoration; Always 12 Hosting AUP updated
// 2026-11-04 (crawl 2d) — pirated game files / unlicensed paid
// plugins banned, copyright notice elements, "terminate repeat
// infringers", registered agent DMCA-1079053; Hostinger
// Trademark/Copyright policy revised 2025-06-26 (crawl 7d, VN
// page) — abuse@ mailbox, forward notice to alleged infringer,
// counter-notification section; VN Net5s hosting Terms (crawl 4h)
// — cracked/nulled plugin + unlicensed film/music banned, customer
// fully liable, no content moderation, suspend/terminate on a
// grounded third-party complaint, no refund; VPSTTT Terms (crawl
// 1d) — no pre-moderation, explain/restrict/suspend/terminate on
// a grounded copyright complaint; VSIS rules (crawl 23h) — check
// and lock on confirmed copyright violation, permanent lock if
// unresolved 24h after notice.
// US law (information only): 17 USC 512 — safe harbor needs a
// registered designated agent (renewed every 3 years), expeditious
// removal on a compliant notice, prompt notice to the uploader,
// counter-notice restoration in 10-14 business days, and an
// adopted + reasonably implemented repeat-infringer termination
// policy (US Copyright Office section 512 resources, crawl 3h).
// VN law (information only, not legal advice; needs legal
// review): IP Law Art. 198b (added 2022, amended 2025) +
// Decree 17/2023 — intermediary providers temporarily remove/block
// within 72h of a grounded request and notify both sides, the
// reported party may object within 10 working days, restore
// within 72h on objection and forward it to the requester
// (Kenfox bulletin, crawl 2d); a Ministry of Culture page
// (crawl 2d) headlines a 24h removal duty — the two figures
// differ, so no removal deadline is published here.
// Micahost truth: Terms s3 bans unlawful/copyright-infringing
// content, customer liable incl. in-game grantees and self-
// installed plugins/mods; admin abuse records have a 'dmca'
// category (server/shop/abuse.ts) created by admins only, with
// suspend (reason on service page + bilingual email, data intact)
// and resolve (reactivates only if this report suspended it and
// no other hold). No public takedown intake, no registered DMCA
// agent, no copyright mailbox/form, no counter-notice process,
// no repeat-infringer strike count or automatic counting (the
// only abuse COUNTs are pending-badge and other-suspensions on
// the same service). Customer content is not pre-reviewed;
// public egg recipes auto-hide after enough reports from
// different aged accounts, which is moderation, not a copyright
// process. Tickets need an account (departments are labels:
// Services/Billing/Technical/Other); support email only when
// /contact/ shows one. Appeal = ticket, or support email from
// the account email when locked. DMCA agent / counter-notice /
// repeat-infringer policy stays a user/legal decision in the
// feature-freeze backlog — this round only publishes truth.
describe('comp44 copyright/DMCA truth anchored to code', () => {
  test('abuse dmca category is admin-only with suspend/resolve, no strike counting', () => {
    const abuse = read('server/shop/abuse.ts');
    expect(abuse).toContain("'dmca',");
    expect(abuse).toContain('adminId: number;');
    expect(abuse).toContain('notifyAbuseSuspension');
    // If a repeat-infringer counter or counter-notice flow is ever
    // added, the published FAQ/legal wording must change with it.
    expect(abuse).not.toContain('counterNotice');
    expect(abuse).not.toContain('repeatInfringer');
    expect(abuse).not.toContain('strike');
    const accounts = read('server/accounts.ts');
    expect(accounts).toContain("const departments = ['Dịch vụ', 'Thanh toán', 'Kỹ thuật', 'Khác'];");
    const recipes = read('server/egg-recipes.ts');
    expect(recipes).toContain('export function reportRecipe');
  });

  test('FAQ q35 publishes the truth VI+EN with chip and count', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('vi phạm bản quyền của tôi (world, plugin/modpack, nhạc, map, file chia sẻ) thì báo ở đâu?');
    expect(vi).toContain('chưa đăng ký đại diện DMCA (designated agent) với Văn phòng Bản quyền Hoa Kỳ');
    expect(vi).toContain('chưa có hộp thư bản quyền/DMCA riêng, form yêu cầu gỡ nội dung, form phản đối (counter-notice) hay cam kết thời gian gỡ cố định');
    expect(vi).toContain('department=Other&subject=%5BB%E1%BA%A3n%20quy%E1%BB%81n%5D%20');
    expect(vi).toContain('link đã điền sẵn thẻ [Bản quyền] ở tiêu đề');
    expect(vi).toContain('Micahost không duyệt trước nội dung khách tự đưa lên server');
    expect(vi).toContain('Báo cáo được xem xét thủ công qua ticket');
    expect(vi).toContain('chưa có quy trình khôi phục nội dung theo mốc phản đối kiểu DMCA (10–14 ngày làm việc)');
    expect(vi).toContain('chưa công bố chính sách tài khoản tái phạm bản quyền (repeat infringer) với số lần cố định');
    expect(vi).toContain('hệ thống chưa tự đếm số lần vi phạm bản quyền để tự khóa tài khoản');
    expect(en).toContain('infringes my copyright (a world, plugin/modpack, music, map, or shared file)');
    expect(en).toContain('has not registered a DMCA designated agent with the U.S. Copyright Office');
    expect(en).toContain('no dedicated copyright/DMCA mailbox, takedown form, counter-notice form, or promised fixed removal time yet');
    expect(en).toContain('department=Other&subject=%5BCopyright%5D%20');
    expect(en).toContain('pre-fills the [Copyright] subject tag');
    expect(en).toContain('Micahost does not pre-review content customers put on their own servers');
    expect(en).toContain('Reports are reviewed manually through tickets');
    expect(en).toContain('no DMCA-style counter-notice restoration timeline (10-14 business days)');
    expect(en).toContain('has not published a repeat-infringer policy with a fixed strike count');
    expect(en).toContain('does not automatically count copyright violations to lock an account by itself');
    expect(vi).toContain('chỉ lọc 35 câu hiện có');
    expect(en).toContain('only filters these 35 questions');
    expect(vi).toContain("faqTopicCopyright: 'Bản quyền & DMCA'");
    expect(en).toContain("faqTopicCopyright: 'Copyright & DMCA'");
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('[m.landing.faq.q35, m.landing.faq.a35]');
    expect(index).toContain('href="#faq-q35"');
  });

  test('terms s3 and contact publish the copyright route VI+EN', () => {
    const legalVi = read('src/lib/locales/legal-vi.ts');
    expect(legalVi).toContain('Báo cáo bản quyền: nội dung vi phạm bản quyền trên dịch vụ của khách hàng bị cấm ở mục này');
    expect(legalVi).toContain('chưa đăng ký đại diện DMCA (designated agent) với Văn phòng Bản quyền Hoa Kỳ, chưa có hộp thư bản quyền riêng, form gỡ nội dung, form phản đối (counter-notice), cam kết thời gian gỡ hay chính sách tài khoản tái phạm với số lần cố định');
    expect(legalVi).toContain('Bản quyền và DMCA: Micahost chưa đăng ký đại diện DMCA');
    expect(legalVi).toContain('"/faq/#faq-q35"');
    expect(legalVi).toContain('subject=%5BB%E1%BA%A3n%20quy%E1%BB%81n%5D%20');
    const legalEn = read('src/lib/locales/legal-en.ts');
    expect(legalEn).toContain('Copyright reports: copyright-infringing content on a customer service is banned by this section');
    expect(legalEn).toContain('has not registered a DMCA designated agent with the U.S. Copyright Office and has no dedicated copyright mailbox, takedown form, counter-notice form, promised removal time, or repeat-infringer policy with a fixed strike count yet');
    expect(legalEn).toContain('Copyright and DMCA: Micahost has not registered a DMCA designated agent');
    expect(legalEn).toContain('"/faq/#faq-q35"');
    expect(legalEn).toContain('subject=%5BCopyright%5D%20');
  });
});
