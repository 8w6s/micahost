import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'micahost-admin-bootstrap-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const bootstrap = await import('./admin-bootstrap');
let db = accounts.database();

beforeAll(() => {
  accounts.closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'bootstrap.sqlite');
  db = accounts.database();
});

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

const STRONG = 'Tr7!mQ9x-K2pLw';

test('L5: weak admin passwords are rejected beyond length', () => {
  for (const weak of [
    'aaaaaaaaaaaa', // one distinct char
    'abcabcabcabc', // repeated pattern
    'Password123!', // common substring despite 4 classes
    'admin-admin-99', // common substring
    'onlylowercase', // 1 class, too short for passphrase rule
    'short1!A', // too short
  ]) {
    expect(bootstrap.weakAdminPasswordReason(weak, 'boss@example.test')).not.toBeNull();
  }
  expect(bootstrap.weakAdminPasswordReason('bossman-2026!X', 'bossman@example.test'))
    .toContain('email');
  expect(bootstrap.weakAdminPasswordReason(STRONG, 'boss@example.test')).toBeNull();
  expect(bootstrap.weakAdminPasswordReason('correct horse battery staple', 'boss@example.test'))
    .toBeNull();
  expect(bootstrap.weakAdminPasswordReason('test-only-pw-12345', 'admin@example.test')).toBeNull();
});

test('L5: first admin creates with audit row; weak password creates nothing', async () => {
  const weak = await bootstrap.createAdminBootstrap({
    email: 'weak@example.test', password: 'aaaaaaaaaaaa', production: true,
  });
  expect(weak).toMatchObject({ ok: false, code: 'weak-password' });
  expect(db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM accounts').get()?.count).toBe(0);

  const created = await bootstrap.createAdminBootstrap({
    email: 'boss@example.test', password: STRONG, production: true,
  });
  expect(created.ok).toBe(true);
  const audit = db.query<{ action: string; target_id: string; detail: string }, []>(
    'SELECT action, target_id, detail FROM admin_audit_logs ORDER BY id DESC LIMIT 1',
  ).get();
  expect(audit?.action).toContain('admin:create');
  expect(audit?.detail).toContain('boss@example.test');
  expect(audit?.detail).not.toContain(STRONG);
});

test('L5: second admin needs confirm in production OR on a live-looking DB', async () => {
  // Production env: confirm required.
  const prod = await bootstrap.createAdminBootstrap({
    email: 'second@example.test', password: STRONG, production: true,
  });
  expect(prod).toMatchObject({ ok: false, code: 'confirm-required' });

  // No production env, but DB has business rows (live host, systemd env
  // not loaded): still confirm required.
  const bossId = db.query<{ id: number }, []>(
    "SELECT id FROM accounts WHERE email = 'boss@example.test'",
  ).get()!.id;
  db.query(`INSERT INTO wallet_transactions
    (id, account_id, type, amount, balance_after, reference_type, reference_id, note, created_at)
    VALUES (?, ?, 'topup', 1000, 1000, 'test', 'x', 'live row', 0)`)
    .run(crypto.randomUUID(), bossId);
  expect(bootstrap.databaseLooksLive(db)).toBe(true);
  const live = await bootstrap.createAdminBootstrap({
    email: 'second@example.test', password: STRONG, production: false,
  });
  expect(live).toMatchObject({ ok: false, code: 'confirm-required' });

  // Explicit confirm mints it, with its own audit row.
  const confirmed = await bootstrap.createAdminBootstrap({
    email: 'second@example.test', password: STRONG, production: false, confirm: true,
  });
  expect(confirmed.ok).toBe(true);
  const audits = db.query<{ count: number }, []>(
    "SELECT COUNT(*) AS count FROM admin_audit_logs WHERE action LIKE '%admin:create%'",
  ).get()?.count;
  expect(audits).toBe(2);

  // Duplicate email never escalates the existing account.
  const dup = await bootstrap.createAdminBootstrap({
    email: 'boss@example.test', password: STRONG, production: true, confirm: true,
  });
  expect(dup).toMatchObject({ ok: false, code: 'email-used' });
});

test('L5: concurrent first-run creates in production mint exactly one admin', async () => {
  accounts.closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'race.sqlite');
  db = accounts.database();
  const [a, b] = await Promise.all([
    bootstrap.createAdminBootstrap({ email: 'race-a@example.test', password: STRONG, production: true }),
    bootstrap.createAdminBootstrap({ email: 'race-b@example.test', password: STRONG, production: true }),
  ]);
  expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
  const loser = a.ok ? b : a;
  expect(loser).toMatchObject({ ok: false, code: 'confirm-required' });
  expect(db.query<{ count: number }, []>(
    "SELECT COUNT(*) AS count FROM accounts WHERE role = 'admin'",
  ).get()?.count).toBe(1);
});
