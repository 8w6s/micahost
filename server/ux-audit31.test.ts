import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// UX31 (2026-12-28): notification comprehension on mobile after comp32
// + hunt65. Copy told the truth (bilingual transactional mail, no
// prefs/marketing/push, mock = not sent, SMTP fail = no retry except
// waitlist/interest) but not what to do: which address mail goes to
// was not shown next to the note, spam guidance was one buried clause,
// waitlist/interest states did not say sent vs not-sent, ticket pages
// set no email expectation, and admin mock badges had no next step.
describe('ux31 notification comprehension', () => {
  test('account and panel notes show the actual address + no-mail steps', () => {
    const ws = read('src/components/Workspace.astro');
    expect(ws).toContain('data-account-notify-steps');
    expect(ws).toContain('<strong>{account.email}</strong>');
    expect(ws).toContain('thư rác/quảng cáo của đúng hộp thư đó');
    expect(ws).toContain('spam/promotions in that exact mailbox');
    expect(ws).toContain('đừng chờ email mới gia hạn hay đặt trước hạn giữ chỗ');
    expect(ws).toContain('không hứa email chắc chắn vào hộp thư chính');
    expect(ws).toContain('does not promise mail will land in the main inbox');

    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain('data-panel-notify-steps');
    expect(panel).toContain("accountEmail.includes('@')");
    expect(panel).toContain('<strong>{accountEmail}</strong>');
    expect(panel).toContain('/customer/account/#ownership-transfer');
    expect(panel).toContain('min-height:44px');
    expect(panel).toContain('thư rác/quảng cáo của đúng hộp thư đó');
  });

  test('waitlist/interest states say sent vs not-sent, deadline counts', () => {
    const order = read('src/pages/order/index.astro');
    expect(order).toContain('data-waitlist-email-state');
    expect(order).toContain("myWaitlistEntry.notify_channel === 'email' ? 'sent' : 'not-sent'");
    expect(order).toContain('wl.emailSentNote');
    expect(order).toContain('wl.emailNotSentNote');

    const box = read('src/components/InterestBox.astro');
    expect(box).toContain('data-interest-email-state');
    expect(box).toContain("entry.notify_channel === 'email' ? t.openEmailSent : t.openEmailNotSent");
    expect(box).toContain('min-height: 44px');

    const vi = read('src/lib/locales/surfaces-vi.ts');
    const en = read('src/lib/locales/surfaces-en.ts');
    for (const s of [vi, en]) {
      expect(s).toContain('emailSentNote');
      expect(s).toContain('emailNotSentNote');
      expect(s).toContain('openEmailSent');
      expect(s).toContain('openEmailNotSent');
    }
    expect(vi).toContain('Chưa gửi được email (mock/pending) nên đừng chờ hộp thư');
    expect(vi).toContain('mốc giữ tại đây là mốc chính');
    expect(en).toContain('No email sent yet (mock/pending), so do not wait on your inbox');
    // Registered-interest note no longer promises mail unconditionally.
    expect(vi).not.toContain('Micahost sẽ báo trong tài khoản và qua email khi gói mở bán.');
    expect(vi).toContain('chưa thấy email thì kiểm tra thư rác');
    // Order note + sticky tag carry the spam step.
    expect(vi).toContain('Chưa thấy email thì kiểm tra thư rác/quảng cáo của đúng email tài khoản');
    expect(vi).toContain("notifyStickyTag: 'email tới email tài khoản · chưa thấy thì xem thư rác'");
    expect(en).toContain("notifyStickyTag: 'email to account email · check spam if missing'");
  });

  test('ticket expectation: address shown, spam step, no duplicates', () => {
    const thread = read('src/components/TicketThread.astro');
    expect(thread).toContain('data-ticket-notify-note');
    expect(thread).toContain('<strong>{ticket.email}</strong>');
    expect(thread).toContain('đừng tạo ticket trùng');
    expect(thread).toContain('do not open a duplicate ticket');
    // Customer only; admin thread does not get the customer note.
    expect(thread).toContain('{!admin && <p class="ticket-notify-note"');

    const cvi = read('src/lib/locales/customer-vi.ts');
    const cen = read('src/lib/locales/customer-en.ts');
    expect(cvi).toContain('chưa thấy email thì kiểm tra thư rác, đừng tạo ticket trùng');
    expect(cen).toContain('check spam and do not open a duplicate ticket');
  });

  test('FAQ q23 has ordered no-mail steps without promising inbox', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('Chưa thấy email thì làm theo thứ tự: (1)');
    expect(vi).toContain('mốc hạn (giờ Việt Nam) trong tài khoản/panel — đó là mốc chính');
    expect(vi).toContain('Micahost không hứa email chắc chắn vào hộp thư chính.');
    expect(en).toContain('If you do not see an email, in order: (1)');
    expect(en).toContain('Micahost does not promise mail will land in the main inbox.');
  });

  test('admin mock badges carry the retry/customer-state next step', () => {
    const vi = read('src/lib/locales/surfaces-vi.ts');
    const en = read('src/lib/locales/surfaces-en.ts');
    expect(vi).toContain('Badge mock/pending = chưa gửi email (thử lại sau khoảng 1 giờ khi còn giữ chỗ)');
    expect(vi).toContain('Badge mock/pending = chưa gửi email mở bán (thử lại sau khoảng 1 giờ)');
    expect(vi).toContain('đừng báo khách là đã gửi mail');
    expect(en).toContain('do not tell them mail was sent');
  });

  test('44px targets for banner/ticket links', () => {
    expect(read('src/styles/global.css')).toContain(
      '.waitlist-banner a { display: inline-flex; align-items: center; min-height: 44px; }',
    );
    const base = read('src/styles/workspace/base.css');
    expect(base).toContain('.ticket-back { display: inline-flex; align-items: center; gap: 7px; min-height: 44px;');
    expect(base).toContain('.ticket-service-link { display: inline-flex; align-items: center; min-height: 44px; }');
  });
});
