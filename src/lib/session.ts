import type { APIContext } from 'astro';
import { endSession, sessionAccount, startSession } from '../../server/accounts';

function secure(context: APIContext) {
  return (process.env.MICAHOST_ORIGIN ?? context.url.origin).startsWith('https://');
}

function cookieName(context: APIContext) {
  return secure(context) ? '__Host-micahost_session' : 'micahost_session';
}

export function currentAccount(context: APIContext) {
  return sessionAccount(context.cookies.get(cookieName(context))?.value);
}

export function clearSession(context: APIContext) {
  const name = cookieName(context);
  endSession(context.cookies.get(name)?.value);
  context.cookies.delete(name, { path: '/', secure: secure(context), httpOnly: true, sameSite: 'lax' });
}

export function setSession(context: APIContext, accountId: number) {
  endSession(context.cookies.get(cookieName(context))?.value);
  const { token, maxAge } = startSession(accountId);
  context.cookies.set(cookieName(context), token, {
    path: '/', httpOnly: true, sameSite: 'lax', secure: secure(context), maxAge,
  });
}
