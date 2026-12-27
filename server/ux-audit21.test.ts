import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* UX21: mobile-first auth/account-security audit.
   Anchors: OTP typo retry (challenge survives a wrong code, so the
   error copy must not send users to re-login), single-session revoke
   kills pending OTP/reset artifacts like revoke-others, OTP paste
   digit-stripping + autofocus + TTL/spam disclosure, OTP-on notice
   before submit, reset-expired new-link path, forgot autocomplete,
   admin enable-OTP confirm + SMTP pre-warning, revoke-one confirm
   copy, >=44px account targets. */

const dir = mkdtempSync(join(tmpdir(), 'micahost-ux21-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

const read = (p: string) => readFileSync(join(import.meta.dir, '..', p), 'utf8');

test('wrong OTP keeps the challenge for a retry; 5 wrong tries cancel it', async () => {
  const cust = (await accounts.createAccount('otp-retry@test.local', 'password-12345', 'customer'))!;
  const challenge = accounts.createLoginOtpChallenge(cust.id);
  const wrong = challenge.code === '000000' ? '111111' : '000000';
  expect(accounts.verifyLoginOtpChallenge(challenge.challengeId, wrong)).toBeNull();
  // Same code still works after one typo — copy must say "enter again".
  expect(accounts.verifyLoginOtpChallenge(challenge.challengeId, challenge.code)?.accountId).toBe(cust.id);

  const second = accounts.createLoginOtpChallenge(cust.id);
  const wrong2 = second.code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) accounts.verifyLoginOtpChallenge(second.challengeId, wrong2);
  expect(accounts.verifyLoginOtpChallenge(second.challengeId, second.code)).toBeNull();
});

test('revoking one session kills pending OTP/reset artifacts, keeps other sessions', async () => {
  const cust = (await accounts.createAccount('rev-one@test.local', 'password-12345', 'customer'))!;
  const mine = accounts.startSession(cust.id);
  const other = accounts.startSession(cust.id);
  const third = accounts.startSession(cust.id);
  const reset = accounts.createPasswordReset('rev-one@test.local')!;
  const challenge = accounts.createLoginOtpChallenge(cust.id);
  const prefix = accounts.listAccountSessions(cust.id, mine.token)
    .find((s) => !s.is_current)!.token_prefix;
  expect(accounts.revokeSingleAccountSession(cust.id, prefix, mine.token)).toBe(true);
  expect(accounts.sessionAccount(mine.token)?.id).toBe(cust.id);
  // Exactly one of the two other sessions survives.
  const survivors = [other, third].filter((s) => accounts.sessionAccount(s.token));
  expect(survivors.length).toBe(1);
  expect(await accounts.resetPassword(reset.token, 'new-password-123')).toBe(false);
  expect(accounts.verifyLoginOtpChallenge(challenge.challengeId, challenge.code)).toBeNull();
  // Revoking nothing (unknown prefix) must not kill fresh artifacts.
  const reset2 = accounts.createPasswordReset('rev-one@test.local')!;
  expect(accounts.revokeSingleAccountSession(cust.id, 'ffffffffffff', mine.token)).toBe(false);
  expect(await accounts.resetPassword(reset2.token, 'new-password-123')).toBe(true);
});

test('auth form: OTP paste/autofocus/TTL, OTP-on notice, reset new-link, forgot autocomplete', () => {
  const auth = read('src/components/AuthForm.astro');
  expect(auth).toContain('autocomplete="one-time-code"');
  expect(auth).toContain('autofocus');
  expect(auth).toContain("replace(/\\D/g, '')");
  expect(auth).toContain('otp_ttl_minutes');
  expect(auth).toContain('Spam/Quảng cáo');
  expect(auth).toContain('nhập sai quá 5 lần');
  expect(auth).not.toContain('Mã OTP không đúng hoặc đã hết hạn. Đăng nhập lại để nhận mã mới.');
  expect(auth).toContain('Đang bật OTP qua email');
  expect(auth).toContain('data-reset-new-link');
  expect(auth).toContain('Yêu cầu liên kết đặt lại mới');
  expect(auth).toContain("register || mode === 'forgot' ? 'email' : 'username'");
  expect(auth).toContain('auth-otp-input');
});

test('admin OTP toggle: confirm only when enabling, SMTP pre-warning, 44px', () => {
  const admin = read('src/components/AdminSecuritySettings.astro');
  expect(admin).toContain('data-otp-smtp-prewarn');
  expect(admin).toContain('Bật OTP qua email cho mọi tài khoản?');
  expect(admin).toContain("box && !box.checked");
  expect(admin).toContain('min-height: 44px');
  expect(admin).toContain('inputmode="numeric"');
});

test('account copy + targets: revoke-one confirm, history action, 44px revoke', () => {
  const ws = read('src/components/Workspace.astro');
  expect(ws).toContain('data-confirm={wt.account.revokeOneConfirm}');
  const vi = read('src/lib/locales/vi.ts');
  const en = read('src/lib/locales/en.ts');
  for (const s of [vi, en]) {
    expect(s).toContain('revokeOneConfirm');
    expect(s).toContain('revokeOneTitle');
  }
  expect(vi).toContain('Thấy lần đăng nhập lạ');
  expect(en).toContain('See a sign-in that was not you?');
  expect(vi).toContain('liên kết có hiệu lực 30 phút và dùng một lần');
  const css = read('src/styles/workspace/base.css');
  expect(css).toContain('.account-revoke-btn { min-height: 44px !important;');
  expect(css).toContain('@media (max-width: 800px) { .ws-primary, .ws-secondary { min-height: 44px; } }');
});
