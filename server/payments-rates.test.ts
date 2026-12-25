import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-payment-rates-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;

let payments: typeof import('./payments');
let closeDatabase: typeof import('./accounts').closeDatabase;

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ closeDatabase } = await import('./accounts'));
  payments = await import('./payments');
  payments.getFxRates();
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('converts VND to fiat using configured rates', () => {
  payments.saveFxRates({ USD: 25_000, JPY: 170 });

  expect(payments.convertVndToFiat(250_000, 'USD')).toBe(10);
  expect(payments.convertVndToFiat(25_001, 'JPY')).toBe(148);
});

test('rounds converted amounts up to the currency precision', () => {
  payments.saveFxRates({ USD: 25_000, JPY: 170 });

  expect(payments.convertVndToFiat(25_001, 'USD')).toBe(1.01);
  expect(payments.convertVndToFiat(170_001, 'JPY')).toBe(1001);
  expect(payments.convertVndToFiat(1.2, 'VND')).toBe(2);
});

test('rejects negative and non-finite amounts', () => {
  payments.saveFxRates({ USD: 25_000 });

  expect(payments.convertVndToFiat(-1, 'VND')).toBeNull();
  expect(payments.convertVndToFiat(-1, 'USD')).toBeNull();
  expect(payments.convertVndToFiat(Number.NaN, 'USD')).toBeNull();
  expect(payments.convertVndToFiat(Number.POSITIVE_INFINITY, 'USD')).toBeNull();
});

test('returns null when the fiat rate is missing', () => {
  expect(payments.convertVndToFiat(100_000, 'EUR')).toBeNull();
});

test('rejects non-numeric configured rates', () => {
  expect(() => payments.saveFxRates({ USD: true as unknown as number })).toThrow();
  expect(() => payments.saveFxRates({ JPY: '' as unknown as number })).toThrow();

  payments.saveFxRates({ USD: 0, JPY: 0 });
  expect(payments.convertVndToFiat(100_000, 'USD')).toBeNull();
  expect(payments.convertVndToFiat(100_000, 'JPY')).toBeNull();
});
