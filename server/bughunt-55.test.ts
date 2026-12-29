import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Hunt55: adversarial auth/session/OTP round.
   Anchors: OTP enable must not leave pre-OTP sessions bypassing it,
   revoke paths must kill pending reset/OTP artifacts (not just
   sessions), OAuth pre-hijack cleanup likewise, username-taken must
   pay the Argon2id cost (timing enumeration), stale 5-char password
   copy, and OAuth error codes must have a visible message. */

const dir = mkdtempSync(join(tmpdir(), 'micahost-hunt55-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const { findOrCreateOAuthAccount } = await import('./oauth');
const db = accounts.database();
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

const read = (p: string) => readFileSync(join(import.meta.dir, '..', p), 'utf8');

test('enabling OTP signs out pre-OTP sessions except the acting admin, disabling kills pending codes', async () => {
  const admin = (await accounts.createAccount('otp-admin@test.local', 'password-12345', 'admin'))!;
  const cust = (await accounts.createAccount('otp-cust@test.local', 'password-12345', 'customer'))!;
  const adminSession = accounts.startSession(admin.id);
  const custSession = accounts.startSession(cust.id);
  const challenge = accounts.createLoginOtpChallenge(cust.id);

  accounts.updateSecuritySettings({
    actorAccountId: admin.id,
    requireCustomerLoginOtp: true, otpTtlMinutes: 10,
    loginBannerEnabled: false, loginBannerText: '',
    keepSessionToken: adminSession.token,
  });
  expect(accounts.sessionAccount(adminSession.token)?.id).toBe(admin.id);
  expect(accounts.sessionAccount(custSession.token)).toBeNull();
  expect(accounts.verifyLoginOtpChallenge(challenge.challengeId, challenge.code)).toBeNull();

  // Re-saving with OTP already on must not sign anyone out again.
  const custSession2 = accounts.startSession(cust.id);
  accounts.updateSecuritySettings({
    actorAccountId: admin.id,
    requireCustomerLoginOtp: true, otpTtlMinutes: 15,
    loginBannerEnabled: false, loginBannerText: '',
    keepSessionToken: adminSession.token,
  });
  expect(accounts.sessionAccount(custSession2.token)?.id).toBe(cust.id);
  expect(accounts.getSecuritySettings().otp_ttl_minutes).toBe(15);

  // Turning OTP off kills a code issued under it.
  const pending = accounts.createLoginOtpChallenge(cust.id);
  accounts.updateSecuritySettings({
    actorAccountId: admin.id,
    requireCustomerLoginOtp: false, otpTtlMinutes: 10,
    loginBannerEnabled: false, loginBannerText: '',
  });
  expect(accounts.verifyLoginOtpChallenge(pending.challengeId, pending.code)).toBeNull();
  expect(accounts.sessionAccount(custSession2.token)?.id).toBe(cust.id);
});

test('admin session-revoke and self revoke-others kill pending reset + OTP artifacts', async () => {
  const admin = (await accounts.createAccount('rev-admin@test.local', 'password-12345', 'admin'))!;
  const cust = (await accounts.createAccount('rev-cust@test.local', 'password-12345', 'customer'))!;
  accounts.startSession(cust.id);
  const reset = accounts.createPasswordReset('rev-cust@test.local')!;
  const challenge = accounts.createLoginOtpChallenge(cust.id);
  expect(accounts.revokeAccountSessions(cust.id, admin.id)).toBe(1);
  expect(await accounts.resetPassword(reset.token, 'new-password-123')).toBe(false);
  expect(accounts.verifyLoginOtpChallenge(challenge.challengeId, challenge.code)).toBeNull();

  const mine = accounts.startSession(cust.id);
  accounts.startSession(cust.id);
  const reset2 = accounts.createPasswordReset('rev-cust@test.local')!;
  const challenge2 = accounts.createLoginOtpChallenge(cust.id);
  expect(accounts.revokeOtherAccountSessions(cust.id, mine.token)).toBe(1);
  expect(accounts.sessionAccount(mine.token)?.id).toBe(cust.id);
  expect(await accounts.resetPassword(reset2.token, 'new-password-123')).toBe(false);
  expect(accounts.verifyLoginOtpChallenge(challenge2.challengeId, challenge2.code)).toBeNull();
});

test('OAuth pre-hijack invalidation kills reset + OTP artifacts and hashes Argon2id', async () => {
  const victim = (await accounts.createAccount('pre-hijack@test.local', 'password-12345', 'customer'))!;
  const session = accounts.startSession(victim.id);
  const reset = accounts.createPasswordReset('pre-hijack@test.local')!;
  const challenge = accounts.createLoginOtpChallenge(victim.id);
  const linked = await findOrCreateOAuthAccount('pre-hijack@test.local', 'Victim');
  expect(linked.passwordInvalidated).toBe(true);
  expect(accounts.sessionAccount(session.token)).toBeNull();
  expect(await accounts.resetPassword(reset.token, 'new-password-123')).toBe(false);
  expect(accounts.verifyLoginOtpChallenge(challenge.challengeId, challenge.code)).toBeNull();
  const row = db.query<{ password_hash: string }, [number]>(
    'SELECT password_hash FROM accounts WHERE id = ?').get(victim.id)!;
  expect(row.password_hash.startsWith('$argon2id$v=19$m=65536,t=2')).toBe(true);

  const fresh = await findOrCreateOAuthAccount('oauth-fresh@test.local', 'Fresh');
  const freshRow = db.query<{ password_hash: string }, [number]>(
    'SELECT password_hash FROM accounts WHERE id = ?').get(fresh.id)!;
  expect(freshRow.password_hash.startsWith('$argon2id$v=19$m=65536,t=2')).toBe(true);
});

test('username-taken registration pays the hash cost; password copy says 8 not 5', async () => {
  await accounts.createAccount('taken-name@test.local', 'password-12345', 'customer', '', 'takenname');
  const started = Date.now();
  const dup = await accounts.createAccount('other@test.local', 'password-12345', 'customer', '', 'takenname');
  expect(dup).toBeNull();
  // Argon2id m=65536,t=2 is tens of ms at minimum; the old early return
  // was a sub-ms DB lookup, which is the timing oracle being closed.
  expect(Date.now() - started).toBeGreaterThan(15);

  const admin = (await accounts.createAccount('copy-admin@test.local', 'password-12345', 'admin'))!;
  const cust = (await accounts.createAccount('copy-cust@test.local', 'password-12345', 'customer'))!;
  await expect(accounts.adminUpdateCustomerAccount(cust.id, admin.id,
    { email: 'copy-cust@test.local', fullName: 'C', newPassword: 'short12' }))
    .rejects.toThrow('từ 8 đến 128');
  expect(read('server/accounts.ts')).not.toContain('từ 5 đến 128');
});

test('changePassword marks password_set; AuthForm messages cover OAuth error codes + OTP resend path', async () => {
  const cust = (await accounts.createAccount('pwset@test.local', 'password-12345', 'customer'))!;
  db.query('UPDATE accounts SET password_set = 0 WHERE id = ?').run(cust.id);
  const session = accounts.startSession(cust.id);
  await accounts.changePassword(cust.id, session.token, 'password-12345', 'new-password-123');
  const row = db.query<{ password_set: number }, [number]>(
    'SELECT password_set FROM accounts WHERE id = ?').get(cust.id)!;
  expect(row.password_set).toBe(1);

  const form = read('src/components/AuthForm.astro');
  for (const code of ['suspended', 'oauth-failed', 'oauth-unconfigured']) {
    expect(form).toContain(code);
  }
  expect(form).toContain('data-otp-resend-hint');
  expect(form).toContain('Đăng nhập lại để nhận mã mới');
  // OTP gates registration too; the note must not claim otherwise.
  expect(form).toContain('khi đăng nhập và khi đăng ký mới');
  expect(form).toContain('at sign-in and on new registrations');

  const security = read('src/components/AdminSecuritySettings.astro');
  expect(security).toContain('đăng xuất mọi phiên đang có, trừ phiên admin hiện tại');
  expect(security).toContain('signs out every existing session except your current admin session');
});
