import { afterEach, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { isInfraEnabled, isVpsEnabled } from './features';

const prevVps = process.env.MICAHOST_ENABLE_VPS;
const prevInfra = process.env.MICAHOST_ENABLE_INFRA;

afterEach(() => {
  if (prevVps === undefined) delete process.env.MICAHOST_ENABLE_VPS;
  else process.env.MICAHOST_ENABLE_VPS = prevVps;
  if (prevInfra === undefined) delete process.env.MICAHOST_ENABLE_INFRA;
  else process.env.MICAHOST_ENABLE_INFRA = prevInfra;
});

test('isVpsEnabled defaults to false when unset or disabled', () => {
  delete process.env.MICAHOST_ENABLE_VPS;
  expect(isVpsEnabled()).toBe(false);
  process.env.MICAHOST_ENABLE_VPS = '0';
  expect(isVpsEnabled()).toBe(false);
  process.env.MICAHOST_ENABLE_VPS = 'false';
  expect(isVpsEnabled()).toBe(false);
});

test('isVpsEnabled returns true only for explicit opt-in values', () => {
  for (const val of ['1', 'true', 'YES']) {
    process.env.MICAHOST_ENABLE_VPS = val;
    expect(isVpsEnabled()).toBe(true);
  }
});

test('isInfraEnabled defaults to false when unset or disabled', () => {
  delete process.env.MICAHOST_ENABLE_INFRA;
  expect(isInfraEnabled()).toBe(false);
  process.env.MICAHOST_ENABLE_INFRA = '0';
  expect(isInfraEnabled()).toBe(false);
  process.env.MICAHOST_ENABLE_INFRA = 'false';
  expect(isInfraEnabled()).toBe(false);
});

test('isInfraEnabled returns true only for explicit opt-in values', () => {
  for (const val of ['1', 'true', 'YES']) {
    process.env.MICAHOST_ENABLE_INFRA = val;
    expect(isInfraEnabled()).toBe(true);
  }
});
