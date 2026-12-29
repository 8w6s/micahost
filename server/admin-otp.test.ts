import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Launch blocker 1 (2026-12-28): mandatory emailed-OTP for admin/staff.
   Staff = role 'admin' (full when staff_role_id IS NULL, limited mask
   otherwise). Admin sign-in always requires OTP regardless of the
   system-wide customer switch; the proof is bound to the session so
   pre-promotion/pre-enrollment sessions cannot enter the admin area;
   first proof enrolls (email_verified_at). Recovery: another full
   admin resets enrollment, sole admin uses the server break-glass.
   HTTP-level gate + enrollment flow: server/admin-otp-e2e.test.ts. */

const dir = mkdtempSync(join(tmpdir(), 'micahost-admin-otp-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
delete process.env.MICAHOST_ADMIN_OTP_EMERGENCY_DISABLE;
const accounts = await import('./accounts');
const launch = await import('./launch-readiness');
const db = accounts.database();
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

const read = (p: string) => readFileSync(join(import.meta.dir, '..', p), 'utf8');
const pw = 'password-12345';

test('login OTP decision: admin always, customer follows the switch, emergency bypasses admin only', async () => {
  // Switch off (default): admin required, customer not.
  expect(accounts.getSecuritySettings().require_customer_login_otp).toBe(0);
  expect(accounts.loginRequiresOtp('admin')).toBe(true);
  expect(accounts.loginRequiresOtp('customer')).toBe(false);
  // Emergency kill-switch (exact '1' only) bypasses admin, not the switch.
  expect(accounts.loginRequiresOtp('admin', { MICAHOST_ADMIN_OTP_EMERGENCY_DISABLE: '1' })).toBe(false);
  expect(accounts.loginRequiresOtp('admin', { MICAHOST_ADMIN_OTP_EMERGENCY_DISABLE: 'true' })).toBe(true);
  expect(accounts.adminOtpEmergencyDisabled({})).toBe(false);

  const settingsAdmin = (await accounts.createAccount('settings-admin@test.local', pw, 'admin'))!;
  accounts.updateSecuritySettings({
    actorAccountId: settingsAdmin.id,
    requireCustomerLoginOtp: true, otpTtlMinutes: 10,
    loginBannerEnabled: false, loginBannerText: '',
  });
  expect(accounts.loginRequiresOtp('customer')).toBe(true);
  expect(accounts.loginRequiresOtp('admin')).toBe(true);
  // Switch on wins over the emergency bypass (customer OTP stays).
  expect(accounts.loginRequiresOtp('customer', { MICAHOST_ADMIN_OTP_EMERGENCY_DISABLE: '1' })).toBe(true);

  accounts.updateSecuritySettings({
    actorAccountId: settingsAdmin.id,
    requireCustomerLoginOtp: false, otpTtlMinutes: 10,
    loginBannerEnabled: false, loginBannerText: '',
  });
  expect(accounts.loginRequiresOtp('customer')).toBe(false);
  expect(accounts.loginRequiresOtp('admin')).toBe(true);
});

test('session gate: only an OTP-passed admin session enters; old/password-only sessions blocked', async () => {
  const admin = (await accounts.createAccount('gate-admin@test.local', pw, 'admin'))!;
  const cust = (await accounts.createAccount('gate-cust@test.local', pw, 'customer'))!;

  const plain = accounts.startSession(admin.id);
  const plainAccount = accounts.sessionAccount(plain.token)!;
  expect(plainAccount.session_otp_verified_at).toBeNull();
  expect(accounts.sessionCanAccessAdmin(plainAccount)).toBe(false);
  // Emergency env opens the gate (audited at the call sites).
  expect(accounts.sessionCanAccessAdmin(plainAccount, { MICAHOST_ADMIN_OTP_EMERGENCY_DISABLE: '1' })).toBe(true);

  const verified = accounts.startSession(admin.id, { otpVerified: true });
  const verifiedAccount = accounts.sessionAccount(verified.token)!;
  expect(verifiedAccount.session_otp_verified_at).toBeGreaterThan(0);
  expect(accounts.sessionCanAccessAdmin(verifiedAccount)).toBe(true);

  const custSession = accounts.startSession(cust.id, { otpVerified: true });
  expect(accounts.sessionCanAccessAdmin(accounts.sessionAccount(custSession.token))).toBe(false);
  expect(accounts.sessionCanAccessAdmin(null)).toBe(false);
});

test('forced enrollment: unenrolled admin counted, first OTP proof enrolls, step-up challenge is account-bound', async () => {
  const admin = (await accounts.createAccount('enroll-admin@test.local', pw, 'admin'))!;
  const other = (await accounts.createAccount('enroll-other@test.local', pw, 'admin'))!;
  expect(accounts.countUnenrolledAdmins()).toBeGreaterThanOrEqual(2);
  expect(accounts.sessionAccount(accounts.startSession(admin.id).token)!.email_verified_at).toBeNull();

  const challenge = accounts.createLoginOtpChallenge(admin.id, '/admin/');
  // A different signed-in account cannot consume this challenge.
  expect(accounts.verifyLoginOtpChallenge(challenge.challengeId, challenge.code, other.id)).toBeNull();
  const verified = accounts.verifyLoginOtpChallenge(challenge.challengeId, challenge.code, admin.id);
  expect(verified?.accountId).toBe(admin.id);
  const after = accounts.sessionAccount(accounts.startSession(admin.id, { otpVerified: true }).token)!;
  expect(after.email_verified_at).toBeGreaterThan(0);
});

test('promotion revokes the pre-existing customer session (no silent staff powers)', async () => {
  const full = (await accounts.createAccount('promote-full@test.local', pw, 'admin'))!;
  const cust = (await accounts.createAccount('promote-cust@test.local', pw, 'customer'))!;
  const oldSession = accounts.startSession(cust.id);
  expect(accounts.sessionAccount(oldSession.token)).not.toBeNull();
  accounts.assignStaffMember({ email: cust.email, staffRoleId: null, actorAccountId: full.id });
  expect(accounts.sessionAccount(oldSession.token)).toBeNull();
});

test('recovery: another full admin resets enrollment onto a new email; sessions revoked; audit written', async () => {
  const full = (await accounts.createAccount('reset-full@test.local', pw, 'admin'))!;
  const staff = (await accounts.createAccount('reset-staff@test.local', pw, 'admin'))!;
  // Enroll staff first so the reset visibly un-enrolls.
  const ch = accounts.createLoginOtpChallenge(staff.id);
  accounts.verifyLoginOtpChallenge(ch.challengeId, ch.code);
  const staffSession = accounts.startSession(staff.id, { otpVerified: true });
  const pending = accounts.createLoginOtpChallenge(staff.id);

  // Self-reset and limited-staff reset are refused.
  expect(() => accounts.resetStaffOtpEnrollment({ actorAccountId: staff.id, targetAccountId: staff.id })).toThrow();
  const role = accounts.saveStaffRole({ name: 'Reset test role', bits: [4], actorAccountId: full.id });
  const limited = (await accounts.createAccount('reset-limited@test.local', pw, 'admin'))!;
  accounts.assignStaffMember({ email: limited.email, staffRoleId: role.id, actorAccountId: full.id });
  expect(() => accounts.resetStaffOtpEnrollment({ actorAccountId: limited.id, targetAccountId: staff.id })).toThrow();

  const res = accounts.resetStaffOtpEnrollment({
    actorAccountId: full.id, targetAccountId: staff.id, newEmail: 'reset-staff-new@test.local',
  });
  expect(res.emailChanged).toBe(true);
  expect(res.previousEmail).toBe('reset-staff@test.local');
  expect(accounts.sessionAccount(staffSession.token)).toBeNull();
  expect(accounts.verifyLoginOtpChallenge(pending.challengeId, pending.code)).toBeNull();
  const row = db.query<{ email: string; email_verified_at: number | null }, [number]>(
    'SELECT email, email_verified_at FROM accounts WHERE id = ?').get(staff.id)!;
  expect(row.email).toBe('reset-staff-new@test.local');
  expect(row.email_verified_at).toBeNull();
  const audit = db.query<{ action: string; actor_email: string }, [string]>(
    'SELECT action, actor_email FROM admin_audit_logs WHERE target_id = ? ORDER BY id DESC LIMIT 1',
  ).get(String(staff.id))!;
  expect(audit.action).toContain('Reset OTP');
  expect(audit.actor_email).toBe('reset-full@test.local');
});

test('break-glass: sole admin mailbox reset via server function; customers refused; audit written', async () => {
  const sole = (await accounts.createAccount('sole-admin@test.local', pw, 'admin'))!;
  const session = accounts.startSession(sole.id, { otpVerified: true });
  const res = accounts.breakGlassResetAdminOtp({ email: sole.email, newEmail: 'sole-admin-new@test.local' });
  expect(res.emailChanged).toBe(true);
  expect(accounts.sessionAccount(session.token)).toBeNull();
  const audit = db.query<{ actor_email: string }, [string]>(
    'SELECT actor_email FROM admin_audit_logs WHERE target_id = ? ORDER BY id DESC LIMIT 1',
  ).get(String(sole.id))!;
  expect(audit.actor_email).toBe('system (admin:otp-reset)');

  const cust = (await accounts.createAccount('breakglass-cust@test.local', pw, 'customer'))!;
  expect(() => accounts.breakGlassResetAdminOtp({ email: cust.email })).toThrow();
  expect(() => accounts.breakGlassResetAdminOtp({ email: 'nobody@test.local' })).toThrow();
});

test('emergency bypass audit entry is written', async () => {
  const admin = (await accounts.createAccount('emergency-admin@test.local', pw, 'admin'))!;
  accounts.recordAdminOtpEmergencyBypass(admin.id, admin.email, 'password-login');
  const audit = db.query<{ action: string; detail: string }, [string]>(
    'SELECT action, detail FROM admin_audit_logs WHERE target_id = ? ORDER BY id DESC LIMIT 1',
  ).get(String(admin.id))!;
  expect(audit.action).toContain('kill-switch');
  expect(audit.detail).toContain('password-login');
});

test('launch checklist: SMTP off + admin blocks, unenrolled warns, emergency blocks', () => {
  const base = {
    production: true, snapshotErrors: [], envErrors: [], envWarnings: [],
    demoFlagsOn: [], adminCount: 1, adminPasswordEnvSet: false,
    demoAccountCount: 0, demoProductEnabledCount: 0, legacyDemoOrderCount: 0,
    payments: { sepay: true, vietqr: true, wallet: true, crypto: false, paypal: false, cardKind: null },
    pricingConfigSaved: true, publishConfigSaved: true,
    quota: {
      config: { nodeRamGb: 32, hostReserveRamGb: 4, quotaPercent: 30, waitlistHoldHours: 48, waitlistNotifyMode: 'auto', freePoolPercentOfNode: 5 },
      quotaRamGb: 8.4, remainingRamGb: 8.4, full: false,
    },
    gameLine: { published: 12, drafts: 40, blocked: 1 },
    codeLine: { published: 3, drafts: 20, blocked: 0 },
    publishedUnpinnedImages: [], draftUnpinnedImageCount: 0,
    infraEnabled: true, ovhConfigured: true, ovhAllowOrder: false,
    enabledNodeCount: 1,
    agents: { total: 1, up: 1, degraded: 0, down: 0, unknown: 0, stale: 0 },
    backupDir: '/var/lib/micahost/backups', backupDirWritable: true,
    backupOffsiteConfigured: true, smtpReady: true, metricsTokenSet: true,
    turnstileConfigured: true,
  };
  const byId = (snap: object) => launch.buildLaunchChecks({ ...base, ...snap } as Parameters<typeof launch.buildLaunchChecks>[0])
    .find((c) => c.id === 'admin-otp');

  expect(byId({ smtpReady: false, unenrolledAdminCount: 1 })?.status).toBe('block');
  expect(byId({ smtpReady: false, unenrolledAdminCount: 0 })?.status).toBe('block');
  expect(byId({ smtpReady: true, unenrolledAdminCount: 2 })?.status).toBe('warn');
  expect(byId({ smtpReady: true, unenrolledAdminCount: 0 })?.status).toBe('ok');
  expect(byId({ smtpReady: true, unenrolledAdminCount: 0, adminOtpEmergencyDisabled: true })?.status).toBe('block');
});

test('wiring anchors: login/OAuth/middleware/step-up all enforce, copy matches behaviour', () => {
  const auth = read('src/pages/api/auth/[action].ts');
  expect(auth).toContain('loginRequiresOtp(account.role)');
  expect(auth).toContain("action === 'admin-otp-request'");
  expect(auth).toContain('otpVerified: true');
  const oauth = read('src/pages/api/auth/oauth/[provider]/callback.ts');
  expect(oauth).toContain('loginRequiresOtp(account.role)');
  const mw = read('src/middleware.ts');
  expect(mw).toContain('sessionCanAccessAdmin(account)');
  expect(mw).toContain("error: 'admin_otp_required'");
  expect(mw).toContain('/admin-otp/?next=');
  // FAQ q13 + terms state the mandatory admin OTP truth, VI + EN.
  expect(read('src/lib/locales/vi.ts')).toContain('luôn phải qua OTP qua email trước khi vào khu vực quản trị');
  expect(read('src/lib/locales/en.ts')).toContain('always pass an emailed OTP before entering the admin area');
  expect(read('src/lib/locales/legal-vi.ts')).toContain('luôn phải qua OTP qua email trước khi vào khu vực quản trị');
  expect(read('src/lib/locales/legal-en.ts')).toContain('always pass an emailed OTP before entering the admin area');
  // No OTP code is ever logged.
  expect(auth).not.toContain('console.log(challenge.code');
  expect(read('server/accounts.ts')).not.toContain('console.log(code');
});

test('reviewer fixes: API-process /metrics needs OTP proof; reset onto new email revokes share artifacts', async () => {
  // server/index.ts runs outside the Astro middleware gate, so its
  // /metrics full-admin path must check the session OTP proof itself.
  const api = read('server/index.ts');
  expect(api).toContain('sessionCanAccessAdmin(account) && isFullAdmin(account.id)');

  // Mailbox handover via OTP reset must kill split-bill guest links
  // minted for the old owner (same rule as admin email change).
  const actor = (await accounts.createAccount('share-actor@test.local', pw, 'admin'))!;
  const target = (await accounts.createAccount('share-target@test.local', pw, 'admin'))!;
  db.query(`CREATE TABLE IF NOT EXISTS rental_guest_links (
    id TEXT PRIMARY KEY, created_by INTEGER NOT NULL, revoked_at INTEGER)`).run();
  db.query('INSERT INTO rental_guest_links (id, created_by, revoked_at) VALUES (?, ?, NULL)')
    .run('link-1', target.id);
  accounts.resetStaffOtpEnrollment({
    actorAccountId: actor.id, targetAccountId: target.id, newEmail: 'share-new@test.local',
  });
  const link = db.query<{ revoked_at: number | null }, [string]>(
    'SELECT revoked_at FROM rental_guest_links WHERE id = ?').get('link-1');
  expect(link?.revoked_at).not.toBeNull();
});
