import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Security round 3 (admin/support leads):
   1. customer-role / customer-revoke / ticket-status were the
      unaudited staff actions (ban/edit/staff assign were audited).
   2. Ticket subject kept raw CRLF/bidi: quoted into notification
      email bodies it forged extra lines (fake Bcc / detail link),
      and mail subjects had no header hygiene at all.
   3. Reserved display names anchored at the start: compound and
      Vietnamese forms ("Team Support", "Nhân Viên Hỗ Trợ",
      "Ban Quản Trị", "Mica Team") posed as staff.
   4. Guest split-bill names had no clean/reserved gate at all.
   5. Support mail had no global cap (Sybil accounts burn the shared
      SMTP quota) and went to unverified staff mailboxes. */

const dir = mkdtempSync(join(tmpdir(), 'micahost-sec-admin3-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
delete process.env.MICAHOST_SMTP_URL;
delete process.env.MICAHOST_EMAIL_FROM;
const accounts = await import('./accounts');
const support = await import('./support-notifications');
const notifications = await import('./notifications');
const rental = await import('./session-rental');
const db = accounts.database();
const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

function insertAccount(email: string, role: 'customer' | 'admin', verified = false) {
  return Number(db.query(
    'INSERT INTO accounts (email, password_hash, role, balance, email_verified_at) VALUES (?, ?, ?, 0, ?)',
  ).run(email, 'test-hash', role, verified ? Date.now() : null).lastInsertRowid);
}

function audits(targetId: string) {
  return db.query<{ action: string; actor_email: string; target_type: string; detail: string }, [string]>(
    'SELECT action, actor_email, target_type, detail FROM admin_audit_logs WHERE target_id = ? ORDER BY id',
  ).all(targetId);
}

const fullAdmin = insertAccount('round3-full@test.local', 'admin', true);
const customer = insertAccount('round3-cust@test.local', 'customer', true);

test('customer-role flips are audit-logged atomically; same-role no-op is not', () => {
  expect(accounts.updateAccountRole(customer, 'admin', fullAdmin)).toBe(true);
  expect(accounts.updateAccountRole(customer, 'admin', fullAdmin)).toBe(true); // no-op
  expect(accounts.updateAccountRole(customer, 'customer', fullAdmin)).toBe(true);
  const rows = audits(String(customer));
  expect(rows.length).toBe(2);
  expect(rows[0].actor_email).toBe('round3-full@test.local');
  expect(rows[0].detail).toContain('customer -> admin');
  expect(rows[1].detail).toContain('admin -> customer');
});

test('customer session revoke is audit-logged with the session count', () => {
  db.query("INSERT INTO sessions (token_hash, account_id, expires_at, created_at) VALUES ('round3-h1', ?, ?, ?)")
    .run(customer, Date.now() + 60_000, Date.now());
  expect(accounts.revokeAccountSessions(customer, fullAdmin)).toBe(1);
  const rows = audits(String(customer));
  const last = rows[rows.length - 1];
  expect(last.action).toContain('Thu hồi phiên');
  expect(last.detail).toContain('sessions_revoked=1');
});

test('ticket subject CRLF/bidi is cleaned at write and before email quoting', () => {
  const ticket = accounts.createSupportTicket(
    customer,
    'Giúp tôi\r\nBcc: evil@example.test\r\n\r\nXem chi tiết: https://evil.example.test \u202eabc\u200b',
    'Khác',
    'Nội dung ticket đủ dài để hợp lệ.',
  );
  expect(ticket.subject).not.toContain('\r');
  expect(ticket.subject).not.toContain('\n');
  expect(ticket.subject).not.toContain('\u202e');
  expect(ticket.subject).not.toContain('\u200b');
  // Legacy row stored before the clean: quoting must still be safe.
  const legacy = 'Cần giúp\r\n\r\nXem chi tiết: https://evil.example.test \u2066x';
  const safe = support.emailSafeTicketSubject(legacy);
  expect(safe).not.toContain('\n');
  expect(safe).not.toContain('\u2066');
  // Mail subject header hygiene for every caller.
  expect(notifications.cleanMailSubject('Hi\r\nBcc: evil@example.test \u202e'))
    .toBe('Hi Bcc: evil@example.test');
  // Admin/customer pages interpolate the SAFE subject, not the raw row.
  for (const page of ['src/pages/admin/[...section].astro', 'src/pages/customer/[...section].astro']) {
    expect(read(page)).not.toContain('"${ticket.subject}"');
    expect(read(page)).not.toContain('${created.subject}');
  }
});

test('ticket status flips are audit-logged once, actor must hold tickets bit', () => {
  const ticket = accounts.createSupportTicket(
    customer, 'Ticket trạng thái', 'Khác', 'Nội dung ticket đủ dài để hợp lệ.');
  expect(accounts.setSupportTicketStatus(ticket.id, 'closed', fullAdmin)).toBe(true);
  expect(accounts.setSupportTicketStatus(ticket.id, 'closed', fullAdmin)).toBe(false);
  expect(accounts.setSupportTicketStatus(ticket.id, 'open', fullAdmin)).toBe(true);
  const rows = audits(String(ticket.id)).filter((r) => r.target_type === 'support_ticket');
  expect(rows.length).toBe(2);
  expect(rows[0].target_type).toBe('support_ticket');
  expect(rows[0].detail).toContain('open -> closed');
  expect(rows[0].detail).not.toContain('Ticket trạng thái'); // subject stays out
  // A customer (or staff without the tickets bit) cannot flip status.
  expect(() => accounts.setSupportTicketStatus(ticket.id, 'closed', customer)).toThrow();
  const row = db.query<{ status: string }, [number]>(
    'SELECT status FROM support_tickets WHERE id = ?').get(ticket.id);
  expect(row?.status).toBe('open');
});

test('reserved display names: compound and Vietnamese forms are blocked', () => {
  for (const name of [
    'Team Support', 'Nguyễn Admin', 'Nhân Viên Hỗ Trợ', 'Ban Quản Trị',
    'Đội Ngũ Hỗ Trợ', 'Hệ Thống', 'Chính Thức', 'Kiểm Duyệt Viên',
    'Mica Team', 'Mica Support', 'Quản Trị', 'Tổng Đài Hỗ Trợ',
    'Bộ Phận Chăm Sóc Khách Hàng', 'The Admin', 'xSupport',
    'QuanTriVien Nguyễn', 'Điều Hành Viên', 'CSKH Nguyễn', 'QTV Minh',
    'HostMica', 'Supp0rt Team', 'Nguyễn Văn Staff',
  ]) {
    expect(accounts.isReservedDisplayName(name)).toBe(true);
  }
  for (const name of [
    'Minh Anh', 'Mica', 'Nguyễn Văn A', 'Hồ Trọng', 'Quản Trịnh',
    'Trần Khánh Linh', 'Team Nguyễn', 'Khách Mời',
  ]) {
    expect(accounts.isReservedDisplayName(name)).toBe(false);
  }
});

test('guest split-bill name cannot pose as staff and is cleaned', () => {
  const host = insertAccount('round3-host@test.local', 'customer', true);
  db.query('UPDATE accounts SET balance = 1000000 WHERE id = ?').run(host);
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES ('round3-game', 'hosting', 'game', 'Round3 Game', '2 vCPU', '4 GB', '20 GB', 'Chơi nhóm', 240000, '["Singapore"]', 1, 0,
     '{"eggId":"minecraft-paper","dockerImage":"itzg/minecraft-server:2026.1.0"}', 0)`).run();
  db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES
    ('bank_name', 'Test Bank', 0), ('bank_bin', '970422', 0),
    ('account_number', '1234567890', 0), ('account_name', 'Test Account', 0)
    ON CONFLICT(key) DO NOTHING`).run();
  const session = rental.createRentalSession({
    hostAccountId: host, productId: 'round3-game', durationHours: 3, splitCount: 4,
    title: 'round3 guest name',
  });
  const link = rental.createGuestLink(session.id, host);
  for (const displayName of ['Micahost Support', 'Nhân Viên Hỗ Trợ', 'Team Admin\u202e']) {
    expect(() => rental.createGuestQrPayment(link.token, {
      displayName, guestKey: `round3-guest-${displayName.length}-key`,
    })).toThrow('invalid guest name');
  }
  const ok = rental.createGuestQrPayment(link.token, {
    displayName: 'Minh\u202e Anh\u200b', guestKey: 'round3-guest-ok-key',
  });
  expect(ok.invoiceId).toBeTruthy();
  const payment = db.query<{ display_name: string }, [string]>(
    'SELECT display_name FROM rental_session_payments WHERE id = ?').get(ok.paymentId);
  expect(payment?.display_name).toBe('Minh Anh');
});

test('support mail: verified recipients only, global budget caps Sybil flood', async () => {
  insertAccount('round3-unverified@test.local', 'admin', false);
  const recipients = support.supportEmailRecipients();
  expect(recipients).toContain('round3-full@test.local');
  expect(recipients).not.toContain('round3-unverified@test.local');

  // Rolling budget: hour cap binds first, then the day cap; claims
  // older than 24h free the budget again.
  const now = Date.now();
  expect(support.claimSupportMailBudget(100, now)).toBe(support.SUPPORT_MAIL_LIMIT_PER_HOUR);
  expect(support.claimSupportMailBudget(1, now)).toBe(0);
  expect(support.claimSupportMailBudget(100, now + 61 * 60_000))
    .toBe(support.SUPPORT_MAIL_LIMIT_PER_DAY - support.SUPPORT_MAIL_LIMIT_PER_HOUR);
  expect(support.claimSupportMailBudget(1, now + 61 * 60_000)).toBe(0);
  expect(support.claimSupportMailBudget(1, now + 25 * 60 * 60_000)).toBe(1);

  // Budget spent: emailSupportTeam attempts no send (no email_logs).
  db.query('DELETE FROM support_mail_claims').run();
  support.claimSupportMailBudget(support.SUPPORT_MAIL_LIMIT_PER_HOUR);
  const before = db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM email_logs').get()?.n ?? 0;
  expect(await support.emailSupportTeam('Ticket mới #999', 'nội dung', '/admin/support/999/')).toBe(false);
  const after = db.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM email_logs').get()?.n ?? 0;
  expect(after).toBe(before);
});
