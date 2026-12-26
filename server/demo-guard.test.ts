import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { demoPreviewBlocked, ovhMockAllowed } from './demo-guard';
import { validateProductionEnv } from './env-validation';

test('demo previews: open in dev, full-admin only in production', () => {
  expect(demoPreviewBlocked('/panel/demo', { env: {} })).toBe(false);
  const prod = { NODE_ENV: 'production' };
  expect(demoPreviewBlocked('/panel/demo', { env: prod })).toBe(true);
  expect(demoPreviewBlocked('/panel/demo', { env: prod, role: 'customer', fullAdmin: false })).toBe(true);
  expect(demoPreviewBlocked('/panel/demo', { env: prod, role: 'admin', fullAdmin: false })).toBe(true);
  expect(demoPreviewBlocked('/panel/demo', { env: prod, role: 'admin', fullAdmin: true })).toBe(false);
  expect(demoPreviewBlocked('/panel/real-id', { env: prod })).toBe(false);
});

test('OVH mock: open outside production, explicit operator flag in production (R1)', () => {
  expect(ovhMockAllowed({})).toBe(true);
  expect(ovhMockAllowed({ NODE_ENV: 'development' })).toBe(true);
  expect(ovhMockAllowed({ NODE_ENV: 'production' })).toBe(false);
  expect(ovhMockAllowed({ MICAHOST_ENV: 'production' })).toBe(false);
  expect(ovhMockAllowed({ NODE_ENV: 'production', MICAHOST_OVH_MOCK: '0' })).toBe(false);
  expect(ovhMockAllowed({ NODE_ENV: 'production', MICAHOST_OVH_MOCK: '1' })).toBe(true);
  expect(ovhMockAllowed({ NODE_ENV: 'production', MICAHOST_OVH_MOCK: ' true ' })).toBe(true);
});

test('env-validation warns (not blocks) when OVH mock is enabled in production', () => {
  const base = { NODE_ENV: 'production', MICAHOST_ORIGIN: 'https://micahost.space' };
  const off = validateProductionEnv(base);
  expect(off.warnings.some((w) => w.includes('MICAHOST_OVH_MOCK'))).toBe(false);
  const on = validateProductionEnv({ ...base, MICAHOST_OVH_MOCK: '1' });
  expect(on.warnings.some((w) => w.includes('MICAHOST_OVH_MOCK'))).toBe(true);
  expect(on.errors.some((e) => e.includes('MICAHOST_OVH_MOCK'))).toBe(false);
});
