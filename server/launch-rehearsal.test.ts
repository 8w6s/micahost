import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Launch rehearsal (2026-12-26) regression: env-only SePay is the
 * documented production path (docs/production-deploy.md §5 — set the
 * four SEPAY_* vars, no Admin settings save). On a fresh DB the empty
 * bank-setting defaults shadowed the env account number/name, so the
 * launch gate blocked on "no payment rail" and checkout stayed closed
 * despite a complete env config.
 */

const dir = mkdtempSync(join(tmpdir(), 'micahost-launch-rehearsal-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const payments = await import('./payments');
const availability = await import('./payment-availability');
const readiness = await import('./payment-readiness');

const SEPAY_ENV = {
  SEPAY_BANK_CODE: 'ICB',
  SEPAY_ACCOUNT_NUMBER: '0123456789',
  SEPAY_ACCOUNT_NAME: 'REHEARSAL SHOP',
  SEPAY_WEBHOOK_TOKEN: 'rehearsal-webhook-token-0123456789',
  SEPAY_MEMO_PREFIX: 'MH',
} as const;
const savedEnv = Object.fromEntries(
  Object.keys(SEPAY_ENV).map((key) => [key, process.env[key]]));

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

test('env-only SePay on a fresh DB is ready, checkout-open, gate-green', () => {
  for (const key of Object.keys(SEPAY_ENV)) delete process.env[key];
  expect(payments.getSepaySettings().enabled).toBe(false);
  expect(availability.getPaymentAvailability().sepay).toBe(false);
  expect(shop.isCheckoutAvailable()).toBe(false);

  Object.assign(process.env, SEPAY_ENV);
  const settings = payments.getSepaySettings();
  expect(settings.enabled).toBe(true);
  expect(settings.bank_code).toBe('ICB');
  expect(settings.account_number).toBe('0123456789');
  expect(settings.account_name).toBe('REHEARSAL SHOP');
  expect(readiness.isSepayPaymentReady(settings)).toBe(true);
  expect(availability.getPaymentAvailability().sepay).toBe(true);
  expect(shop.isCheckoutAvailable()).toBe(true);
});

test('blank saved sepay_settings does not shadow env; explicit disable wins', () => {
  Object.assign(process.env, SEPAY_ENV);
  const db = accounts.database();
  db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES ('sepay_settings', ?, 0)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(JSON.stringify({
      enabled: true, bank_code: '', account_number: '', account_name: '',
      webhook_token: '', memo_prefix: '',
    }));
  const settings = payments.getSepaySettings();
  expect(settings.account_number).toBe('0123456789');
  expect(settings.bank_code).toBe('ICB');
  expect(shop.isCheckoutAvailable()).toBe(true);

  db.query(`UPDATE shop_settings SET value = ? WHERE key = 'sepay_settings'`)
    .run(JSON.stringify({
      enabled: false, bank_code: '', account_number: '', account_name: '',
      webhook_token: '', memo_prefix: '',
    }));
  expect(payments.getSepaySettings().enabled).toBe(false);
  expect(availability.getPaymentAvailability().sepay).toBe(false);
  expect(shop.isCheckoutAvailable()).toBe(false);
  db.query(`DELETE FROM shop_settings WHERE key = 'sepay_settings'`).run();
});
