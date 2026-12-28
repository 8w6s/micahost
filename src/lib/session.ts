import type { APIContext } from 'astro';
import { endSession, sessionAccount, startSession } from '../../server/accounts';
import { envFlagOn } from '../../server/env-validation';

function secure(context: APIContext) {
  return (process.env.MICAHOST_ORIGIN ?? context.url.origin).startsWith('https://');
}

function cookieName(context: APIContext) {
  return secure(context) ? '__Host-micahost_session' : 'micahost_session';
}

export function currentAccount(context: APIContext) {
  return sessionAccount(context.cookies.get(cookieName(context))?.value);
}

export function currentSessionToken(context: APIContext) {
  return context.cookies.get(cookieName(context))?.value;
}

export function clearSession(context: APIContext) {
  const name = cookieName(context);
  endSession(context.cookies.get(name)?.value);
  context.cookies.delete(name, { path: '/', secure: secure(context), httpOnly: true, sameSite: 'lax' });
}

export function setSession(context: APIContext, accountId: number, opts?: { otpVerified?: boolean }) {
  endSession(context.cookies.get(cookieName(context))?.value);
  const cfIp = envFlagOn(process.env, 'MICAHOST_TRUST_CLOUDFLARE') ? context.request.headers.get('cf-connecting-ip') : null;
  let clientIp = cfIp ?? '';
  if (!clientIp) {
    try {
      clientIp = context.clientAddress ?? '';
    } catch {
      clientIp = '';
    }
  }
  const userAgent = context.request.headers.get('user-agent') ?? '';
  const { token, maxAge } = startSession(accountId, { userAgent, ipAddress: clientIp, otpVerified: opts?.otpVerified });
  context.cookies.set(cookieName(context), token, {
    path: '/', httpOnly: true, sameSite: 'lax', secure: secure(context), maxAge,
  });
}
