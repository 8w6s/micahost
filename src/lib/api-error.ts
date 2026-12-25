import { errorsVi } from './locales/errors-vi';
import { errorsEn } from './locales/errors-en';
import type { Lang } from './i18n';

/**
 * Stable API error codes (see locales/errors-*.ts). Responses keep the
 * Vietnamese message in `error` (and its alias `message`) for backward
 * compatibility and add `code`; clients map code -> their locale and
 * must never fall back to the raw Vietnamese string in EN.
 */
export type ApiErrorCode = keyof typeof errorsVi;

export function apiErrorMessage(code: ApiErrorCode, lang: Lang): string {
  return (lang === 'en' ? errorsEn : errorsVi)[code];
}

export function apiErrorBody(
  code: ApiErrorCode,
  extra: Record<string, unknown> = {},
  errorOverride?: string,
): Record<string, unknown> {
  const message = errorsVi[code];
  // L10: extra spreads FIRST so a caller can never override code/error.
  return { ...extra, error: errorOverride ?? message, message, code };
}

export function apiError(
  code: ApiErrorCode,
  status: number,
  extra: Record<string, unknown> = {},
  errorOverride?: string,
  headers?: Record<string, string>,
): Response {
  return Response.json(apiErrorBody(code, extra, errorOverride), { status, headers });
}

/**
 * Client-side: resolve a display message from an API error payload.
 * Known code -> locale string; unknown code in EN -> generic (never the
 * raw server string, which may be Vietnamese); VI may use the server
 * message when the code is unknown.
 */
export function localizeApiError(
  data: { code?: unknown; error?: unknown; message?: unknown } | null | undefined,
  lang: Lang,
): string {
  const dict = lang === 'en' ? errorsEn : errorsVi;
  const code = typeof data?.code === 'string' ? data.code : '';
  if (code && Object.hasOwn(dict, code)) return dict[code as ApiErrorCode];
  if (lang === 'en') return errorsEn.generic;
  const raw = typeof data?.error === 'string' && data.error ? data.error
    : typeof data?.message === 'string' ? data.message : '';
  return raw || errorsVi.generic;
}
