import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(60_000);
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';

/** Đợt 12 accounts: B4 OTP HMAC, B7-B16 còn lại, race changePassword/
 *  startSession, staff_role_id='' fail-closed, actor security settings. */
const dir = mkdtempSync(join(tmpdir(), 'micahost-acct12-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const db = accounts.database();
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

test('OTP code_hash is HMAC (not bare SHA-256), nextPath sanitized, verify works once', async () => {
  const cust = (await accounts.createAccount('otp12@test.local', 'password-12345', 'customer'))!;
  const challenge = accounts.createLoginOtpChallenge(cust.id, '//evil.example/phish');
  const row = db.query<{ code_hash: string; next_path: string }, [string]>(
    'SELECT code_hash, next_path FROM login_otp_challenges WHERE challenge_id = ?').get(challenge.challengeId)!;
  const bareSha = createHash('sha256').update(`${challenge.challengeId}:${challenge.code}`).digest('hex');
  expect(row.code_hash).not.toBe(bareSha);
  expect(row.next_path).toBe('');
  expect(accounts.verifyLoginOtpChallenge(challenge.challengeId, '000000')).toBeNull();
  expect(accounts.verifyLoginOtpChallenge(challenge.challengeId, challenge.code)?.accountId).toBe(cust.id);
  expect(accounts.verifyLoginOtpChallenge(challenge.challengeId, challenge.code)).toBeNull();
});

test('parallel changePassword with same current password: exactly one wins (CAS)', async () => {
  const acct = (await accounts.createAccount('cas12@test.local', 'current-pass-1', 'customer'))!;
  const results = await Promise.allSettled([
    accounts.changePassword(acct.id, undefined, 'current-pass-1', 'next-pass-aaa1'),
    accounts.changePassword(acct.id, undefined, 'current-pass-1', 'next-pass-bbb1'),
  ]);
  expect(results.filter((r) => r.status === 'fulfilled').length).toBe(1);
  expect(results.filter((r) => r.status === 'rejected').length).toBe(1);
});

test('startSession refuses banned account; revokeOther count is actual active removed', async () => {
  const cust = (await accounts.createAccount('ban12@test.local', 'password-12345', 'customer'))!;
  accounts.startSession(cust.id);
  accounts.startSession(cust.id);
  expect(accounts.revokeOtherAccountSessions(cust.id, 'f'.repeat(64))).toBe(2);
  db.query('UPDATE accounts SET banned_at = ? WHERE id = ?').run(Date.now(), cust.id);
  expect(() => accounts.startSession(cust.id)).toThrow();
  db.query('UPDATE accounts SET banned_at = NULL WHERE id = ?').run(cust.id);
});

test('staff_role_id empty string is not full admin; same-role update preserves limited role', async () => {
  const full = (await accounts.createAccount('full12@test.local', 'password-12345', 'admin'))!;
  const staff = (await accounts.createAccount('staff12@test.local', 'password-12345', 'admin'))!;
  db.query("UPDATE accounts SET staff_role_id = '' WHERE id = ?").run(staff.id);
  expect(accounts.isFullAdmin(staff.id)).toBe(false);
  expect(accounts.hasStaffPermission(staff.id, 7)).toBe(false);
  expect(accounts.staffPermissionMask(staff.id)).toBe(0n);

  const role = accounts.saveStaffRole({ name: 'Limited 12', bits: [4], actorAccountId: full.id });
  db.query('UPDATE accounts SET staff_role_id = ? WHERE id = ?').run(role.id, staff.id);
  expect(accounts.updateAccountRole(staff.id, 'admin', full.id)).toBe(true);
  expect(accounts.isFullAdmin(staff.id)).toBe(false);
  const kept = db.query<{ staff_role_id: string }, [number]>(
    'SELECT staff_role_id FROM accounts WHERE id = ?').get(staff.id);
  expect(kept?.staff_role_id).toBe(role.id);
});

test('saveStaffRole rejects unknown bits and duplicate names (case-insensitive)', async () => {
  const full = (await accounts.createAccount('full12b@test.local', 'password-12345', 'admin'))!;
  expect(() => accounts.saveStaffRole({ name: 'Bad bit', bits: [4, 15], actorAccountId: full.id }))
    .toThrow('Bit quyền không hợp lệ');
  accounts.saveStaffRole({ name: 'Support 12', bits: [4], actorAccountId: full.id });
  expect(() => accounts.saveStaffRole({ name: 'support 12', bits: [4], actorAccountId: full.id }))
    .toThrow('Tên nhóm quyền đã tồn tại');
});

test('bit-6 staff cannot toggle customer OTP; full admin can', async () => {
  const full = (await accounts.createAccount('full12c@test.local', 'password-12345', 'admin'))!;
  const staff = (await accounts.createAccount('staff12c@test.local', 'password-12345', 'admin'))!;
  const role = accounts.saveStaffRole({ name: 'Settings 12', bits: [6], actorAccountId: full.id });
  db.query('UPDATE accounts SET staff_role_id = ? WHERE id = ?').run(role.id, staff.id);
  const before = accounts.getSecuritySettings().require_customer_login_otp === 1;
  expect(() => accounts.updateSecuritySettings({
    actorAccountId: staff.id, requireCustomerLoginOtp: !before,
    otpTtlMinutes: 10, loginBannerEnabled: false, loginBannerText: '',
  })).toThrow('quản trị tối cao');
  // Banner/TTL with same OTP state is fine for bit 6.
  accounts.updateSecuritySettings({
    actorAccountId: staff.id, requireCustomerLoginOtp: before,
    otpTtlMinutes: 12, loginBannerEnabled: false, loginBannerText: '',
  });
  expect(accounts.getSecuritySettings().otp_ttl_minutes).toBe(12);
});

test('limit NaN does not crash; total_spent excludes topup/refunded; replies ownership', async () => {
  const cust = (await accounts.createAccount('stats12@test.local', 'password-12345', 'customer'))!;
  expect(Array.isArray(accounts.listLoginHistory(cust.id, undefined, Number.NaN))).toBe(true);
  expect(Array.isArray(accounts.listEmailLogs(Number.NaN))).toBe(true);
  const now = Date.now();
  db.run('PRAGMA foreign_keys = OFF');
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, location, cpu, ram, disk,
      term_months, monthly_price, amount, status, created_at)
    VALUES ('ord12', ?, 'p', 'P', 'vps', 'hn', '1', '1', '1', 1, 100, 100, 'paid', ?)`).run(cust.id, now);
  db.run('PRAGMA foreign_keys = ON');
  const insert = (id: string, amount: number, type: string, refunded: number | null) =>
    db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, due_at,
        period_start, period_end, invoice_type, refunded_at)
      VALUES (?, 'ord12', ?, ?, ?, 'paid', ?, ?, ?, ?, ?)`)
      .run(id, cust.id, id, amount, now, now + amount, now + amount + 1, type, refunded);
  insert('inv12-service', 100, 'service', null);
  insert('inv12-topup', 500, 'topup', null);
  insert('inv12-refunded', 200, 'service', now);
  const row = accounts.listAccountsWithStats().find((a) => a.id === cust.id)!;
  expect(row.total_spent).toBe(100);

  const other = (await accounts.createAccount('other12@test.local', 'password-12345', 'customer'))!;
  const ticket = accounts.createSupportTicket(cust.id, 'Help me please', 'Kỹ thuật', 'body body body', '');
  expect(accounts.listSupportReplies(ticket.id, other.id)).toEqual([]);
  expect(Array.isArray(accounts.listSupportReplies(ticket.id, cust.id))).toBe(true);
});

test('legacy DB boot: mixed-case email, dup username, coupons_v2 leftover, empty login_history', async () => {
  accounts.closeDatabase();
  const legacyPath = join(dir, 'legacy.sqlite');
  const raw = new Database(legacyPath, { create: true });
  raw.run(`
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'customer',
      username TEXT NOT NULL DEFAULT '');
    INSERT INTO accounts VALUES (1, 'An@Example.com', 'x', 'customer', 'An');
    INSERT INTO accounts VALUES (2, 'b@example.com', 'x', 'customer', 'an');
    CREATE TABLE coupons (code TEXT PRIMARY KEY, discount_type TEXT, discount_value INTEGER,
      created_at INTEGER);
    INSERT INTO coupons VALUES ('OLD10', 'percent', 10, 1);
    CREATE TABLE coupons_v2 (junk TEXT);
    CREATE TABLE login_history (id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER,
      token_hash TEXT NOT NULL DEFAULT '', user_agent TEXT NOT NULL DEFAULT '',
      ip_address TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
    INSERT INTO login_history (account_id, token_hash, created_at) VALUES (1, '', 1), (1, '', 2), (2, '', 3);
  `);
  raw.close();
  process.env.MICAHOST_DB = legacyPath;
  const migrated = accounts.database();
  const emails = migrated.query<{ email: string; username: string }, []>(
    'SELECT email, username FROM accounts ORDER BY id').all();
  expect(emails[0].email).toBe('an@example.com');
  expect(emails[1].username).toBe('');
  const coupon = migrated.query<{ code: string; discount_value: number }, []>(
    'SELECT code, discount_value FROM coupons').get();
  expect(coupon).toEqual({ code: 'OLD10', discount_value: 10 });
  const history = migrated.query<{ n: number }, []>(
    "SELECT COUNT(*) AS n FROM login_history WHERE token_hash = ''").get();
  expect(history?.n).toBe(3);
  // Reopen: panel_type backfill marker + dedupe must not re-run destructively.
  accounts.closeDatabase();
  const reopened = accounts.database();
  expect(reopened.query<{ n: number }, []>(
    "SELECT COUNT(*) AS n FROM login_history WHERE token_hash = ''").get()?.n).toBe(3);
});
