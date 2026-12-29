import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { emailSafeTicketSubject, isSecurityTicketSubject } from './support-notifications';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

// Hunt69 (2026-12-28): adversarial security-reporting surfaces after
// comp36 published FAQ q27 + contact copy. Findings fixed:
// H1 notification email quoted a security report's full subject into
//    every ticket-permission staff mailbox (create + customer reply)
//    and back to the reporter (admin reply + status change) —
//    unrevocable copies of the vuln summary before any fix. Body was
//    never emailed; subject now is not either for security tickets.
// H2 ticket form claimed "only visible in your account" while any
//    staff with the tickets permission reads every ticket (no
//    security department/team, department is a label with no routing
//    or per-department permission) and ticket content has no
//    published auto-delete date (privacy section 3).
// H3 terms section 3 banned the testing with no reporting route at
//    all, so the AUP read as if even reporting were a violation;
//    FAQ/contact also never said: keep exploit detail out of the
//    subject, split long reports into replies (create cap is per
//    hour), locked accounts cannot ticket.
describe('hunt69 security-report email redaction', () => {
  test('detects the published tag and typed variants', () => {
    for (const subject of [
      '[Bảo mật] Khu vực khách hàng',
      '[Bảo mật] IDOR hóa đơn',
      '[security] client area',
      '[SECURITY] x',
      'Bảo mật: lỗi đăng nhập',
      'bao mat - panel',
      'Security report',
      '[Lỗ hổng] thanh toán',
      'Vulnerability in checkout',
      '【Bảo mật】api',
      'Ticket [Bảo mật] cần xem gấp',
    ]) expect(isSecurityTicketSubject(subject)).toBe(true);
  });

  test('normal tickets keep their subject in email', () => {
    for (const subject of [
      'Server Minecraft bị lag khi đông người',
      'Hóa đơn HD-123 chưa đối soát',
      'Hỏi về bảo mật tài khoản của mình',
      'Cài plugin bảo mật cho server',
      'Nâng cấp gói tháng',
    ]) {
      expect(isSecurityTicketSubject(subject)).toBe(false);
      expect(emailSafeTicketSubject(subject)).toBe(subject);
    }
    expect(emailSafeTicketSubject('[Bảo mật] Khu vực khách hàng')).toBeNull();
  });

  test('every ticket notification path redacts through the helper', () => {
    const customer = read('src/pages/customer/[...section].astro');
    expect(customer).toContain('emailSafeTicketSubject(ticket.subject)');
    expect(customer).toContain('emailSafeTicketSubject(created.subject)');
    const admin = read('src/pages/admin/[...section].astro');
    // status mail + reply mail, VI and EN sides.
    expect(admin.split('emailSafeTicketSubject(ticket.subject)').length - 1).toBeGreaterThanOrEqual(4);
    // The customer receipt mail never quoted the subject at all.
    expect(customer).toContain('Micahost đã nhận ticket của bạn. Đội ngũ hỗ trợ sẽ phản hồi trong khu vực khách hàng.');
  });
});

describe('hunt69 security-reporting truth VI+EN', () => {
  test('ticket form no longer claims account-only visibility', () => {
    const vi = read('src/lib/locales/customer-vi.ts');
    const en = read('src/lib/locales/customer-en.ts');
    expect(vi).not.toContain('Ticket chỉ hiển thị trong tài khoản của bạn.');
    expect(en).not.toContain('Tickets are private to your account.');
    expect(vi).toContain('nhân viên hỗ trợ Micahost có quyền xử lý ticket xem được');
    expect(en).toContain('Micahost support staff with ticket access can see this ticket');
    // The claim is anchored to the real gate: admin support section
    // requires permission bit 4 and staff mail uses the same bit.
    expect(read('src/pages/admin/[...section].astro')).toContain("'ho-tro': 4");
    expect(read('server/support-notifications.ts')).toContain('TICKETS_PERMISSION_BIT = 4');
    // Departments are labels only: no per-department routing exists.
    expect(read('server/accounts.ts')).toContain("const departments = ['Dịch vụ', 'Thanh toán', 'Kỹ thuật', 'Khác'];");
  });

  test('FAQ q27 + contact disclose subject hygiene, visibility, retention, locked accounts', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('đừng ghi cách khai thác hay dữ liệu nhạy cảm vào tiêu đề');
    expect(vi).toContain('chia thành nhiều phản hồi trong cùng một ticket');
    expect(vi).toContain('chưa có phòng riêng hay đội bảo mật riêng');
    expect(vi).toContain('chưa có mốc tự động xóa được công bố');
    expect(vi).toContain('Tài khoản đang bị khóa thì không đăng nhập hay tạo ticket được');
    expect(en).toContain('keep the vulnerability details in the body, not the subject');
    expect(en).toContain('split it into replies in the same ticket');
    expect(en).toContain('no separate department or security-only team yet');
    expect(en).toContain('no published automatic deletion date');
    expect(en).toContain('A locked account cannot sign in or open a ticket');
    const legalVi = read('src/lib/locales/legal-vi.ts');
    const legalEn = read('src/lib/locales/legal-en.ts');
    expect(legalVi).toContain('Chưa có phòng hay đội bảo mật riêng nên nhân viên hỗ trợ có quyền xử lý ticket đều xem được báo cáo');
    expect(legalEn).toContain('any support staff with ticket access can read the report');
  });

  test('terms section 3 carries the reporting route without inventing a safe harbor', () => {
    const legalVi = read('src/lib/locales/legal-vi.ts');
    const legalEn = read('src/lib/locales/legal-en.ts');
    expect(legalVi).toContain('Báo lỗ hổng bảo mật: gửi ticket phòng Kỹ thuật với tiêu đề bắt đầu bằng [Bảo mật]');
    expect(legalVi).toContain('chưa có ngoại lệ nghiên cứu thiện chí (safe harbor), phạm vi kiểm thử được phép, chương trình thưởng lỗ hổng hay hộp thư security@ riêng');
    expect(legalVi).toContain('Việc gửi một báo cáo thiện chí qua các kênh trên không tự nó bị coi là vi phạm mục này');
    expect(legalEn).toContain('Reporting a security vulnerability: open a Technical ticket with a subject starting [Security]');
    expect(legalEn).toContain('no good-faith research (safe harbor) exception, authorized testing scope, bug bounty program or dedicated security@ mailbox yet');
    expect(legalEn).toContain('Sending a good-faith report through those channels is not by itself a violation of this section');
    // Still no bounty / security.txt build (backlog decision).
    expect(read('src/lib/locales/vi.ts')).toContain('chưa có chương trình thưởng lỗ hổng (bug bounty)');
  });
});
