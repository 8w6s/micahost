import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp22 (2026-12-27): account-security truth.
// Competitors headline self-serve authenticator 2FA: Shockbyte's panel
// guide walks through enabling 2FA with an authenticator app (crawl
// 1 day), Apex offers authenticator 2FA plus a backup code (crawl
// <1 hour), GameHostCloud documents TOTP + single-use recovery codes
// + support ID verification (crawl 2 days), and several panel hosts
// publish the same TOTP/recovery/session-history/delete-account
// bundle (crawl 5 hours - 1 day). Micahost truth today: NO per-account
// TOTP/recovery codes and NO new-sign-in email alerts; Argon2id
// passwords (8-128), rate-limited auth flows, optional Turnstile,
// 7-day httpOnly sessions with list/revoke + login history, and a
// system-wide email OTP (default off, 10-minute default TTL) the
// operator can switch on for every account. Registration does not
// verify email first; reset links are 30-minute single-use.
// Mismatches fixed: registration bypassed the email OTP and got a
// session with no mailbox proof (now challenged like sign-in, and a
// verified OTP marks the email verified); the admin OTP toggle label
// said "customers" while it applies to admins and registrations too.
// Fix within feature freeze: publish the plain model in FAQ/terms/
// privacy/auth/order. No TOTP/alert promise added.
const dir = mkdtempSync(join(tmpdir(), 'micahost-comp22-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

describe('competitor-refresh22 account-security truth is public and true', () => {
  test('logic behind the published model exists', () => {
    const acc = read('server/accounts.ts');
    // Argon2id hashing, 8-128 new-password policy, 7-day sessions.
    expect(acc).toContain("algorithm: 'argon2id'");
    expect(acc).toContain('export const MIN_PASSWORD_LENGTH = 8;');
    expect(acc).toContain('password.length <= 128');
    expect(acc).toContain('const sessionSeconds = 7 * 24 * 60 * 60;');
    // Reset token: 30 minutes; OTP: default off, 10-minute default TTL,
    // 6-digit code, 5 attempts per challenge.
    expect(acc).toContain('now + 30 * 60 * 1000');
    expect(acc).toContain('require_customer_login_otp INTEGER NOT NULL DEFAULT 0');
    expect(acc).toContain('otp_ttl_minutes INTEGER NOT NULL DEFAULT 10');
    expect(acc).toContain('randomInt(100_000, 1_000_000)');
    expect(acc).toContain('row.attempts >= 5');
    // Session list/revoke + login history back the account page.
    for (const fn of ['listAccountSessions', 'listLoginHistory', 'revokeOtherAccountSessions', 'revokeSingleAccountSession']) {
      expect(acc).toContain(`export function ${fn}`);
    }
    // Cookie flags: httpOnly + SameSite=Lax (+ Secure/__Host- on https).
    const session = read('src/lib/session.ts');
    expect(session).toContain("httpOnly: true, sameSite: 'lax'");
    expect(session).toContain('__Host-micahost_session');
    // Auth route rate limits + optional Turnstile + OTP gate with no
    // registration bypass (comp22 fix).
    const auth = read('src/pages/api/auth/[action].ts');
    expect(auth).toContain('isTurnstileEnabled()');
    // Mandatory admin OTP (2026-12-28): the gate is loginRequiresOtp —
    // system-wide switch for customers, always for admin/staff.
    expect(auth).toContain('if (loginRequiresOtp(account.role)) {');
    expect(auth).not.toContain('!register && getSecuritySettings()');
    expect(acc).toContain('export function loginRequiresOtp(');
    expect(acc).toContain("role === 'admin' && !adminOtpEmergencyDisabled(env)");
    // No TOTP implementation anywhere in server/src (copy says so).
    for (const rel of ['server/accounts.ts', 'server/oauth.ts', 'src/pages/api/auth/[action].ts']) {
      expect(read(rel).toLowerCase()).not.toContain('totp');
    }
    // Admin toggle label: switch = customers; admin OTP always on.
    const admin = read('src/components/AdminSecuritySettings.astro');
    expect(admin).toContain('khi khách đăng nhập và đăng ký mới (OTP admin/nhân sự luôn bật, không tắt được ở đây)');
    expect(admin).not.toContain('khi mọi tài khoản đăng nhập');
  });

  test('verified email OTP marks the mailbox verified; reset kills sessions', async () => {
    const account = await accounts.createAccount('comp22@test.local', 'password-12345', 'customer');
    expect(account).not.toBeNull();
    const db = accounts.database();
    const before = db.query<{ email_verified_at: number | null }, [number]>(
      'SELECT email_verified_at FROM accounts WHERE id = ?').get(account!.id);
    expect(before?.email_verified_at ?? null).toBeNull();
    const challenge = accounts.createLoginOtpChallenge(account!.id);
    expect(challenge.ttlMinutes).toBe(10);
    const verified = accounts.verifyLoginOtpChallenge(challenge.challengeId, challenge.code);
    expect(verified?.accountId).toBe(account!.id);
    const after = db.query<{ email_verified_at: number | null }, [number]>(
      'SELECT email_verified_at FROM accounts WHERE id = ?').get(account!.id);
    expect(after?.email_verified_at).toBeGreaterThan(0);
    // Session issued, then a password reset revokes it (single-use link).
    const { token, maxAge } = accounts.startSession(account!.id);
    expect(maxAge).toBe(7 * 24 * 60 * 60);
    expect(accounts.sessionAccount(token)?.id).toBe(account!.id);
    const reset = accounts.createPasswordReset('comp22@test.local');
    expect(reset).not.toBeNull();
    expect(await accounts.resetPassword(reset!.token, 'new-password-6789')).toBe(true);
    expect(accounts.sessionAccount(token)).toBeNull();
    expect(await accounts.resetPassword(reset!.token, 'another-pass-6789')).toBe(false);
  });

  test('copy publishes the model in VI and EN', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain("q13: 'Tài khoản có xác thực hai lớp (2FA) không?");
    expect(vi).toContain('chưa có 2FA bằng ứng dụng xác thực (TOTP');
    expect(vi).toContain('chưa gửi email cảnh báo khi có đăng nhập mới');
    expect(vi).toContain('phiên đăng nhập kéo dài tối đa 7 ngày');
    expect(vi).toContain('đăng ký mới cũng phải nhập mã OTP');
    expect(vi).toContain('hiệu lực 30 phút và dùng một lần');
    expect(en).toContain("q13: 'Does my account have two-factor authentication (2FA)?");
    expect(en).toContain('does not yet offer authenticator-app 2FA (TOTP');
    expect(en).toContain('does not send an email alert for new sign-ins');
    expect(en).toContain('session lasts at most 7 days');
    expect(en).toContain('a new registration must also enter the OTP');
    expect((read('src/pages/index.astro') + read('src/components/FaqSection.astro'))).toContain('[m.landing.faq.q13, m.landing.faq.a13]');
    // Terms + privacy carry the same truth.
    expect(read('src/lib/locales/legal-vi.ts')).toContain('Bảo mật tài khoản: Micahost chưa có xác thực hai lớp');
    expect(read('src/lib/locales/legal-en.ts')).toContain('Account security: Micahost does not yet offer authenticator-app');
    expect(read('src/lib/locales/legal-vi.ts')).toContain('băm một chiều bằng Argon2id');
    expect(read('src/lib/locales/legal-en.ts')).toContain('hashed one-way with Argon2id');
    // Auth page + order summary notes.
    expect(read('src/components/AuthForm.astro')).toContain('data-auth-security-note');
    expect(read('src/components/AuthForm.astro')).toContain('chưa có 2FA bằng ứng dụng xác thực (TOTP)');
    expect(read('src/lib/locales/surfaces-vi.ts')).toContain('accountSecurityShort:');
    expect(read('src/lib/locales/surfaces-en.ts')).toContain('accountSecurityShort:');
    const order = read('src/components/CustomerWorkspace.astro');
    expect(order).toContain('data-order-account-security-note');
    expect(order).toContain('data-mobile-account-security-tag');
  });
});
