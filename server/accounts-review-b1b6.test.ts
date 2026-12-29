import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(60_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** External accounts/db review 2026-12-29: B1 parallel password
 *  guessing, B2 sensitiveChange recompute, B3 dummyHash cache,
 *  B5 banned staff power, B6 ban-value consistency. */
const dir = mkdtempSync(join(tmpdir(), 'micahost-acct-review-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const db = accounts.database();
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

test('B1: parallel wrong current-password guesses are capped at 5 verifies', async () => {
  const acct = await accounts.createAccount('parallel@test.local', 'current-pass-1', 'customer');
  const results = await Promise.allSettled(
    Array.from({ length: 20 }, () =>
      accounts.changePassword(acct!.id, undefined, 'wrong-guess', 'next-pass-123')),
  );
  const messages = results.map((r) => r.status === 'rejected' ? String(r.reason?.message ?? r.reason) : 'ok');
  expect(messages.filter((m) => m === 'invalid password').length).toBeLessThanOrEqual(5);
  expect(messages.filter((m) => m === 'rate limited').length).toBeGreaterThanOrEqual(15);
  // Correct password is also refused inside the window.
  await expect(accounts.changePassword(acct!.id, undefined, 'current-pass-1', 'next-pass-123'))
    .rejects.toThrow('rate limited');
});

test('B5+B6: banned staff hold no power; banned_at 0/negative is not a ban', async () => {
  const admin = await accounts.createAccount('boss@test.local', 'password-12345', 'admin');
  expect(accounts.isFullAdmin(admin!.id)).toBe(true);
  expect(accounts.hasStaffPermission(admin!.id, 7)).toBe(true);
  expect(accounts.staffPermissionMask(admin!.id)).toBeNull();

  db.query('UPDATE accounts SET banned_at = ? WHERE id = ?').run(Date.now(), admin!.id);
  expect(accounts.isFullAdmin(admin!.id)).toBe(false);
  expect(accounts.hasStaffPermission(admin!.id, 7)).toBe(false);
  expect(accounts.staffPermissionMask(admin!.id)).toBe(0n);
  expect(accounts.getAccountBanStatus('boss@test.local')?.banned).toBe(true);
  expect(await accounts.authenticate('boss@test.local', 'password-12345')).toBeNull();

  for (const legacy of [0, -5]) {
    db.query('UPDATE accounts SET banned_at = ? WHERE id = ?').run(legacy, admin!.id);
    expect(accounts.getAccountBanStatus('boss@test.local')).toEqual(
      { banned: false, bannedAt: null, reason: '' });
    expect(accounts.isFullAdmin(admin!.id)).toBe(true);
    const session = accounts.startSession(admin!.id);
    expect(accounts.sessionAccount(session.token)?.id).toBe(admin!.id);
    expect((await accounts.authenticate('boss@test.local', 'password-12345'))?.id).toBe(admin!.id);
  }
  db.query('UPDATE accounts SET banned_at = NULL WHERE id = ?').run(admin!.id);
});

test('B2+B3: sensitive change recomputed in tx; dummy hash cache clears on failure', () => {
  const src = readFileSync(join(import.meta.dir, 'accounts.ts'), 'utf8');
  // B2: sensitivity derives from the fresh in-transaction target row.
  expect(src).toContain('const sensitiveChangeInTx = Boolean(nextHash) || normalizeEmail(target.email) !== nextEmail;');
  expect(src).toContain('if (sensitiveChangeInTx && !isFullAdmin(actorAccountId))');
  // B3: rejected dummy-hash promise is evicted, not cached forever.
  expect(src).toContain('if (dummyHash === cached) dummyHash = undefined;');
});
