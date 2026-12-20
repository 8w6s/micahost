import { afterEach, expect, test } from 'bun:test';
import { isVpsEnabled } from './features';

const prev = process.env.MICAHOST_ENABLE_VPS;

afterEach(() => {
  if (prev === undefined) delete process.env.MICAHOST_ENABLE_VPS;
  else process.env.MICAHOST_ENABLE_VPS = prev;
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
