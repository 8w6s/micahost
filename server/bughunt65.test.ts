import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

// Hunt65 (2026-12-28): adversarial email/notification.
// 1. emailSupportTeam mailed every role='admin' — banned admins and
//    staff without the tickets permission got customer email + ticket
//    subject in a mailbox Micahost cannot revoke.
// 2. Waitlist mock/pending claims never retried (interest did since
//    bughunt15/22): SMTP down at claim time shrank the hold to 2h,
//    then it expired and the customer lost their queue place with no
//    email even after SMTP recovered.
// 3. Ticket status mail was keyed on the admin page's pre-POST
//    snapshot, so a double-submit sent duplicate status mail.
// 4. Admin interest badge claimed "notified (mock)" — no email sent.
const dir = mkdtempSync(join(tmpdir(), 'micahost-hunt65-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
delete process.env.MICAHOST_SMTP_URL;
delete process.env.MICAHOST_EMAIL_FROM;
const accounts = await import('./accounts');
const pub = await import('./publish');
const support = await import('./support-notifications');
// Fresh DB: the singleton may carry another test file's data.
accounts.closeDatabase();
process.env.MICAHOST_DB = join(dir, 'hunt65.sqlite');
const db = accounts.database();

function insertAccount(email: string, role: string, banned = false, verified = true) {
  const id = Number(db.query(
    'INSERT INTO accounts (email, password_hash, role, balance, email_verified_at) VALUES (?, ?, ?, 0, ?)',
  ).run(email, 'test', role, verified ? Date.now() : null).lastInsertRowid);
  if (banned) db.query('UPDATE accounts SET banned_at = ? WHERE id = ?').run(Date.now(), id);
  return id;
}

function assignStaffRole(accountId: number, mask: number) {
  const roleId = randomUUID();
  db.query('INSERT INTO staff_roles (id, name, permissions_mask, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(roleId, `role-${accountId}-${mask}`, String(mask), Date.now(), Date.now());
  db.query('UPDATE accounts SET staff_role_id = ? WHERE id = ?').run(roleId, accountId);
}

test('support mail goes only to unbanned admins holding the tickets bit', async () => {
  const fullAdmin = insertAccount('full@hunt65.test', 'admin');
  insertAccount('unverified@hunt65.test', 'admin', false, false);
  insertAccount('banned@hunt65.test', 'admin', true);
  const noTickets = insertAccount('catalog@hunt65.test', 'admin');
  assignStaffRole(noTickets, 1 << 0); // products only
  const tickets = insertAccount('support@hunt65.test', 'admin');
  assignStaffRole(tickets, 1 << 4); // tickets
  const bannedTickets = insertAccount('banned-support@hunt65.test', 'admin', true);
  assignStaffRole(bannedTickets, 1 << 4);
  insertAccount('customer@hunt65.test', 'customer');

  expect(support.supportEmailRecipients()).toEqual([
    'full@hunt65.test',
    'support@hunt65.test',
  ]);

  // SMTP unconfigured: every attempted send lands in email_logs as
  // failed — the recipient set there must match the same gate.
  await support.emailSupportTeam('Ticket mới #1', 'khach@example.com đã gửi yêu cầu hỗ trợ: Cần giúp.', '/admin/support/1/');
  const logged = db.query<{ recipient: string }, []>(
    'SELECT recipient FROM email_logs ORDER BY id',
  ).all().map((row) => row.recipient);
  expect(logged).toEqual(['full@hunt65.test', 'support@hunt65.test']);
});

test('ticket status transition is claimed once — no duplicate status mail', () => {
  const customerId = insertAccount('ticket-owner@hunt65.test', 'customer');
  const ticketId = Number(db.query(
    `INSERT INTO support_tickets (account_id, subject, department, body, status, created_at)
     VALUES (?, 'Cần giúp', 'general', 'Nội dung ticket đủ dài để hợp lệ.', 'open', ?)`,
  ).run(customerId, Date.now()).lastInsertRowid);

  const actor = insertAccount('status-actor@hunt65.test', 'admin');
  expect(accounts.setSupportTicketStatus(ticketId, 'closed', actor)).toBe(true);
  // Double-submit / second staff member: same transition, no claim.
  expect(accounts.setSupportTicketStatus(ticketId, 'closed', actor)).toBe(false);
  expect(accounts.setSupportTicketStatus(ticketId, 'open', actor)).toBe(true);
  expect(accounts.setSupportTicketStatus(999_999, 'closed', actor)).toBe(false);
});

test('waitlist mock/pending claim retries after 1h; success earns the full hold, failure keeps it', async () => {
  const now = Date.now();
  db.query(`INSERT INTO infra_nodes
    (id, name, driver, endpoint, location, ram_gb, enabled, created_at, updated_at)
    VALUES ('hunt65-node', 'Hunt65 node', 'mica-agent', 'http://127.0.0.1:9', 'Singapore', 32, 1, ?, ?)`)
    .run(now, now);
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations,
     enabled, is_template, provision_config, updated_at)
    VALUES ('hunt65-game-4g', 'hosting', 'game', 'Gói hunt65', '2 vCPU', '4 GB',
      '40 GB NVMe', 'Kiểm thử waitlist', 149000, ?, 1, 0, ?, ?)`)
    .run(JSON.stringify(['Singapore']),
      JSON.stringify({ eggId: 'minecraft-paper', dockerImage: 'itzg/minecraft-server:latest@sha256:' + 'a'.repeat(64) }),
      now);
  pub.ensurePublishSchema(db);

  const insertEntry = (email: string, channel: string, notifiedAt: number, holdUntil: number) => {
    const accountId = insertAccount(email, 'customer');
    const id = randomUUID();
    db.query(`INSERT INTO plan_waitlist
      (id, account_id, product_id, product_name, ram_gb, status, notify_channel,
       notified_at, hold_until, created_at, updated_at)
      VALUES (?, ?, 'hunt65-game-4g', 'Gói hunt65', 4, 'notified', ?, ?, ?, ?, ?)`)
      .run(id, accountId, channel, notifiedAt, holdUntil, notifiedAt, notifiedAt);
    return id;
  };

  // Mock claim 61 minutes ago, hold shortened to 2h from claim.
  const mockId = insertEntry('mock@hunt65.test', 'mock', now - 61 * 60_000, now + 59 * 60_000);
  // Pending claim (runner died) 61 minutes ago, full hold still live.
  const pendingId = insertEntry('pending@hunt65.test', 'pending', now - 61 * 60_000, now + 47 * 3_600_000);
  // Fresh mock claim: inside the 1h throttle, must not resend yet.
  const freshId = insertEntry('fresh@hunt65.test', 'mock', now - 5 * 60_000, now + 115 * 60_000);

  const sentTo: string[] = [];
  const notified = await pub.notifyWaitlistIfSlotFree({
    now,
    notifier: async (entry) => { sentTo.push(entry.email ?? ''); return entry.email !== 'pending@hunt65.test'; },
  });
  expect(sentTo.sort()).toEqual(['mock@hunt65.test', 'pending@hunt65.test']);
  expect(notified.length).toBe(2);

  const row = (id: string) => db.query<{ notify_channel: string; hold_until: number }, [string]>(
    'SELECT notify_channel, hold_until FROM plan_waitlist WHERE id = ?').get(id)!;
  // Retry sent: channel email and the hold now matches the emailed
  // promise (full hold hours from the retry), not the 2h shrink.
  expect(row(mockId).notify_channel).toBe('email');
  expect(row(mockId).hold_until).toBeGreaterThan(now + 47 * 3_600_000);
  // Retry failed again: still mock, hold NOT extended (a failed
  // retry must not block the slot forever while SMTP stays down).
  expect(row(pendingId).notify_channel).toBe('mock');
  expect(row(pendingId).hold_until).toBe(now + 47 * 3_600_000);
  // Inside throttle: untouched.
  expect(row(freshId).notify_channel).toBe('mock');
  expect(row(freshId).hold_until).toBe(now + 115 * 60_000);

  // Audit states the real hold, not the configured 48h for a mock.
  const audit = db.query<{ detail: string }, []>(
    "SELECT detail FROM admin_audit_logs WHERE action = 'Báo slot waitlist' ORDER BY id").all();
  expect(audit.some((a) => a.detail.includes('kênh mock'))).toBe(true);
  expect(audit.every((a) => !a.detail.includes('kênh mock · giữ slot 48h'))).toBe(true);
});

test('admin interest badge and retry copy say mock/pending means no email sent', () => {
  const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
  const adminPublish = read('src/components/AdminPublish.astro');
  expect(adminPublish).toContain("entry.notify_channel === 'email' ? t.interestNotified : t.interestNotifiedNoEmail");
  expect(read('src/lib/locales/surfaces-vi.ts')).toContain("interestNotifiedNoEmail: 'Mở bán · chưa gửi email ({channel})'");
  expect(read('src/lib/locales/surfaces-en.ts')).toContain("interestNotifiedNoEmail: 'On sale · no email sent ({channel})'");
  // Customer waitlist banner shows the hold deadline (mock customers
  // never got the email stating the hours).
  expect(read('src/pages/order/index.astro')).toContain('wl.orderInHoldUntil');
  // Retry exception is stated wherever "not retried" is published.
  expect(read('src/lib/locales/vi.ts')).toContain('báo waitlist/đăng ký quan tâm ghi mock/pending sẽ thử lại');
  expect(read('src/lib/locales/en.ts')).toContain('waitlist/registered-interest notices recorded as mock/pending are retried');
});

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});
