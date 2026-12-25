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
