import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-coupons-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;

let database: typeof import('../accounts').database;
let closeDatabase: typeof import('../accounts').closeDatabase;
let saveAdminCoupon: typeof import('./coupons-audit').saveAdminCoupon;
let evaluateCoupon: typeof import('./coupons-audit').evaluateCoupon;

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('../accounts'));
  ({ saveAdminCoupon, evaluateCoupon } = await import('./coupons-audit'));
  database();
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('rejects an expired coupon', () => {
  saveAdminCoupon({ code: 'EXPIRED', discountType: 'percent', discountValue: 10, expiresAt: Date.now() - 1 });

  expect(evaluateCoupon('EXPIRED', 10_000, 'web')).toEqual({
    valid: false,
    error: 'Mã giảm giá đã hết hạn.',
  });
});

test('rejects a coupon after its use limit is reached', () => {
  saveAdminCoupon({ code: 'LIMITED', discountType: 'percent', discountValue: 10, maxUses: 1 });
  database().query('UPDATE coupons SET used_count = 1 WHERE code = ?').run('LIMITED');

  expect(evaluateCoupon('LIMITED', 10_000, 'web')).toEqual({
    valid: false,
    error: 'Mã giảm giá đã hết lượt sử dụng.',
  });
});

test('external review: NaN subtotal, bad discount_value, expires unit, appliesTo', () => {
  saveAdminCoupon({ code: 'OK10', discountType: 'percent', discountValue: 10 });
  expect(evaluateCoupon('OK10', Number.NaN, 'game').valid).toBe(false);
  expect(evaluateCoupon('OK10', -1, 'game').valid).toBe(false);
  // B5 money guard: the DB itself now refuses a >100% percent coupon.
  expect(() => database().query("UPDATE coupons SET discount_value = 150 WHERE code = 'OK10'").run())
    .toThrow(/money guard/);
  expect(evaluateCoupon('OK10', 100_000, 'game').valid).toBe(true);
  expect(() => saveAdminCoupon({ code: 'SEC', discountType: 'percent', discountValue: 10, expiresAt: Math.floor(Date.now()/1000) })).toThrow();
  expect(() => saveAdminCoupon({ code: 'BAD', discountType: 'percent', discountValue: 10, appliesTo: 'code ' as never })).toThrow();
  saveAdminCoupon({ code: 'CODEONLY', discountType: 'percent', discountValue: 10, appliesTo: 'code' });
  expect(evaluateCoupon('CODEONLY', 100_000, 'code').valid).toBe(true);
  expect(evaluateCoupon('CODEONLY', 100_000, 'game').valid).toBe(false);
});
