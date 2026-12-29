import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'micahost-admin-bughunt-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const bootstrap = await import('./admin-bootstrap');
const locks = await import('./service-locks');
const secretBox = await import('./secret-box');
const oauth = await import('./oauth');
const db = accounts.database();

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

test('restore lock is DB-backed: other owner blocks, stale row is stealable, non-owner release is a no-op', () => {
  locks.ensureServiceLockSchema(db);
  const now = Date.now();
  // Another process holds it (fresh heartbeat).
  db.query(`INSERT INTO service_restore_locks (service_id, owner_token, acquired_at, heartbeat_at)
            VALUES ('svc-1', 'other-process', ?, ?)`).run(now, now);
  expect(locks.isRestoreInProgress('svc-1')).toBe(true);
  expect(locks.acquireRestoreLock('svc-1')).toBe(false);
  // Release without owning must not clear the other process's lock.
  locks.releaseRestoreLock('svc-1');
  expect(locks.isRestoreInProgress('svc-1')).toBe(true);
  // Owner died: heartbeat far past TTL -> takeover succeeds.
  db.query("UPDATE service_restore_locks SET heartbeat_at = ? WHERE service_id = 'svc-1'")
    .run(now - 60 * 60_000);
  expect(locks.isRestoreInProgress('svc-1')).toBe(false);
  expect(locks.acquireRestoreLock('svc-1')).toBe(true);
  expect(locks.acquireRestoreLock('svc-1')).toBe(false);
  locks.releaseRestoreLock('svc-1');
  expect(locks.isRestoreInProgress('svc-1')).toBe(false);
  expect(db.query("SELECT COUNT(*) AS n FROM service_restore_locks WHERE service_id = 'svc-1'")
    .get()).toEqual({ n: 0 });
});

test('databaseLooksLive counts customers/balances even with zero orders', async () => {
  const created = await bootstrap.createAdminBootstrap({
    email: 'boss2@example.test', password: 'Tr7!mQ9x-K2pLw', production: false,
  });
  expect(created.ok).toBe(true);
  expect(bootstrap.databaseLooksLive(db)).toBe(false);
  db.query(`INSERT INTO accounts (email, username, password_hash, role, full_name, created_at)
            VALUES ('cust@example.test', '', 'x', 'customer', '', ?)`).run(Date.now());
  expect(bootstrap.databaseLooksLive(db)).toBe(true);
  const second = await bootstrap.createAdminBootstrap({
    email: 'second2@example.test', password: 'Tr7!mQ9x-K2pLw', production: false,
  });
  expect(second).toMatchObject({ ok: false, code: 'confirm-required' });
});

test('OAuth first sign-in does not invalidate an operator-created admin password', async () => {
  const before = db.query<{ password_hash: string; password_set: number }, []>(
    "SELECT password_hash, password_set FROM accounts WHERE email = 'boss2@example.test'",
  ).get()!;
  const result = await oauth.findOrCreateOAuthAccount('boss2@example.test', 'Boss');
  expect(result.passwordInvalidated).toBe(false);
  const after = db.query<{ password_hash: string; password_set: number; email_verified_at: number | null }, []>(
    "SELECT password_hash, password_set, email_verified_at FROM accounts WHERE email = 'boss2@example.test'",
  ).get()!;
  expect(after.password_hash).toBe(before.password_hash);
  expect(after.password_set).toBe(before.password_set);
  expect(after.email_verified_at).not.toBeNull();
});

test('databasePath: empty is unset, relative anchors to project root not cwd', () => {
  const saved = process.env.MICAHOST_DB;
  try {
    process.env.MICAHOST_DB = '   ';
    expect(accounts.databasePath()).toEndWith(join('data', 'micahost.sqlite'));
    process.env.MICAHOST_DB = 'data/relative.sqlite';
    const resolved = accounts.databasePath();
    expect(resolved).toEndWith(join('data', 'relative.sqlite'));
    expect(resolved.startsWith(process.cwd())).toBe(true); // repo root == cwd in tests
    expect(resolved).not.toContain(dir);
  } finally {
    process.env.MICAHOST_DB = saved;
  }
});

test('rotate sweep encrypts known plaintext settings + in-flight ciPassword; atomic mode rolls back on failure', () => {
  const savedEnv = { ...process.env };
  try {
    const keyA = 'aa'.repeat(32);
    const keyB = 'bb'.repeat(32);
    // Legacy plaintext known secret field.
    db.run(`CREATE TABLE IF NOT EXISTS shop_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)`);
    db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES ('sepay_settings', ?, 0)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(JSON.stringify({ webhook_token: 'plain-token-123', bank: 'VCB' }));
    // In-flight proxmox job with ciPassword encrypted under key A.
    process.env.MICAHOST_CONFIG_ENCRYPTION_KEY = keyA;
    delete process.env.MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS;
    const jobInput = secretBox.encryptSettingSecrets(
      'proxmox_provision_job', { ciPassword: 'root-pw-123' }, ['ciPassword']);
    db.run('PRAGMA foreign_keys = OFF');
    db.query(`INSERT INTO proxmox_provision_jobs
                (id, service_id, actor_account_id, node, vmid, phase, input_json, status, created_at, updated_at)
              VALUES ('job-1', 'svc-x', 1, 'node1', 100, 'clone', ?, 'running', 0, 0)
              ON CONFLICT(id) DO UPDATE SET input_json = excluded.input_json, status = 'running'`)
      .run(JSON.stringify(jobInput));
    db.run('PRAGMA foreign_keys = ON');

    // Rotate A -> B without PREVIOUS: job row undecryptable, atomic
    // mode must roll back the plaintext encryption too.
    process.env.MICAHOST_CONFIG_ENCRYPTION_KEY = keyB;
    const failed = secretBox.rotateAllStoredSecrets({ atomic: true });
    expect(failed.failed).toBeGreaterThan(0);
    expect(failed.rolledBack).toBe(true);
    const stillPlain = JSON.parse(db.query<{ value: string }, []>(
      "SELECT value FROM shop_settings WHERE key = 'sepay_settings'").get()!.value);
    expect(stillPlain.webhook_token).toBe('plain-token-123');

    // With PREVIOUS=A the whole sweep lands under B.
    process.env.MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS = keyA;
    const ok = secretBox.rotateAllStoredSecrets({ atomic: true });
    expect(ok.failed).toBe(0);
    expect(ok.encryptedPlaintext).toBeGreaterThanOrEqual(1);
    const rotated = JSON.parse(db.query<{ value: string }, []>(
      "SELECT value FROM shop_settings WHERE key = 'sepay_settings'").get()!.value);
    expect(rotated.webhook_token.startsWith('enc:v1:')).toBe(true);
    expect(rotated.bank).toBe('VCB');
    delete process.env.MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS;
    const job = JSON.parse(db.query<{ input_json: string }, []>(
      "SELECT input_json FROM proxmox_provision_jobs WHERE id = 'job-1'").get()!.input_json);
    expect(secretBox.decryptSettingSecrets('proxmox_provision_job', job, ['ciPassword'])
      .value.ciPassword).toBe('root-pw-123');
  } finally {
    process.env = savedEnv;
  }
});
