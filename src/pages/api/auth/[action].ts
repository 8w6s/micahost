import type { APIRoute } from 'astro';
import { isIP } from 'node:net';
import { authenticate, createAccount, dashboard, normalizeEmail, validEmail, validNewPassword } from '../../../../server/accounts';
import { clearSession, setSession } from '../../../lib/session';

export const prerender = false;

const attempts = new Map<string, number>();
const windowMs = 15 * 60 * 1000;
let windowStart = Date.now();
let inFlight = 0;

function allowAttempt(key: string, limit: number) {
  const count = attempts.get(key) ?? 0;
  if (count >= limit) return false;
  attempts.set(key, count + 1);
  return true;
}

async function credentials(request: Request) {
  if (!request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let bytes = 0;
  let body = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 8192) {
        await reader.cancel();
        return null;
      }
      body += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  const params = new URLSearchParams(body + decoder.decode());
  return {
    email: normalizeEmail(params.get('email') ?? ''),
    password: params.get('password') ?? '',
    confirmation: params.get('confirmation') ?? '',
  };
}

export const POST: APIRoute = async (context) => {
  const { request, params, redirect } = context;
  if (params.action === 'logout') {
    clearSession(context);
    return redirect('/dang-nhap/', 303);
  }
  const register = params.action === 'register';
  if (!register && params.action !== 'login') return new Response('Not found', { status: 404 });
  if (context.locals.account) return redirect(dashboard(context.locals.account.role), 303);
  const form = register ? '/dang-ky/' : '/dang-nhap/';
  const fail = (reason: string) => redirect(`${form}?error=${reason}`, 303);

  if (Date.now() - windowStart >= windowMs) {
    attempts.clear();
    windowStart = Date.now();
  }
  const cfIp = process.env.MICAHOST_TRUST_CLOUDFLARE === '1' ? request.headers.get('cf-connecting-ip') : null;
  const ip = cfIp && isIP(cfIp) ? cfIp : context.clientAddress;
  if (!allowAttempt('total', 600) || !allowAttempt(`ip:${ip}`, 30)) return fail('limit');

  const input = await credentials(request);
  if (!input || !validEmail(input.email) || !input.password || input.password.length > 128) return fail('invalid');
  if (register && (!validNewPassword(input.password) || input.password !== input.confirmation)) return fail('password');
  if (!allowAttempt(`email:${input.email}`, 12) || inFlight >= 4) return fail('limit');

  inFlight += 1;
  try {
    const account = register
      ? await createAccount(input.email, input.password, 'customer')
      : await authenticate(input.email, input.password);
    if (!account) {
      console.warn(register ? 'auth: registration rejected' : 'auth: sign-in rejected');
      return fail(register ? 'unavailable' : 'invalid');
    }
    setSession(context, account.id);
    return redirect(dashboard(account.role), 303);
  } finally {
    inFlight -= 1;
  }
};
