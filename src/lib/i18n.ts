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
    // Hunt67: a lang cookie set without Secure on the https site can be
    // overwritten from a plain-http sibling/subdomain; mirror session.ts.
    // Round6: Secure if EITHER the configured origin or this request
    // is https — an http dev origin must not downgrade the cookie on
    // an https tunnel/proxy request (sibling-subdomain overwrite).
    const secure = (typeof process !== 'undefined' ? process.env.MICAHOST_ORIGIN : undefined)
      ?.startsWith('https://') || url.protocol === 'https:';
    cookies.set(LANG_COOKIE, queryLang, { path: '/', maxAge: 31_536_000, sameSite: 'lax', secure });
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

  return Object.hasOwn(translations, value) ? translations[value] : value;
}


export function localizePaymentCopy(value: string, lang: Lang): string {
  if (lang !== 'en') return value;

  const translations: Record<string, string> = {
    'Ngân hàng TMCP Quân đội': 'MB Bank',
    'Chuyển khoản đúng nội dung để kích hoạt tự động': 'Use the exact transfer memo to credit your wallet automatically.',
  };

  return Object.hasOwn(translations, value) ? translations[value] : value;
}

export function getMessages(lang: Lang): Messages {
  return dictionaries[lang];
}

/** Locale BCP-47 cho Intl theo ngôn ngữ giao diện (số/ngày). */
export function intlLocale(lang: Lang): string {
  return lang === 'en' ? 'en-GB' : 'vi-VN'; // hunt67: en-GB = dd/mm/yyyy + comma grouping; en-US printed MM/DD
}

/** Tiền VND: vi-VN dùng dấu chấm ngăn nghìn, en-GB dùng dấu phẩy. */
export function formatVndLang(amount: number, lang: Lang): string {
  if (!Number.isFinite(amount)) return '—';
  return `${new Intl.NumberFormat(intlLocale(lang), { maximumFractionDigits: 0 }).format(amount)} ₫`;
}

/** Thay {key} trong chuỗi locale bằng giá trị; thiếu key thì giữ nguyên. */
export function fmt(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) =>
    Object.hasOwn(vars, key) ? String(vars[key]) : match);
}

/** Số nhiều EN (1 hour / 2 hours); VI không biến đổi theo số. */
export function plural(lang: Lang, count: number, one: string, other: string): string {
  return lang === 'en' && count !== 1 ? other : one;
}
