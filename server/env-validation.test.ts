import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { assertProductionEnv, validateProductionEnv } from './env-validation';

const validProd = {
  NODE_ENV: 'production',
  MICAHOST_ORIGIN: 'https://micahost.space',
  MICAHOST_CONFIG_ENCRYPTION_KEY: '9f2c41a8b7e03d5f1a6c8e2b4d7093f5a1c6e8b2d4f7093a5c1e6b8d2f4a7093',
  MICAHOST_DB: '/opt/micahost/data/micahost.sqlite',
  MICAHOST_SESSION_SECRET: 'xK9mQ2vLp7Rt4Zw8Nb3Hs6Yd1Fj5Gc0AeuV',
  SEPAY_BANK_CODE: 'ICB',
  SEPAY_ACCOUNT_NUMBER: '123456789',
  SEPAY_WEBHOOK_TOKEN: 'k7f2m9x4q8w1e6r3t5y0u2i9o4p7a1s6'.repeat(32),
  TURNSTILE_SITE_KEY: 'site',
  TURNSTILE_SECRET_KEY: 'secret',
  MICAHOST_SMTP_URL: 'smtps://user:pass@smtp.example.com:465',
  MICAHOST_EMAIL_FROM: 'Micahost <no-reply@micahost.space>',
};

test('non-production enforces nothing', () => {
  const result = validateProductionEnv({ NODE_ENV: 'development' });
  expect(result.production).toBe(false);
  expect(result.errors).toEqual([]);
  expect(assertProductionEnv({})).toEqual([]);
});

test('valid production env passes with no errors', () => {
  const result = validateProductionEnv(validProd);
  expect(result.errors).toEqual([]);
});

test('missing origin and encryption key are boot-blocking errors', () => {
  const result = validateProductionEnv({ NODE_ENV: 'production' });
  expect(result.errors.some((e) => e.includes('MICAHOST_ORIGIN'))).toBe(true);
  expect(result.errors.some((e) => e.includes('MICAHOST_CONFIG_ENCRYPTION_KEY'))).toBe(true);
  expect(() => assertProductionEnv({ NODE_ENV: 'production' })).toThrow(/Invalid production environment/);
});

test('origin must be https without trailing slash or path', () => {
  for (const origin of ['http://micahost.space', 'https://micahost.space/', 'https://micahost.space/app', 'not a url']) {
    const result = validateProductionEnv({ ...validProd, MICAHOST_ORIGIN: origin });
    expect(result.errors.some((e) => e.includes('MICAHOST_ORIGIN'))).toBe(true);
  }
});

test('demo/test flags and in-memory DB are errors in production', () => {
  const result = validateProductionEnv({
    ...validProd,
    MICAHOST_DEMO_MODE: '1',
    TEST_MODE: '1',
    MICAHOST_DB: ':memory:',
    MICAHOST_ALLOW_SEPAY_TEST: '1',
  });
  expect(result.errors.length).toBeGreaterThanOrEqual(4);
});

test('half-configured feature groups are errors, absent groups are warnings', () => {
  const partial = validateProductionEnv({
    ...validProd,
    GOOGLE_CLIENT_ID: 'only-id',
    TURNSTILE_SECRET_KEY: '',
    SEPAY_ACCOUNT_NUMBER: '',
  });
  expect(partial.errors.some((e) => e.includes('Google OAuth'))).toBe(true);
  expect(partial.errors.some((e) => e.includes('Turnstile'))).toBe(true);
  expect(partial.errors.some((e) => e.includes('SePay'))).toBe(true);

  const absent = validateProductionEnv({
    NODE_ENV: 'production',
    MICAHOST_ORIGIN: validProd.MICAHOST_ORIGIN,
    MICAHOST_CONFIG_ENCRYPTION_KEY: validProd.MICAHOST_CONFIG_ENCRYPTION_KEY,
  });
  expect(absent.errors).toEqual([]);
  expect(absent.warnings.some((w) => w.includes('SePay'))).toBe(true);
  expect(absent.warnings.some((w) => w.includes('SMTP'))).toBe(true);
});

test('short secrets that would silently disable features are errors', () => {
  const result = validateProductionEnv({
    ...validProd,
    MICAHOST_SESSION_SECRET: 'short',
    MICAHOST_WAKE_LINK_SECRET: 'short',
    SEPAY_WEBHOOK_TOKEN: 'short',
  });
  expect(result.errors.some((e) => e.includes('MICAHOST_SESSION_SECRET'))).toBe(true);
  expect(result.errors.some((e) => e.includes('MICAHOST_WAKE_LINK_SECRET'))).toBe(true);
  expect(result.errors.some((e) => e.includes('SEPAY_WEBHOOK_TOKEN'))).toBe(true);
});

test('OVH order unlock warns loudly; bad plan-codes JSON errors', () => {
  const unlocked = validateProductionEnv({
    ...validProd,
    MICAHOST_OVH_APP_KEY: 'k',
    MICAHOST_OVH_APP_SECRET: 's',
    MICAHOST_OVH_CONSUMER_KEY: 'c',
    MICAHOST_OVH_ALLOW_ORDER: '1',
  });
  expect(unlocked.errors).toEqual([]);
  expect(unlocked.warnings.some((w) => w.includes('UNLOCKED'))).toBe(true);

  const badJson = validateProductionEnv({ ...validProd, MICAHOST_OVH_PLAN_CODES: '{oops' });
  expect(badJson.errors.some((e) => e.includes('MICAHOST_OVH_PLAN_CODES'))).toBe(true);
});

test('error messages never contain secret values', () => {
  const result = validateProductionEnv({
    ...validProd,
    MICAHOST_SESSION_SECRET: 'xK9mQ2vLp7Rt4Zw8Nb3Hs6Yd1Fj5Gc0AeuV',
    SEPAY_WEBHOOK_TOKEN: 'another-secret',
  });
  const text = [...result.errors, ...result.warnings].join('\n');
  expect(text).not.toContain('super-secret-value');
  expect(text).not.toContain('another-secret');
});

test('wake mode validation: node needs https origin, panel needs port, typo is error', () => {
  expect(validateProductionEnv({ ...validProd, MICAHOST_WAKE_MODE: 'node' }).errors).toEqual([]);
  expect(validateProductionEnv({ ...validProd, MICAHOST_WAKE_MODE: 'panel', MICAHOST_WAKE_PROXY_PORT: '25565' }).errors).toEqual([]);
  expect(validateProductionEnv({ ...validProd, MICAHOST_WAKE_MODE: 'off' }).errors).toEqual([]);
  const panelNoPort = validateProductionEnv({ ...validProd, MICAHOST_WAKE_MODE: 'panel' });
  expect(panelNoPort.errors.some((e) => e.includes('MICAHOST_WAKE_PROXY_PORT'))).toBe(true);
  const typo = validateProductionEnv({ ...validProd, MICAHOST_WAKE_MODE: 'nodes' });
  expect(typo.errors.some((e) => e.includes('MICAHOST_WAKE_MODE'))).toBe(true);
  const badNodePort = validateProductionEnv({ ...validProd, MICAHOST_WAKE_MODE: 'node', MICAHOST_WAKE_NODE_PORT: '99999' });
  expect(badNodePort.errors.some((e) => e.includes('MICAHOST_WAKE_NODE_PORT'))).toBe(true);
});

test('free game subdomain DNS config is all-or-nothing in production', () => {
  const ok = validateProductionEnv({
    ...validProd,
    MICAHOST_GAME_DOMAIN: 'play.micahost.space',
    MICAHOST_CLOUDFLARE_API_TOKEN: 'x'.repeat(40),
    MICAHOST_CLOUDFLARE_ZONE_ID: 'a'.repeat(32),
  });
  expect(ok.errors).toEqual([]);
  const partial = validateProductionEnv({
    ...validProd,
    MICAHOST_GAME_DOMAIN: 'play.micahost.space',
    MICAHOST_CLOUDFLARE_API_TOKEN: 'x'.repeat(40),
  });
  expect(partial.errors.some((e) => e.includes('MICAHOST_CLOUDFLARE_ZONE_ID'))).toBe(true);
  const badDomain = validateProductionEnv({ ...validProd, MICAHOST_GAME_DOMAIN: 'play.micahost.local' });
  expect(badDomain.errors.some((e) => e.includes('MICAHOST_GAME_DOMAIN'))).toBe(true);
  const mock = validateProductionEnv({ ...validProd, MICAHOST_DNS_PROVIDER: 'mock' });
  expect(mock.errors.some((e) => e.includes('MICAHOST_DNS_PROVIDER=mock'))).toBe(true);
  const noProvider = validateProductionEnv({ ...validProd, MICAHOST_GAME_DOMAIN: 'play.micahost.space' });
  expect(noProvider.errors).toEqual([]);
  expect(noProvider.warnings.some((w) => w.includes('MICAHOST_GAME_DOMAIN'))).toBe(true);
});

test('encryption-key rotation PREVIOUS is validated and warned (launch2)', () => {
  const bad = validateProductionEnv({ ...validProd, MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS: 'not-hex' });
  expect(bad.errors.some((e) => e.includes('MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS'))).toBe(true);
  const rotating = validateProductionEnv({
    ...validProd,
    MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS: 'a'.repeat(63) + 'b',
  });
  expect(rotating.errors).toEqual([]);
  expect(rotating.warnings.some((w) => w.includes('rotation is in progress'))).toBe(true);
  const same = validateProductionEnv({
    ...validProd,
    MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS: validProd.MICAHOST_CONFIG_ENCRYPTION_KEY,
  });
  expect(same.warnings.some((w) => w.includes('rotation is a no-op'))).toBe(true);
  const badBackup = validateProductionEnv({ ...validProd, MICAHOST_BACKUP_GLOBAL_MAX_GIB: '-1' });
  expect(badBackup.errors.some((e) => e.includes('MICAHOST_BACKUP_GLOBAL_MAX_GIB'))).toBe(true);
});
