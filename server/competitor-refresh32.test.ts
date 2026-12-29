import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const allSrc = () => [
  ...readdirSync(join(import.meta.dir), { recursive: true })
    .filter((f) => String(f).endsWith('.ts') && !String(f).endsWith('.test.ts'))
    .map((f) => readFileSync(join(import.meta.dir, String(f)), 'utf8')),
  ...readdirSync(join(import.meta.dir, '..', 'src'), { recursive: true })
    .filter((f) => /\.(ts|astro)$/.test(String(f)))
    .map((f) => readFileSync(join(import.meta.dir, '..', 'src', String(f)), 'utf8')),
].join('\n');

// Comp32 (2026-12-28): email / in-app notifications & preferences.
// Competitors publish it: WHMCS (crawl 6 hours / 1 day) Client Email
// Preferences per group + marketing opt-in/opt-out with consent history,
// overdue notices toggle, verification/password-reset always sent.
// FREAKHOSTING (crawl 1 day) Email Preferences by type (general/invoice/
// support/product/domain/affiliate), Discord DM alerts (service ready,
// new invoices, suspensions, news & offers), billing-area bell,
// mailing-list opt-in/out. Vexelia (crawl 5 days) choose-your-emails
// table (server ready/needs attention/maintenance/deleted, billing,
// security always-on). EmeraldHost (crawl 8 hours) expiry notifications
// chosen in Manage notifications. AZDIGI (VN, crawl 14 hours) renewal
// reminders 30/7/1 days before expiry. Shockbyte (crawl 1 day) pre-due
// reminder + overdue notices + suspension email sequence.
// Micahost truth: bilingual VI-EN transactional email to the account
// email only, plain text, [Micahost] subject; no preferences page,
// per-type opt-out, language choice, second recipient, Discord/
// Telegram/SMS/push customer alerts, marketing/newsletter system, or
// general notification inbox. In-app is one admin siteNotice line,
// interest/waitlist state, session notices, service status/reason,
// signed-out login banner. Delivery depends on configured SMTP; a
// failed/unconfigured send is logged and not retried (interest mock
// launch notice retries later); SPF/DKIM/DMARC are operator DNS/SMTP
// provider records, not published/committed in code.
describe('comp32 email/notification truth anchored to code', () => {
  test('mailer is bilingual plain-text to account email, no prefs/marketing/unsubscribe surface', () => {
    const mailer = read('server/notifications.ts');
    expect(mailer).toContain('accounts store no locale preference');
    expect(mailer).toContain('subject: `[Micahost] ${subject}`');
    expect(mailer).toContain('text: `${body}');
    expect(mailer).not.toContain('html:');
    expect(mailer).toContain("const err = 'Chưa cấu hình SMTP.'");
    // Durable outbox for sweep mail; SMTP failure ends the attempt.
    expect(mailer).toContain('pending_customer_emails');
    expect(mailer).toContain('SMTP failure still ends the attempt');
    const src = allSrc();
    expect(src.toLowerCase()).not.toContain('list-unsubscribe');
    expect(src).not.toMatch(/CREATE TABLE[^;]*(notification_preference|email_preference|marketing_opt|newsletter)/i);
    expect(src.toLowerCase()).not.toContain('notification_preferences');
    expect(src.toLowerCase()).not.toContain('email_preferences');
    // SPF/DKIM only as launch-checklist operator item, never a code claim.
    expect(read('docs/launch-checklist.md')).toContain('SPF/DKIM trên domain');
    expect(mailer).not.toContain('DKIM');
  });

  test('triggers that email exist; silent events stay silent', () => {
    const shop = read('server/shop.ts');
    for (const needle of [
      'Hóa đơn gia hạn ${item.number}', // renewal invoice created
      'đã bị tạm ngưng do quá hạn', // expiry suspension
      'đã chấm dứt sau ${windowDays} ngày hết hạn', // termination
      'Đã xác nhận thanh toán ${outcome.invoiceNumber}', // payment confirmed
      'đã sẵn sàng', // provisioning ready
    ]) expect(shop).toContain(needle);
    expect(read('server/publish.ts')).toContain('Đã có slot gói tháng'); // waitlist
    expect(read('server/publish.ts')).toContain('Đã mở bán ${entry.product_name}'); // interest
    expect(read('server/publish.ts')).toContain("channel = sent ? 'email' : 'mock'");
    expect(read('server/shop/abuse.ts')).toContain('tạm ngưng vì vi phạm');
    const session = read('server/session-rental.ts');
    expect(session).toContain('rental_session_notices');
    expect(session).toContain('SESSION_WARN_BEFORE_MS');
    expect(read('server/shop/sleep.ts')).toContain('đã ngủ do ví hết số dư');
    const customer = read('src/pages/customer/[...section].astro');
    expect(customer).toContain('Đã nhận yêu cầu hỗ trợ'); // ticket received
    expect(customer).toContain('Đã tạo hóa đơn'); // order invoice created
    const admin = read('src/pages/admin/[...section].astro');
    expect(admin).toContain('đã phản hồi ticket'); // ticket reply
    expect(admin).toContain('Tài khoản Micahost của bạn đã bị khóa'); // lock
    // No backup/crash/disk/egress email trigger in the mailer callers:
    // those reasons live in panel/service events (published as such).
    expect(shop).not.toMatch(/emailCustomerBilingual\([^)]*(sao lưu|backup)/i);
  });

  test('in-app surfaces are the single notice/state lines, no general inbox', () => {
    const dash = read('src/components/CustomerWorkspace.astro');
    expect(dash).toContain('siteNoticeText');
    expect(dash).toContain('feedNoNoticeDesc');
    expect(read('server/updates.ts')).toContain('siteNotice');
    expect(read('src/components/AuthForm.astro')).toContain('login_banner_enabled');
    const src = allSrc();
    expect(src).not.toMatch(/CREATE TABLE[^;]*notification_inbox/i);
  });

  test('FAQ q23, feed, order/account/panel notes and legal copy say the truth', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    for (const [copy, needles] of [
      [vi, ['q23:', 'chưa có trang tùy chọn thông báo', 'chưa gửi email marketing/newsletter', 'Không có chuỗi nhắc gia hạn/quá hạn nhiều mốc (30/7/1 ngày)', 'Chưa có email cho: cấp phát thất bại', 'chưa công bố cam kết SPF/DKIM/DMARC', 'mock/pending nghĩa là chưa gửi email']],
      [en, ['q23:', 'no notification-preferences page', 'sends no marketing/newsletter email', 'no multi-step renewal/overdue reminder sequence (30/7/1 days)', 'There is no email for: failed provisioning', 'publishes no SPF/DKIM/DMARC commitment', 'mock/pending state means no email was sent']],
    ] as const) {
      for (const needle of needles) expect(copy).toContain(needle);
    }
    expect((read('src/pages/index.astro') + read('src/components/FaqSection.astro'))).toContain('[m.landing.faq.q23, m.landing.faq.a23]');
    // Feed empty-state no longer promises maintenance/promo/infra notices.
    expect(read('src/lib/locales/customer-vi.ts')).not.toContain('Thông báo bảo trì, khuyến mãi và cập nhật hạ tầng sẽ hiển thị tại đây');
    expect(read('src/lib/locales/customer-en.ts')).not.toContain('Maintenance notices, promos and infrastructure updates will appear here');
    expect(read('src/lib/locales/customer-vi.ts')).toContain('chưa có hộp thư thông báo chung');
    expect(read('src/lib/locales/surfaces-vi.ts')).toContain('notifyShort:');
    expect(read('src/lib/locales/surfaces-en.ts')).toContain('notifyStickyTag:');
    expect(read('src/components/CustomerWorkspace.astro')).toContain('data-order-notify-note');
    expect(read('src/components/CustomerWorkspace.astro')).toContain('data-mobile-notify-tag');
    expect(read('src/pages/order/index.astro')).toContain('data-order-notify-note');
    expect(read('src/components/Workspace.astro')).toContain('data-account-notify-note');
    expect(read('src/components/GameServerPanel.astro')).toContain('data-panel-notify-note');
    expect(read('src/lib/locales/legal-vi.ts')).toContain('chưa có trang tùy chọn thông báo để tắt từng loại');
    expect(read('src/lib/locales/legal-en.ts')).toContain('no notification-preferences page to turn off individual types');
  });
});
