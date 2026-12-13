import type { AstroCookies } from 'astro';
import { vi } from './locales/vi';
import { en } from './locales/en';

export type Lang = 'vi' | 'en';
export type Messages = typeof vi | typeof en;

export const LANG_COOKIE = 'micahost_lang';

const dictionaries = { vi, en } as const;

export function resolveLang(cookies: AstroCookies, url: URL): Lang {
  const queryLang = url.searchParams.get('lang')?.toLowerCase();
  if (queryLang === 'en' || queryLang === 'vi') {
    cookies.set(LANG_COOKIE, queryLang, { path: '/', maxAge: 31_536_000, sameSite: 'lax' });
    return queryLang;
  }
  const cookieLang = cookies.get(LANG_COOKIE)?.value?.toLowerCase();
  if (cookieLang === 'en' || cookieLang === 'vi') return cookieLang;
  return 'vi';
}


export function localizeCatalogUseCase(value: string, lang: Lang): string {
  if (lang !== 'en') return value;

  const translations: Record<string, string> = {
    'Bot và ứng dụng nhỏ': 'Bots and small apps',
    'Máy chủ Minecraft & Game Server': 'Minecraft and game servers',
    'Môi trường thử nghiệm': 'Development and testing',
  };

  return translations[value] ?? value;
}


export function localizePaymentCopy(value: string, lang: Lang): string {
  if (lang !== 'en') return value;

  const translations: Record<string, string> = {
    'Ngân hàng TMCP Quân đội': 'MB Bank',
    'Chuyển khoản đúng nội dung để kích hoạt tự động': 'Use the exact transfer memo to credit your wallet automatically.',
  };

  return translations[value] ?? value;
}

export function getMessages(lang: Lang): Messages {
  return dictionaries[lang];
}
