import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { apiError, apiErrorBody, localizeApiError } from './api-error';
import { errorsVi } from './locales/errors-vi';
import { errorsEn } from './locales/errors-en';

test('error code key parity vi/en, EN has no Vietnamese diacritics', () => {
  expect(Object.keys(errorsEn).sort()).toEqual(Object.keys(errorsVi).sort());
  const vietnamese = /[àáảãạăắằẳẵặâấầẩẫậèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵđ]/i;
  for (const [code, text] of Object.entries(errorsEn)) {
    expect(vietnamese.test(text), code).toBe(false);
  }
});

test('apiError keeps VI message in error/message and adds stable code', async () => {
  const res = apiError('session full', 409);
  expect(res.status).toBe(409);
  const body = await res.json() as Record<string, string>;
  expect(body.code).toBe('session full');
  expect(body.error).toBe(errorsVi['session full']);
  expect(body.message).toBe(errorsVi['session full']);
  // Legacy idempotency code is unchanged (clients retry on it).
  expect(apiErrorBody('idempotency in progress').code).toBe('idempotency in progress');
  // unauthorized/not_found keep their legacy error value.
  expect(apiErrorBody('unauthorized', {}, 'unauthorized').error).toBe('unauthorized');
});

test('localizeApiError maps code, EN never leaks raw Vietnamese', () => {
  expect(localizeApiError({ code: 'session full', error: errorsVi['session full'] }, 'en'))
    .toBe(errorsEn['session full']);
  expect(localizeApiError({ code: 'session full', error: errorsVi['session full'] }, 'vi'))
    .toBe(errorsVi['session full']);
  expect(localizeApiError({ code: 'nope', error: 'Lỗi tiếng Việt' }, 'en'))
    .toBe(errorsEn.generic);
  expect(localizeApiError({ error: 'Lỗi tiếng Việt' }, 'en')).toBe(errorsEn.generic);
  expect(localizeApiError({ error: 'Lỗi tiếng Việt' }, 'vi')).toBe('Lỗi tiếng Việt');
  expect(localizeApiError(null, 'en')).toBe(errorsEn.generic);
});
