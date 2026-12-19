import { expect, test } from 'bun:test';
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
  expect(writes).toEqual([{ name: LANG_COOKIE, value: 'en', options: { path: '/', maxAge: 31_536_000, sameSite: 'lax' } }]);
});

test('uses a supported cookie and falls back to Vietnamese', () => {
  expect(resolveLang(cookies('EN').store, new URL('https://shop.test/'))).toBe('en');
  expect(resolveLang(cookies('fr').store, new URL('https://shop.test/?lang=fr'))).toBe('vi');
  expect(resolveLang(cookies().store, new URL('https://shop.test/'))).toBe('vi');
});
