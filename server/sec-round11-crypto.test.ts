import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Security round11 (crypto): rotation sweep coverage, OTP HMAC key at
 * rest, wake-link secret floor, invite-code rotation entropy.
 */
const dir = mkdtempSync(join(tmpdir(), 'micahost-sec11-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const secretBox = await import('./secret-box');
const { wakeLinkSecret } = await import('./shop/wake-link');
const { validateProductionEnv } = await import('./env-validation');
const db = accounts.database();
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

const ENV_KEYS = [
  'MICAHOST_CONFIG_ENCRYPTION_KEY',
  'MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS',
  'MICAHOST_SESSION_SECRET',
] as const;
function withEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>, run: () => void) {
  const saved = ENV_KEYS.map((key) => [key, process.env[key]] as const);
  try {
    for (const key of ENV_KEYS) {
      if (values[key] === undefined) delete process.env[key];
      else process.env[key] = values[key];
    }
    run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('rotation sweep covers service_generated_secrets + paypal_settings_previous plaintext', () => {
  const keyA = 'aa'.repeat(32);
  const keyB = 'bb'.repeat(32);
  db.run(`CREATE TABLE IF NOT EXISTS service_generated_secrets (
    service_id TEXT NOT NULL, key TEXT NOT NULL, value_enc TEXT NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    PRIMARY KEY (service_id, key))`);
  // Service secret encrypted under the OLD key; previous-PayPal secret
  // still legacy plaintext. Both must land under the new key, or
  // dropping PREVIOUS bricks the service password / leaks PayPal.
  withEnv({ MICAHOST_CONFIG_ENCRYPTION_KEY: keyA }, () => {
    const enc = secretBox.encryptSecret('rcon-pw-11', 'service-secret:svc11:RCON_PASSWORD');
    db.query(`INSERT INTO service_generated_secrets
        (service_id, key, value_enc, created_at, updated_at) VALUES ('svc11', 'RCON_PASSWORD', ?, 0, 0)
      ON CONFLICT(service_id, key) DO UPDATE SET value_enc = excluded.value_enc`).run(enc);
  });
  db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES ('paypal_settings_previous', ?, 0)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(JSON.stringify({ client_id: 'cid11', client_secret: 'paypal-prev-secret-11', webhook_id: 'wh11' }));

  withEnv({
    MICAHOST_CONFIG_ENCRYPTION_KEY: keyB,
    MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS: keyA,
  }, () => {
    const report = secretBox.rotateAllStoredSecrets({ atomic: true });
    expect(report.failed).toBe(0);
    expect(report.failures).toEqual([]);
  });

  // PREVIOUS dropped: both still decrypt under the new key alone.
  withEnv({ MICAHOST_CONFIG_ENCRYPTION_KEY: keyB }, () => {
    const svc = db.query<{ value_enc: string }, []>(
      "SELECT value_enc FROM service_generated_secrets WHERE service_id = 'svc11'").get()!;
    expect(secretBox.decryptSecret(svc.value_enc, 'service-secret:svc11:RCON_PASSWORD'))
      .toBe('rcon-pw-11');
    const prevRaw = db.query<{ value: string }, []>(
      "SELECT value FROM shop_settings WHERE key = 'paypal_settings_previous'").get()!.value;
    expect(prevRaw).not.toContain('paypal-prev-secret-11');
    const prev = JSON.parse(prevRaw) as Record<string, unknown>;
    expect(String(prev.client_secret).startsWith('enc:v1:')).toBe(true);
    expect(secretBox.decryptSettingSecrets('paypal_settings_previous', prev, ['client_secret'])
      .value.client_secret).toBe('paypal-prev-secret-11');
  });
});

test('OTP HMAC key is encrypted at rest; legacy plaintext migrates preserving the key', async () => {
  const cust = (await accounts.createAccount('otp11@test.local', 'password-12345', 'customer'))!;
  const storedOtpKey = () => db.query<{ value: string }, []>(
    "SELECT value FROM shop_settings WHERE key = 'internal_otp_hmac_key'").get()?.value ?? '';

  // Fresh mint with no env secret: the DB fallback key must not sit
  // in shop_settings as bare hex next to the challenges it protects.
  withEnv({}, () => {
    db.query("DELETE FROM shop_settings WHERE key = 'internal_otp_hmac_key'").run();
    const challenge = accounts.createLoginOtpChallenge(cust.id);
    expect(storedOtpKey()).toContain('enc:v1:');
    expect(storedOtpKey()).not.toMatch(/^[a-f0-9]{64}$/i);
    expect(accounts.verifyLoginOtpChallenge(challenge.challengeId, challenge.code)?.accountId)
      .toBe(cust.id);
  });

  // Legacy bare-hex row: migrated in place with the SAME key value,
  // so a challenge issued before the migration still verifies.
  const legacyHex = 'cd'.repeat(32);
  withEnv({}, () => {
    db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES ('internal_otp_hmac_key', ?, 0)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(legacyHex);
    const challenge = accounts.createLoginOtpChallenge(cust.id);
    expect(storedOtpKey()).toContain('enc:v1:');
    expect(storedOtpKey()).not.toContain(legacyHex);
    const row = db.query<{ code_hash: string }, [string]>(
      'SELECT code_hash FROM login_otp_challenges WHERE challenge_id = ?')
      .get(challenge.challengeId)!;
    const expected = createHmac('sha256', Buffer.from(legacyHex, 'hex'))
      .update(`${challenge.challengeId}:${challenge.code}`).digest('hex');
    expect(row.code_hash).toBe(expected);
    expect(accounts.verifyLoginOtpChallenge(challenge.challengeId, challenge.code)?.accountId)
      .toBe(cust.id);
  });

  // Env secret configured (production): a leftover plaintext row from
  // a dev era is still scrubbed to ciphertext on OTP use.
  withEnv({ MICAHOST_CONFIG_ENCRYPTION_KEY: 'ee'.repeat(32) }, () => {
    db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES ('internal_otp_hmac_key', ?, 0)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(legacyHex);
    const challenge = accounts.createLoginOtpChallenge(cust.id);
    expect(storedOtpKey()).toContain('enc:v1:');
    expect(storedOtpKey()).not.toContain(legacyHex);
    expect(accounts.verifyLoginOtpChallenge(challenge.challengeId, challenge.code)?.accountId)
      .toBe(cust.id);
  });
});

test('rotation sweep encrypts a legacy bare-hex OTP HMAC key row', () => {
  const legacyHex = 'ab'.repeat(32);
  db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES ('internal_otp_hmac_key', ?, 0)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(legacyHex);
  // PREVIOUS = key B from the first test, whose rows share this DB.
  withEnv({
    MICAHOST_CONFIG_ENCRYPTION_KEY: 'ff'.repeat(32),
    MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS: 'bb'.repeat(32),
  }, () => {
    const report = secretBox.rotateAllStoredSecrets({ atomic: true });
    expect(report.failed).toBe(0);
    const raw = db.query<{ value: string }, []>(
      "SELECT value FROM shop_settings WHERE key = 'internal_otp_hmac_key'").get()!.value;
    expect(raw).toContain('enc:v1:');
    expect(raw).not.toContain(legacyHex);
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(secretBox.decryptSettingSecrets('internal_otp_hmac_key', parsed, ['secret'])
      .value.secret).toBe(legacyHex);
  });
});

test('wake-link secret floor is 32 chars at runtime and in env validation', () => {
  expect(wakeLinkSecret({ MICAHOST_WAKE_LINK_SECRET: 'w'.repeat(16) })).toBeNull();
  expect(wakeLinkSecret({ MICAHOST_WAKE_LINK_SECRET: 'wake-secret-0123456789abcdefghi' })).toBeNull(); // 31
  expect(wakeLinkSecret({ MICAHOST_WAKE_LINK_SECRET: 'wake-secret-0123456789abcdefghij' }))
    .toBe('wake-secret-0123456789abcdefghij'); // 32

  const base = {
    NODE_ENV: 'production',
    MICAHOST_ORIGIN: 'https://micahost.space',
    MICAHOST_CONFIG_ENCRYPTION_KEY: '9f2c41a8b7e03d5f1a6c8e2b4d7093f5a1c6e8b2d4f7093a5c1e6b8d2f4a7093',
    MICAHOST_DB: '/opt/micahost/data/micahost.sqlite',
    MICAHOST_SESSION_SECRET: 'session-secret-0123456789abcdefghij',
    SEPAY_BANK_CODE: 'ICB',
    SEPAY_ACCOUNT_NUMBER: '123456789',
    SEPAY_WEBHOOK_TOKEN: 'sepay-token-0123456789abcdef',
    TURNSTILE_SITE_KEY: 'site',
    TURNSTILE_SECRET_KEY: 'secret',
    MICAHOST_SMTP_URL: 'smtps://user:pass@smtp.example.com:465',
    MICAHOST_EMAIL_FROM: 'Micahost <no-reply@micahost.space>',
  };
  const short = validateProductionEnv({ ...base, MICAHOST_WAKE_LINK_SECRET: 'wake-secret-0123456789abcdefghi' });
  expect(short.errors.some((e) => e.includes('MICAHOST_WAKE_LINK_SECRET') && e.includes('32'))).toBe(true);
  const ok = validateProductionEnv({ ...base, MICAHOST_WAKE_LINK_SECRET: 'wake-secret-0123456789abcdefghij' });
  expect(ok.errors.filter((e) => e.includes('MICAHOST_WAKE_LINK_SECRET'))).toEqual([]);
});

test('email-change invite rotation uses the full invite alphabet, not 32-bit hex', async () => {
  const admin = (await accounts.createAccount('admin11@test.local', 'password-12345', 'admin'))!;
  const host = (await accounts.createAccount('host11@test.local', 'password-12345', 'customer'))!;
  db.run(`CREATE TABLE IF NOT EXISTS rental_sessions (
    id TEXT PRIMARY KEY, host_account_id INTEGER NOT NULL, status TEXT NOT NULL,
    invite_code TEXT NOT NULL UNIQUE, updated_at INTEGER NOT NULL)`);
  const now = Date.now();
  for (let i = 0; i < 24; i += 1) {
    db.query(`INSERT INTO rental_sessions (id, host_account_id, status, invite_code, updated_at)
              VALUES (?, ?, 'collecting', ?, ?)`)
      .run(`sess11-${i}`, host.id, `OLD11-${String(i).padStart(2, '0')}`, now);
  }
  await accounts.adminUpdateCustomerAccount(host.id, admin.id,
    { email: 'host11-new@test.local', fullName: 'Host' });
  const codes = db.query<{ invite_code: string }, [number]>(
    'SELECT invite_code FROM rental_sessions WHERE host_account_id = ?').all(host.id)
    .map((row) => row.invite_code);
  expect(codes).toHaveLength(24);
  // Same alphabet/entropy as session-rental newInviteCode (31^8):
  // 8 hex chars would be only 32 bits and visibly hex-only.
  for (const code of codes) {
    expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/);
  }
  expect(new Set(codes).size).toBe(24);
});
