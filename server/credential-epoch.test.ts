import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Credential epoch: a login proof checked before a credential
   mutation must not mint a session/OTP challenge after the revoke
   that mutation ran. Covers the authenticate -> changePassword ->
   startSession race, the kept self-change session, stale OTP
   challenges, and ban/role bumps. */

const dir = mkdtempSync(join(tmpdir(), 'micahost-cred-epoch-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const db = accounts.database();
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

// changePassword's failure limiter is module-global and keyed by
// account id; other suites in the same process reuse low ids on
// their own fresh DBs and can exhaust this file's bucket. Shift ids
// far away with cheap filler rows (no Argon2).
db.transaction(() => {
  const ins = db.query(
    "INSERT INTO accounts (email, password_hash, role) VALUES (?, 'x', 'customer')");
  for (let i = 0; i < 50_000; i += 1) ins.run(`filler-${i}@test.local`);
}).immediate();

const epochOf = (id: number) => db.query<{ credential_epoch: number }, [number]>(
  'SELECT credential_epoch FROM accounts WHERE id = ?').get(id)!.credential_epoch;

test('race: authenticate with old password, password change lands, stale-epoch mint refused', async () => {
  const cust = (await accounts.createAccount('race@test.local', 'old-password-123', 'customer'))!;
  const mine = accounts.startSession(cust.id);
  const other = accounts.startSession(cust.id);

  // Proof checked against the old credential/epoch...
  const proof = (await accounts.authenticate('race@test.local', 'old-password-123'))!;
  expect(proof.credential_epoch).toBe(epochOf(cust.id));

  // ...then the password changes (revoke runs, epoch bumps)...
  await accounts.changePassword(cust.id, mine.token, 'old-password-123', 'new-password-123');
  expect(epochOf(cust.id)).toBe((proof.credential_epoch ?? 0) + 1);

  // ...so minting from the stale proof is refused, session + OTP alike.
  expect(() => accounts.startSession(cust.id, { expectedEpoch: proof.credential_epoch }))
    .toThrow(accounts.CredentialEpochMismatchError);
  expect(() => accounts.createLoginOtpChallenge(cust.id, '', proof.credential_epoch))
    .toThrow(accounts.CredentialEpochMismatchError);

  // The session that performed the self change was re-stamped and
  // stays signed in; the other session is gone.
  expect(accounts.sessionAccount(mine.token)?.id).toBe(cust.id);
  expect(accounts.sessionAccount(other.token)).toBeNull();

  // Fresh proof against the new password mints normally.
  const fresh = (await accounts.authenticate('race@test.local', 'new-password-123'))!;
  const session = accounts.startSession(cust.id, { expectedEpoch: fresh.credential_epoch });
  expect(accounts.sessionAccount(session.token)?.id).toBe(cust.id);
  const challenge = accounts.createLoginOtpChallenge(cust.id, '', fresh.credential_epoch);
  const verified = accounts.verifyLoginOtpChallenge(challenge.challengeId, challenge.code)!;
  expect(verified.credentialEpoch).toBe(fresh.credential_epoch ?? -1);
});

test('OTP challenge from before a credential change is refused at verify', async () => {
  const cust = (await accounts.createAccount('otp-epoch@test.local', 'password-12345', 'customer'))!;
  // Mint, change the password (revoke deletes the challenge and
  // bumps the epoch), then rewind a fresh challenge's stored epoch
  // to the pre-change value: verify must refuse it even though the
  // code itself is correct.
  const staleEpoch = epochOf(cust.id);
  const mine = accounts.startSession(cust.id);
  await accounts.changePassword(cust.id, mine.token, 'password-12345', 'password-67890');
  const fresh = accounts.createLoginOtpChallenge(cust.id);
  db.query('UPDATE login_otp_challenges SET credential_epoch = ? WHERE challenge_id = ?')
    .run(staleEpoch, fresh.challengeId);
  expect(accounts.verifyLoginOtpChallenge(fresh.challengeId, fresh.code)).toBeNull();
});

test('reset / admin email change / ban / role change bump the epoch', async () => {
  const admin = (await accounts.createAccount('epoch-admin@test.local', 'password-12345', 'admin'))!;
  const cust = (await accounts.createAccount('epoch-cust@test.local', 'password-12345', 'customer'))!;

  // Password reset.
  let before = epochOf(cust.id);
  const reset = accounts.createPasswordReset('epoch-cust@test.local')!;
  expect(await accounts.resetPassword(reset.token, 'reset-password-1')).toBe(true);
  expect(epochOf(cust.id)).toBe(before + 1);

  // Admin email change (no password): stale proof cannot mint.
  const proof = (await accounts.authenticate('epoch-cust@test.local', 'reset-password-1'))!;
  before = epochOf(cust.id);
  await accounts.adminUpdateCustomerAccount(cust.id, admin.id, {
    email: 'epoch-cust2@test.local', fullName: '',
  });
  expect(epochOf(cust.id)).toBe(before + 1);
  expect(() => accounts.startSession(cust.id, { expectedEpoch: proof.credential_epoch }))
    .toThrow(accounts.CredentialEpochMismatchError);

  // Profile-only admin edit does not bump.
  before = epochOf(cust.id);
  await accounts.adminUpdateCustomerAccount(cust.id, admin.id, {
    email: 'epoch-cust2@test.local', fullName: 'Epoch Cust',
  });
  expect(epochOf(cust.id)).toBe(before);

  // Ban bumps (and unban does not revive stale mints).
  const proof2 = (await accounts.authenticate('epoch-cust2@test.local', 'reset-password-1'))!;
  accounts.setAccountBanStatus(cust.id, admin.id, true, 'test');
  expect(epochOf(cust.id)).toBe(before + 1);
  accounts.setAccountBanStatus(cust.id, admin.id, false);
  expect(() => accounts.startSession(cust.id, { expectedEpoch: proof2.credential_epoch }))
    .toThrow(accounts.CredentialEpochMismatchError);

  // Role change bumps.
  before = epochOf(cust.id);
  expect(accounts.updateAccountRole(cust.id, 'admin', admin.id)).toBe(true);
  expect(epochOf(cust.id)).toBe(before + 1);
});

test('session row with a stale epoch is not a live session', async () => {
  const cust = (await accounts.createAccount('stale-session@test.local', 'password-12345', 'customer'))!;
  const session = accounts.startSession(cust.id);
  expect(accounts.sessionAccount(session.token)?.id).toBe(cust.id);
  db.query('UPDATE accounts SET credential_epoch = credential_epoch + 1 WHERE id = ?').run(cust.id);
  expect(accounts.sessionAccount(session.token)).toBeNull();
  expect(accounts.listAccountSessions(cust.id)).toHaveLength(0);
});

test('revoke-others keeps the acting session live and refuses stale mints', async () => {
  const cust = (await accounts.createAccount('revoke-epoch@test.local', 'password-12345', 'customer'))!;
  const proof = (await accounts.authenticate('revoke-epoch@test.local', 'password-12345'))!;
  const mine = accounts.startSession(cust.id);
  accounts.startSession(cust.id);
  expect(accounts.revokeOtherAccountSessions(cust.id, mine.token)).toBe(1);
  expect(accounts.sessionAccount(mine.token)?.id).toBe(cust.id);
  expect(() => accounts.startSession(cust.id, { expectedEpoch: proof.credential_epoch }))
    .toThrow(accounts.CredentialEpochMismatchError);
});
