import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatVndLang, intlLocale, resolveLang } from '../src/lib/i18n';
import { formatVnd } from '../src/lib/ui';
import { isConfiguredCoinUsdRate, isConfiguredFxRate } from './payment-rates';
import type { AstroCookies } from 'astro';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

const dbPath = join(tmpdir(), `micahost-bughunt67-${crypto.randomUUID()}.sqlite`);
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

// Hunt67 (2026-12-28): adversarial i18n/currency/timezone after comp34.
// FAQ q25 promises dd/mm/yyyy in both languages and EN comma grouping;
// the code printed MM/DD/YYYY (en-US) and VI dot grouping on several
// EN surfaces, converted exact-cent amounts one cent high, and accepted
// separator-typo FX rates 1000x off.
describe('bughunt67 i18n/currency/timezone', () => {
  test('EN dates are day-first dd/mm/yyyy in GMT+7, numbers comma-grouped', () => {
    expect(intlLocale('en')).toBe('en-GB');
    const stamp = Date.UTC(2026, 11, 5, 3, 4); // 10:04 GMT+7, 5 Dec
    const en = new Intl.DateTimeFormat(intlLocale('en'), {
      day: '2-digit', month: '2-digit', year: 'numeric',
      hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Ho_Chi_Minh',
    }).format(stamp);
    expect(en).toContain('05/12/2026');
    expect(en).not.toContain('12/05/2026');
    expect(formatVndLang(89_000, 'en')).toBe('89,000 ₫');
    expect(formatVnd(89_000, 'en')).toBe('89,000 ₫');
    expect(formatVnd(89_000, 'vi')).toBe('89.000 ₫');
  });

  test('no en-US locale or hardcoded vi-VN money format left in src', () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(ts|astro)$/.test(name) && !name.endsWith('.test.ts')) {
          const text = readFileSync(path, 'utf8');
          if (text.includes("'en-US'")) hits.push(`${path}: en-US`);
          // Bilingual-email VI halves legitimately format vi-VN.
          if (/NumberFormat\('vi-VN'\)/.test(text)
            && !path.endsWith('pages/customer/[...section].astro')
            && !path.endsWith('pages/admin/[...section].astro')) hits.push(`${path}: NumberFormat('vi-VN')`);
          if (text.includes("dateStyle: 'medium'")) hits.push(`${path}: dateStyle medium`);
        }
      }
    };
    walk(join(root, 'src'));
    expect(hits).toEqual([]);
  });

  test('date formatters that lacked a timezone now pin Asia/Ho_Chi_Minh', () => {
    for (const rel of [
      'src/components/CardTopupPanel.astro',
      'src/components/AdminCardTopups.astro',
      'src/components/AdminMailSettings.astro',
      'src/components/AddonInstaller.astro',
      'src/components/GameSubdomainCard.astro',
    ]) {
      expect(read(rel), rel).toContain("timeZone: 'Asia/Ho_Chi_Minh'");
    }
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).not.toContain("toLocaleDateString('en-GB')");
    expect(panel).not.toContain("toLocaleDateString('vi-VN')");
    expect(panel).toContain('bkVnYear');
  });

  test('exact-cent conversion does not ceil one cent high', () => {
    payments.saveFxRates({ USD: 25_000, JPY: 170 });
    // 27,500 / 25,000 = 1.10 exactly; float noise made it 1.11.
    expect(payments.convertVndToFiat(27_500, 'USD')).toBe(1.1);
    expect(payments.convertVndToFiat(55_000, 'USD')).toBe(2.2);
    expect(payments.convertVndToFiat(25_001, 'USD')).toBe(1.01);
    expect(payments.convertVndToFiat(170_000, 'JPY')).toBe(1000);
    expect(payments.ceilMinor(110.00000000000001)).toBe(110);
    expect(payments.ceilMinor(110.2)).toBe(111);
  });

  test('separator-typo FX and stablecoin rates are rejected', () => {
    expect(isConfiguredFxRate('USD', 25_500)).toBe(true);
    expect(isConfiguredFxRate('USD', 25.5)).toBe(false);
    expect(isConfiguredFxRate('USD', 25_500_000)).toBe(false);
    expect(isConfiguredFxRate('JPY', 168)).toBe(true);
    expect(isConfiguredFxRate('JPY', 168_000)).toBe(false);
    expect(isConfiguredFxRate('EUR', 27_500)).toBe(true);
    expect(() => payments.saveFxRates({ USD: 25.5 })).toThrow();
    expect(isConfiguredCoinUsdRate('USDT', 1)).toBe(true);
    expect(isConfiguredCoinUsdRate('USDT', 1000)).toBe(false);
    expect(isConfiguredCoinUsdRate('BTC', 100_000)).toBe(true);
  });

  test('VND fiat quote follows interface language grouping', () => {
    expect(payments.formatFiat(89_000, 'VND', 'en')).toBe('89,000 ₫');
    expect(payments.formatFiat(89_000, 'VND', 'vi')).toBe('89.000 ₫');
    expect(payments.formatFiat(1.1, 'USD', 'en')).toBe('1.10 USD');
  });

  test('lang cookie is Secure on https, plain on http dev', () => {
    const writes: Array<Record<string, unknown>> = [];
    const store = {
      get: () => undefined,
      set: (_name: string, _value: string, options: Record<string, unknown>) => writes.push(options),
    } as unknown as AstroCookies;
    const prevOrigin = process.env.MICAHOST_ORIGIN;
    delete process.env.MICAHOST_ORIGIN;
    try {
      expect(resolveLang(store, new URL('https://shop.test/?lang=en'))).toBe('en');
      expect(writes[0].secure).toBe(true);
      expect(resolveLang(store, new URL('http://127.0.0.1:4328/?lang=vi'))).toBe('vi');
      expect(writes[1].secure).toBe(false);
    } finally {
      if (prevOrigin === undefined) delete process.env.MICAHOST_ORIGIN;
      else process.env.MICAHOST_ORIGIN = prevOrigin;
    }
    expect(read('src/components/LangToggle.astro')).toContain('; Secure');
  });

  test('invoice quote banners disclose the configured rate', () => {
    const ws = read('src/components/CustomerWorkspace.astro');
    expect(ws).toContain('1 {cryptoQuote.fiat} = {currency(fxRates[cryptoQuote.fiat])}');
    expect(ws).toContain('1 {paypalSettings.currency} = {currency(fxRates[paypalSettings.currency])}');
  });
});
