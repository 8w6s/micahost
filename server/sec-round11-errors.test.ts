import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Security round11 (error handling / fail-open / partial failure):
 * corrupt stored config must not resurrect env config, one poison row
 * must not block a sweep, corrupt idempotency results must not poison
 * a key forever, and guard checks must fail closed on DB errors.
 */
const dbPath = join(tmpdir(), `micahost-sec11err-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;

let accounts: typeof import('./accounts');
let database: typeof import('./accounts').database;
let payments: typeof import('./payments');
let shop: typeof import('./shop');
let notifications: typeof import('./notifications');
let ovhcloud: typeof import('./ovhcloud');
let proxmox: typeof import('./proxmox');
let sessionRental: typeof import('./session-rental');
let idempotency: typeof import('./idempotency');
let serviceLocks: typeof import('./service-locks');
let ipam: typeof import('./shop/ipam');
let vncBridge: typeof import('./vnc-bridge');
let pricing: typeof import('./pricing');
let ownerId: number;

const ENV_KEYS = [
  'SEPAY_WEBHOOK_TOKEN', 'SEPAY_ACCOUNT_NUMBER', 'SEPAY_ACCOUNT_NAME', 'SEPAY_BANK_CODE',
  'PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET', 'PAYPAL_WEBHOOK_ID', 'PAYPAL_MODE',
  'MICAHOST_SMTP_URL', 'MICAHOST_EMAIL_FROM',
  'OVH_APP_KEY', 'OVH_APP_SECRET', 'OVH_CONSUMER_KEY',
  'MICAHOST_PROXMOX_URL', 'MICAHOST_PROXMOX_TOKEN_ID', 'MICAHOST_PROXMOX_TOKEN_SECRET',
] as const;
const savedEnv = new Map<string, string | undefined>();

function setSetting(key: string, value: string) {
  database().query(
    'INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  ).run(key, value, Date.now());
}
function deleteSetting(key: string) {
  database().query('DELETE FROM shop_settings WHERE key = ?').run(key);
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  accounts = await import('./accounts');
  ({ database } = accounts);
  payments = await import('./payments');
  shop = await import('./shop');
  notifications = await import('./notifications');
  ovhcloud = await import('./ovhcloud');
  proxmox = await import('./proxmox');
  sessionRental = await import('./session-rental');
  idempotency = await import('./idempotency');
  serviceLocks = await import('./service-locks');
  ipam = await import('./shop/ipam');
  vncBridge = await import('./vnc-bridge');
  pricing = await import('./pricing');
  ownerId = Number(database().query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES ('sec11err@example.test', 'x', 'customer', 100000)",
  ).run().lastInsertRowid);
});

afterAll(() => {
  accounts.closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test('corrupt sepay_settings does not resurrect env SePay', () => {
  process.env.SEPAY_WEBHOOK_TOKEN = 't'.repeat(40);
  process.env.SEPAY_ACCOUNT_NUMBER = '123456789';
  process.env.SEPAY_ACCOUNT_NAME = 'ENV NAME';
  process.env.SEPAY_BANK_CODE = 'VCB';
  setSetting('sepay_settings', '{corrupt json');
  const settings = payments.getSepaySettings();
  expect(settings.enabled).toBe(false);
  expect(settings.webhook_token).toBe('');
  // Checkout availability + invoice snapshot use the same stored row:
  // corrupt must read as disabled there too, not env-enabled.
  expect(shop.isCheckoutAvailable()).toBe(false);
  deleteSetting('sepay_settings');
});

test('corrupt paypal_settings does not resurrect env PayPal credentials', () => {
  process.env.PAYPAL_CLIENT_ID = 'env-client';
  process.env.PAYPAL_CLIENT_SECRET = 'env-secret';
  process.env.PAYPAL_WEBHOOK_ID = 'env-webhook';
  process.env.PAYPAL_MODE = 'live';
  setSetting('paypal_settings', '{"enabled":true,"client_secret":"enc:v1:bad:bad:bad"}');
  const settings = payments.getPaypalSettings();
  expect(settings.enabled).toBe(false);
  expect(settings.client_id).toBe('');
  expect(settings.client_secret).toBe('');
  expect(settings.webhook_id).toBe('');
  expect(settings.mode).toBe('sandbox');
  deleteSetting('paypal_settings');
});

test('corrupt crypto_settings stays disabled with no env/key material', () => {
  setSetting('crypto_settings', 'not json at all');
  const settings = payments.getCryptoSettings();
  expect(settings.enabled).toBe(false);
  expect(settings.nowpayments_api_key).toBe('');
  expect(settings.nowpayments_ipn_secret).toBe('');
  deleteSetting('crypto_settings');
});

test('corrupt fx_rates does not resurrect default rates for disabled fiats', () => {
  setSetting('fx_rates', '{broken');
  const rates = payments.getFxRates();
  expect(rates.USD).toBe(0);
  expect(payments.convertVndToFiat(100_000, 'USD')).toBeNull();
  deleteSetting('fx_rates');
});

test('corrupt smtp_config does not fall back to env SMTP', () => {
  process.env.MICAHOST_SMTP_URL = 'smtps://user:pass@smtp.example.test:465';
  process.env.MICAHOST_EMAIL_FROM = 'no-reply@example.test';
  setSetting('smtp_config', '{corrupt');
  expect(notifications.getSmtpPanelSettings().source).toBe('none');
  expect(notifications.emailDeliveryReady()).toBe(false);
  // Clearing the panel row is the intentional revert-to-env path.
  deleteSetting('smtp_config');
  expect(notifications.getSmtpPanelSettings().source).toBe('env');
  delete process.env.MICAHOST_SMTP_URL;
  delete process.env.MICAHOST_EMAIL_FROM;
});

test('corrupt ovhcloud_settings does not resurrect env OVH credentials', () => {
  process.env.OVH_APP_KEY = 'env-app-key';
  process.env.OVH_APP_SECRET = 'env-app-secret';
  process.env.OVH_CONSUMER_KEY = 'env-consumer';
  setSetting('ovhcloud_settings', '{"enabled":true,"appSecret":"enc:v1:bad:bad:bad"}');
  const settings = ovhcloud.getOvhCloudSettings();
  expect(settings.enabled).toBe(false);
  expect(settings.appKey).toBe('');
  expect(settings.appSecret).toBe('');
  expect(settings.consumerKey).toBe('');
  deleteSetting('ovhcloud_settings');
});

test('corrupt proxmox_api_config does not resurrect env Proxmox', () => {
  process.env.MICAHOST_PROXMOX_URL = 'https://pve.example.test:8006';
  process.env.MICAHOST_PROXMOX_TOKEN_ID = 'root@pam!micahost';
  process.env.MICAHOST_PROXMOX_TOKEN_SECRET = 'env-token-secret';
  setSetting('proxmox_api_config', '{corrupt');
  expect(proxmox.getProxmoxPanelSettings().source).toBe('none');
  expect(proxmox.proxmoxConfigured()).toBe(false);
  deleteSetting('proxmox_api_config');
  expect(proxmox.proxmoxConfigured()).toBe(true);
  delete process.env.MICAHOST_PROXMOX_URL;
  delete process.env.MICAHOST_PROXMOX_TOKEN_ID;
  delete process.env.MICAHOST_PROXMOX_TOKEN_SECRET;
});

test('one poison collecting session does not block the rental sweep', () => {
  const db = database();
  sessionRental.ensureSessionRentalTables();
  const now = Date.now();
  const productId = `sec11err-prod-${crypto.randomUUID().slice(0, 8)}`;
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', 'game', 'Sec11Err', '2 vCPU', '4 GB', '20 GB', '-', 49000, '[]', 1, 0, '{}', ?)`)
    .run(productId, now);
  const insertSession = (id: string, invite: string, deadline: number) => {
    db.query(`INSERT INTO rental_sessions
      (id, host_account_id, product_id, product_name, cpu, ram, disk, location, title,
       duration_hours, split_count, monthly_price, total_amount, status, invite_code,
       collect_deadline_at, created_at, updated_at)
      VALUES (?, ?, ?, 'Sec11Err', '2 vCPU', '4 GB', '20 GB', 'SG', 't', 3, 2, 49000, 8000,
       'collecting', ?, ?, ?, ?)`)
      .run(id, ownerId, productId, invite, deadline, now - 10_000, now - 10_000);
  };
  const poisonId = crypto.randomUUID();
  const goodId = crypto.randomUUID();
  insertSession(poisonId, `SEC11P${crypto.randomUUID().slice(0, 6)}`, now - 5_000);
  insertSession(goodId, `SEC11G${crypto.randomUUID().slice(0, 6)}`, now - 4_000);
  db.run(`CREATE TRIGGER sec11err_poison BEFORE UPDATE ON rental_sessions
    WHEN OLD.id = '${poisonId}'
    BEGIN SELECT RAISE(ABORT, 'sec11err poison'); END`);
  try {
    const swept = sessionRental.sweepRentalSessions(now);
    expect(swept.expired).toBe(1);
    const good = db.query<{ status: string }, [string]>(
      'SELECT status FROM rental_sessions WHERE id = ?').get(goodId);
    expect(good?.status).toBe('expired');
    const poison = db.query<{ status: string }, [string]>(
      'SELECT status FROM rental_sessions WHERE id = ?').get(poisonId);
    expect(poison?.status).toBe('collecting');
  } finally {
    db.run('DROP TRIGGER IF EXISTS sec11err_poison');
  }
});

test('corrupt completed idempotency result does not poison the key with a 500', () => {
  const db = database();
  idempotency.ensureIdempotencySchema(db);
  const key = `sec11err-${crypto.randomUUID().slice(0, 12)}`;
  const fingerprint = idempotency.idempotencyFingerprint(['x']);
  db.query(`INSERT INTO money_idempotency
    (account_id, action, idempotency_key, fingerprint, status, result_json, created_at, updated_at, claim_token)
    VALUES (?, 'sec11err', ?, ?, 'completed', '{corrupt', ?, ?, 'tok')`)
    .run(ownerId, key, fingerprint, Date.now(), Date.now());
  let ran = false;
  const value = idempotency.runIdempotentSync(
    { accountId: ownerId, action: 'sec11err', key, fingerprint },
    () => { ran = true; return { ok: true }; },
  );
  // The money action already completed once: never re-run it, and do
  // not throw a raw JSON parse error at every retry for 30 days.
  expect(ran).toBe(false);
  expect(value).toEqual({ ok: true, idempotentReplay: true } as typeof value);
});

test('restore-lock check fails closed when the lock table is unreadable', () => {
  const db = database();
  serviceLocks.ensureServiceLockSchema(db);
  db.run('ALTER TABLE service_restore_locks RENAME TO service_restore_locks_sec11err');
  try {
    expect(serviceLocks.isRestoreInProgress('some-service')).toBe(true);
    expect(serviceLocks.restoreLockHeld('some-service')).toBe(true);
  } finally {
    db.run('DROP TABLE IF EXISTS service_restore_locks');
    db.run('ALTER TABLE service_restore_locks_sec11err RENAME TO service_restore_locks');
  }
});

test('ip cleanup quarantine fails closed on DB error, not just missing table', () => {
  const db = database();
  // resource_cleanup_jobs may not exist yet in this DB: create a broken
  // stand-in whose shape makes the quarantine query throw.
  const exists = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'resource_cleanup_jobs'",
  ).get();
  if (exists) db.run('ALTER TABLE resource_cleanup_jobs RENAME TO resource_cleanup_jobs_sec11err');
  db.run('CREATE TABLE resource_cleanup_jobs (id TEXT)');
  try {
    expect(ipam.ipHasPendingCleanup(db, '203.0.113.9')).toBe(true);
  } finally {
    db.run('DROP TABLE resource_cleanup_jobs');
    if (exists) db.run('ALTER TABLE resource_cleanup_jobs_sec11err RENAME TO resource_cleanup_jobs');
  }
});

test('vnc recheck failures are budgeted, not fail-open forever', () => {
  let failures = 0;
  failures = vncBridge.nextVncRecheckFailures(failures, false);
  expect(vncBridge.vncRecheckExhausted(failures)).toBe(false);
  failures = vncBridge.nextVncRecheckFailures(failures, true);
  expect(failures).toBe(0);
  for (let i = 0; i < vncBridge.VNC_RECHECK_MAX_FAILURES; i++) {
    failures = vncBridge.nextVncRecheckFailures(failures, false);
  }
  expect(vncBridge.vncRecheckExhausted(failures)).toBe(true);
});


test('corrupt pricing_config does not resurrect promo/bonus defaults', () => {
  const db = database();
  db.query('INSERT OR REPLACE INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?)')
    .run(pricing.PRICING_CONFIG_KEY, '{"promo":', Date.now());
  const cfg = pricing.getPricingConfig();
  expect(cfg.promo.firstSessionEnabled).toBe(false);
  expect(cfg.promo.firstMonthDiscountPercent).toBe(0);
  expect(cfg.topupBonusBps).toBe(0);
  db.query('DELETE FROM shop_settings WHERE key = ?').run(pricing.PRICING_CONFIG_KEY);
  expect(pricing.getPricingConfig().promo.firstSessionEnabled).toBe(true);
});
