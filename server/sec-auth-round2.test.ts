import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Security round 2 (auth/session/OTP/OAuth/staff), new directions:
   1. Break-glass / staff-OTP-reset email lookups were exact-case while
      every other lookup is LOWER(email): a legacy mixed-case admin was
      unfindable by the sole-admin recovery CLI, and resetting a staff
      mailbox onto a legacy mixed-case customer email missed the
      conflict check (raw UNIQUE throw, or a duplicate mailbox row
      where the lower-unique index could not be built).
   2. Registration accepted mailbox-undeliverable emails (a..b@x,
      a,b@x, a@-x..y) that the mail layer's recipient spec rejects:
      OTP/reset/ban mail could never arrive, so the account was
      squatted/locked from birth.
   3. Sessions per account were unbounded (OAuth callback has only a
      per-IP bucket): distributed sign-ins mint unlimited 7-day
      sessions + an unbounded account-page session list.
   4. OAuth state/next cookies lacked the __Host- prefix the session
      cookie has: a sibling customer subdomain could toss a
      Domain=parent state cookie and defeat the login-CSRF state check.
   5. assign/revoke/save staff guards ran only BEFORE the write
      transaction (siblings re-check inside): a concurrent promotion
      to full admin / mask widening between check and write let
      limited bit-7 staff demote/revoke/grant beyond their mask. */

const dir = mkdtempSync(join(tmpdir(), 'micahost-sec-auth2-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const bootstrap = await import('./admin-bootstrap');
const db = accounts.database();
const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

function insertAccount(email: string, role: 'customer' | 'admin') {
  return Number(db.query(
    'INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, ?, ?, 0)',
  ).run(email, 'test-hash', role).lastInsertRowid);
}

test('break-glass finds a legacy mixed-case admin by normalized email', () => {
  const id = insertAccount('MixedCase.Boss@Example.Test', 'admin');
  const res = accounts.breakGlassResetAdminOtp({ email: 'mixedcase.boss@example.test' });
  expect(res.accountId).toBe(id);
});

test('staff OTP reset onto a legacy mixed-case email hits the conflict check', async () => {
  const actor = (await accounts.createAccount('round2-full@test.local', 'password-12345', 'admin'))!;
  const staff = (await accounts.createAccount('round2-staff@test.local', 'password-12345', 'admin'))!;
  insertAccount('Legacy.Customer@Example.Test', 'customer');
  expect(() => accounts.resetStaffOtpEnrollment({
    actorAccountId: actor.id,
    targetAccountId: staff.id,
    newEmail: 'legacy.customer@example.test',
  })).toThrow('Email này đã được sử dụng bởi tài khoản khác.');
  const row = db.query<{ email: string }, [number]>('SELECT email FROM accounts WHERE id = ?').get(staff.id);
  expect(row?.email).toBe('round2-staff@test.local');
});

test('account creation rejects mailbox-undeliverable emails', async () => {
  for (const email of [
    'a..b@example.test',
    'a,b@example.test',
    'a;-b@example.test',
    'a@-example.test',
    'a@example..test',
    `${'a'.repeat(65)}@example.test`,
    'a@example.123',
  ]) {
    await expect(accounts.createAccount(email, 'password-12345', 'customer'))
      .rejects.toThrow('invalid account');
  }
  const ok = await accounts.createAccount("o'brien+tag@example.test", 'password-12345', 'customer');
  expect(ok?.email).toBe("o'brien+tag@example.test");
});

test('sessions per account are capped, newest survives, oldest revoked', async () => {
  const acct = (await accounts.createAccount('round2-sessions@test.local', 'password-12345', 'customer'))!;
  const tokens: string[] = [];
  for (let i = 0; i < 25; i += 1) tokens.push(accounts.startSession(acct.id).token);
  const listed = accounts.listAccountSessions(acct.id, tokens[tokens.length - 1]);
  expect(listed.length).toBeLessThanOrEqual(accounts.MAX_SESSIONS_PER_ACCOUNT);
  expect(accounts.sessionAccount(tokens[tokens.length - 1])?.id).toBe(acct.id);
  expect(accounts.sessionAccount(tokens[0])).toBeNull();
});

test('oauth state/next cookies use __Host- prefix on secure origins', () => {
  const initiate = read('src/pages/api/auth/oauth/[provider].ts');
  const callback = read('src/pages/api/auth/oauth/[provider]/callback.ts');
  const oauth = read('server/oauth.ts');
  expect(oauth).toContain('__Host-micahost_oauth_state');
  expect(oauth).toContain('__Host-micahost_oauth_next');
  expect(initiate).toContain('oauthCookieNames(secure)');
  expect(callback).toContain('oauthCookieNames(secure)');
  // The plain names must never be set/read unconditionally any more.
  expect(initiate).not.toContain("cookies.set('micahost_oauth_state'");
  expect(callback).not.toContain("cookies.get('micahost_oauth_state')");
});

test('staff assign/revoke/save re-check guards inside the write transaction', () => {
  const src = read('server/accounts.ts');
  const cases: Array<[string, string, string]> = [
    ['assignStaffMember', 'revokeStaffMember', 'assertAssignAllowed();'],
    ['revokeStaffMember', 'isFullAdmin', 'assertRevokeAllowed();'],
    ['saveStaffRole', 'deleteStaffRole', 'assertSaveAllowed();'],
  ];
  for (const [fn, nextFn, guardCall] of cases) {
    const body = src.slice(src.indexOf(`export function ${fn}`), src.indexOf(`export function ${nextFn}`));
    // Guard body carries the bit-7 + mask/full-admin checks...
    expect(body).toContain("hasStaffPermission(input.actorAccountId, 7)");
    expect(body).toContain('assertMaskWithinActor');
    // ...and is invoked inside the write transaction, not only before it.
    const inTx = body.slice(body.indexOf('db.transaction'));
    expect(inTx).toContain(guardCall);
  }
  const assign = src.slice(src.indexOf('export function assignStaffMember'), src.indexOf('export function revokeStaffMember'));
  expect(assign).toContain('isFullAdmin(input.actorAccountId)');
  const revoke = src.slice(src.indexOf('export function revokeStaffMember'), src.indexOf('export function isFullAdmin'));
  expect(revoke).toContain('isFullAdmin(input.actorAccountId)');
});

test('admin bootstrap refuses a mailbox held by a legacy mixed-case row', async () => {
  insertAccount('Clash.Boss@Example.Test', 'customer');
  const res = await bootstrap.createAdminBootstrap({
    email: 'clash.boss@example.test',
    password: 'Xk9!mQ2$vL8#nR4&',
    confirm: true,
  });
  expect(res.ok).toBe(false);
  if (!res.ok) expect(res.code).toBe('email-used');
  const admins = db.query<{ n: number }, [string]>(
    "SELECT COUNT(*) AS n FROM accounts WHERE LOWER(email) = ? AND role = 'admin'",
  ).get('clash.boss@example.test');
  expect(admins?.n).toBe(0);
});
