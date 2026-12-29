import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(60_000);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** External review 2026-12-29 regressions: login_history index/marker,
 *  homoglyph reserved names, bounded hash queue, OTP purge, reply index. */
const dir = mkdtempSync(join(tmpdir(), 'micahost-auth-review-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const db = accounts.database();
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

test('homoglyph reserved names are caught and cleaned to Latin/Vietnamese', () => {
  for (const name of ['M\u0456cahost', 'M\u0456c\u0430host', 'Supp\u043ert', '\u0405upport', 'M\u0131cahost'])
    expect(accounts.isReservedDisplayName(name)).toBe(true);
  expect(accounts.cleanDisplayName('Nguyễn Văn A\u2066\u0085😀')).toBe('Nguyễn Văn A');
  expect(accounts.isReservedDisplayName('Minh Anh')).toBe(false);
});

test('login_history unique token index, backfill marker, support reply index exist', () => {
  const idx = db.query<{ name: string; sql: string }, []>(
    "SELECT name, sql FROM sqlite_master WHERE type='index' AND name IN ('login_history_token','support_replies_account_created')").all();
  expect(idx.map((r) => r.name).sort()).toEqual(['login_history_token', 'support_replies_account_created']);
  expect(idx.find((r) => r.name === 'login_history_token')!.sql).toContain('UNIQUE');
  const marker = db.query<{ value: string }, []>(
    "SELECT value FROM shop_settings WHERE key='login_history_backfilled_v1'").get();
  expect(marker?.value).toBe('1');
});

test('expired OTP challenges are purged, fresh kept', async () => {
  const acct = await accounts.createAccount('otp-purge@test.local', 'password-12345', 'customer');
  const now = Date.now();
  const ins = db.query('INSERT INTO login_otp_challenges (challenge_id, account_id, code_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)');
  ins.run('expired-1', acct!.id, 'x', now - 1000, now - 2000);
  ins.run('fresh-1', acct!.id, 'x', now + 60_000, now);
  accounts.purgeExpiredAuthTokens(now);
  const left = db.query<{ challenge_id: string }, []>('SELECT challenge_id FROM login_otp_challenges').all();
  expect(left.map((r) => r.challenge_id)).toEqual(['fresh-1']);
});

test('hash queue is bounded: burst beyond cap+waiters rejects with 503 error', async () => {
  const results = await Promise.allSettled(
    Array.from({ length: 48 }, () => accounts.hashPassword('password-12345')));
  const busy = results.filter((r) => r.status === 'rejected'
    && r.reason instanceof accounts.HashQueueBusyError
    && (r.reason as InstanceType<typeof accounts.HashQueueBusyError>).status === 503);
  expect(busy.length).toBeGreaterThan(0);
  expect(results.some((r) => r.status === 'fulfilled')).toBe(true);
});
