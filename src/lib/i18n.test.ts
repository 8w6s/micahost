import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { LANG_COOKIE, resolveLang } from './i18n';
import type { AstroCookies } from 'astro';

function cookies(value?: string) {
  const writes: Array<{ name: string; value: string; options: Record<string, unknown> }> = [];
  const store = {
    get: (name: string) => name === LANG_COOKIE && value ? { value } : undefined,
    set: (name: string, next: string, options: Record<string, unknown>) => writes.push({ name, value: next, options }),
  } as unknown as AstroCookies;

  return { store, writes };
}

test('query language takes precedence and is saved in a long-lived cookie', () => {
  const { store, writes } = cookies('vi');

  expect(resolveLang(store, new URL('https://shop.test/?lang=EN'))).toBe('en');
  expect(writes).toEqual([{ name: LANG_COOKIE, value: 'en', options: { path: '/', maxAge: 31_536_000, sameSite: 'lax', secure: true } }]);
});

test('uses a supported cookie and falls back to Vietnamese', () => {
  expect(resolveLang(cookies('EN').store, new URL('https://shop.test/'))).toBe('en');
  expect(resolveLang(cookies('fr').store, new URL('https://shop.test/?lang=fr'))).toBe('vi');
  expect(resolveLang(cookies().store, new URL('https://shop.test/'))).toBe('vi');
});

import { vi } from './locales/vi';
import { en } from './locales/en';
import { fmt, formatVndLang, plural } from './i18n';

function flatten(value: unknown, prefix = '', out = new Map<string, string>()): Map<string, string> {
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      flatten(child, prefix ? `${prefix}.${key}` : key, out);
    }
  } else {
    out.set(prefix, String(value));
  }
  return out;
}

test('vi/en locale key parity (including new surfaces)', () => {
  const viKeys = [...flatten(vi).keys()].sort();
  const enKeys = [...flatten(en).keys()].sort();
  expect(enKeys).toEqual(viKeys);
});

test('vi/en placeholders match per key', () => {
  const viMap = flatten(vi);
  const enMap = flatten(en);
  const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const [key, viText] of viMap) {
    expect(placeholders(enMap.get(key) ?? ''), key).toEqual(placeholders(viText));
  }
});

test('english copy has no Vietnamese diacritics', () => {
  // portDefaultPrefix intentionally matches the Vietnamese prefix stored
  // in egg port descriptions so it can be stripped in both languages.
  const allowlist = new Set(['surfaces.gameDetail.portDefaultPrefix']);
  const vietnamese = /[àáảãạăắằẳẵặâấầẩẫậèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵđ]/i;
  for (const [key, text] of flatten(en)) {
    if (allowlist.has(key)) continue;
    expect(vietnamese.test(text), `${key}: ${text}`).toBe(false);
  }
});

test('fmt, vnd formatting and pluralization follow the language', () => {
  expect(fmt('Buổi {hours} giờ', { hours: 3 })).toBe('Buổi 3 giờ');
  expect(fmt('{missing}', {})).toBe('{missing}');
  expect(formatVndLang(20000, 'vi')).toBe('20.000 ₫');
  expect(formatVndLang(20000, 'en')).toBe('20,000 ₫');
  expect(plural('en', 1, 'hour', 'hours')).toBe('hour');
  expect(plural('en', 2, 'hour', 'hours')).toBe('hours');
  expect(plural('vi', 2, 'giờ', 'giờ')).toBe('giờ');
});
