import type { APIRoute } from 'astro';
import { isIP } from 'node:net';
import {
  authenticate,
  createAccount,
  createLoginOtpChallenge,
  createPasswordReset,
  dashboard,
  getAccountBanStatus,
  getSecuritySettings,
  normalizeEmail,
  normalizeUsername,
  resetPassword,
  validEmail,
  validNewPassword,
  validUsername,
  verifyLoginOtpChallenge,
} from '../../../../server/accounts';
import { emailDeliveryReady, sendShopEmail } from '../../../../server/notifications';
import { safeCheckoutDestination } from '../../../lib/checkout';
import { isTurnstileEnabled, verifyTurnstileToken } from '../../../lib/turnstile';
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
  const rawIdentifier = (params.get('identifier') ?? params.get('email') ?? '').trim();
  return {
    email: normalizeEmail(params.get('email') ?? ''),
    identifier: rawIdentifier,
    hasUsername: params.has('username'),
    username: (params.get('username') ?? '').trim(),
    password: params.get('password') ?? '',
    confirmation: params.get('confirmation') ?? '',
    next: params.get('next') ?? '',
    token: params.get('token') ?? '',
    otp: (params.get('otp') ?? '').trim(),
    challengeId: (params.get('challenge_id') ?? '').trim(),
  };
}

export const GET: APIRoute = ({ params, redirect }) => {
  const authPages: Record<string, string> = {
    register: '/register/',
    login: '/login/',
    'forgot-password': '/forgot-password/',
    'reset-password': '/reset-password/',
  };
  const page = authPages[params.action ?? ''];
  return page ? redirect(page, 303) : new Response('Not found', { status: 404 });
};

export const POST: APIRoute = async (context) => {
  const { request, params, redirect } = context;
  if (params.action === 'logout') {
    clearSession(context);
    return redirect('/login/', 303);
  }
  const register = params.action === 'register';
  const action = params.action;
  if (!['register', 'login', 'verify-otp', 'forgot-password', 'reset-password'].includes(action ?? '')) return new Response('Not found', { status: 404 });
  if (context.locals.account) return redirect(dashboard(context.locals.account.role), 303);
  if (isTurnstileEnabled() && ['login', 'register', 'forgot-password'].includes(action ?? '')) {
    const formClone = await request.clone().formData().catch(() => null);
    const tsToken = String(formClone?.get('cf-turnstile-response') ?? '');
    const clientIp = process.env.MICAHOST_TRUST_CLOUDFLARE === '1' ? (request.headers.get('cf-connecting-ip') ?? undefined) : undefined;
    if (!(await verifyTurnstileToken(tsToken, clientIp))) {
      const errTarget = action === 'register' ? '/register/?error=captcha' : action === 'forgot-password' ? '/forgot-password/?error=captcha' : '/login/?error=captcha';
      return redirect(errTarget, 303);
    }
  }
  const input = await credentials(request);
  if (action === 'verify-otp') {
    const next = safeCheckoutDestination(input?.next ?? '');
    const nextQuery = next ? `&next=${encodeURIComponent(next)}` : '';
    const challenge = input?.challengeId ?? '';
    if (!input || !challenge || !/^\d{6}$/.test(input.otp)) {
      return redirect(`/login/?otp_challenge=${encodeURIComponent(challenge)}&error=otp${nextQuery}`, 303);
    }
    const verified = verifyLoginOtpChallenge(challenge, input.otp);
    if (!verified) {
      return redirect(`/login/?otp_challenge=${encodeURIComponent(challenge)}&error=otp${nextQuery}`, 303);
    }
    setSession(context, verified.accountId);
    const target = safeCheckoutDestination(verified.nextPath) || next || dashboard(verified.role);
    return redirect(target, 303);
  }
  if (action === 'forgot-password') {
    const next = safeCheckoutDestination(input?.next ?? '');
    const nextQuery = next ? `&next=${encodeURIComponent(next)}` : '';
    const forgotRedirect = `/forgot-password/?sent=1${nextQuery}`;
    if (!input || !validEmail(input.email)) return redirect(forgotRedirect, 303);
    if (Date.now() - windowStart >= windowMs) {
      attempts.clear();
      windowStart = Date.now();
    }
    const cfIp = process.env.MICAHOST_TRUST_CLOUDFLARE === '1' ? request.headers.get('cf-connecting-ip') : null;
    const ip = cfIp && isIP(cfIp) ? cfIp : context.clientAddress;
    if (!allowAttempt('total', 600) || !allowAttempt(`reset-ip:${ip}`, 8) || !allowAttempt(`reset-email:${input.email}`, 4)) {
      return redirect(forgotRedirect, 303);
    }
    if (emailDeliveryReady()) {
      const reset = createPasswordReset(input.email);
      if (reset) {
        const path = `/reset-password/?token=${encodeURIComponent(reset.token)}${nextQuery}`;
        await sendShopEmail(input.email, 'Đặt lại mật khẩu', 'Liên kết đặt lại mật khẩu có hiệu lực trong 30 phút. Nếu bạn không yêu cầu, hãy bỏ qua email này.', path);
      }
    }
    return redirect(forgotRedirect, 303);
  }
  if (action === 'reset-password') {
    const next = safeCheckoutDestination(input?.next ?? '');
    const nextQuery = next ? `&next=${encodeURIComponent(next)}` : '';
    const retryToken = /^[a-f0-9]{64}$/i.test(input?.token ?? '') ? `&token=${encodeURIComponent(input!.token)}` : '';
    if (!input?.token || !validNewPassword(input.password) || input.password !== input.confirmation) {
      return redirect(`/reset-password/?error=password${retryToken}${nextQuery}`, 303);
    }
    if (Date.now() - windowStart >= windowMs) {
      attempts.clear();
      windowStart = Date.now();
    }
    const cfIp = process.env.MICAHOST_TRUST_CLOUDFLARE === '1' ? request.headers.get('cf-connecting-ip') : null;
    const ip = cfIp && isIP(cfIp) ? cfIp : context.clientAddress;
    if (!allowAttempt('total', 600) || !allowAttempt(`reset-ip:${ip}`, 8) || inFlight >= 4) {
      return redirect(`/reset-password/?error=limit${retryToken}${nextQuery}`, 303);
    }
    inFlight += 1;
    try {
      const updated = await resetPassword(input.token, input.password);
      return redirect(updated ? `/login/?reset=1${nextQuery}` : `/reset-password/?error=expired${nextQuery}`, 303);
    } finally {
      inFlight -= 1;
    }
  }
  const form = register ? '/register/' : '/login/';
  const fail = (reason: string, next = '') => {
    const target = safeCheckoutDestination(next);
    return redirect(`${form}?error=${reason}${target ? `&next=${encodeURIComponent(target)}` : ''}`, 303);
  };

  if (Date.now() - windowStart >= windowMs) {
    attempts.clear();
    windowStart = Date.now();
  }
  const cfIp = process.env.MICAHOST_TRUST_CLOUDFLARE === '1' ? request.headers.get('cf-connecting-ip') : null;
  const ip = cfIp && isIP(cfIp) ? cfIp : context.clientAddress;
  if (!allowAttempt('total', 600) || !allowAttempt(`ip:${ip}`, 30)) return fail('limit');

  const identifierValid = register
    ? Boolean(input && validEmail(input.email))
    : Boolean(input && input.identifier && (input.identifier.includes('@') ? validEmail(normalizeEmail(input.identifier)) : validUsername(normalizeUsername(input.identifier))));
  if (!input || !identifierValid || !input.password || input.password.length > 128) return fail('invalid', input?.next);
  if (register && input.hasUsername && !validUsername(input.username)) return fail('username', input.next);
  if (register && (!validNewPassword(input.password) || input.password !== input.confirmation)) return fail('password', input.next);
  const rateKey = register ? input.email : input.identifier.toLowerCase();
  if (!allowAttempt(`email:${rateKey}`, 12) || inFlight >= 4) return fail('limit', input.next);

  inFlight += 1;
  try {
    const account = register
      ? await createAccount(input.email, input.password, 'customer', '', input.username)
      : await authenticate(input.identifier, input.password);
    if (!account) {
      console.warn(register ? 'auth: registration rejected' : 'auth: sign-in rejected');
      if (!register && getAccountBanStatus(input.identifier)?.banned) return fail('banned', input.next);
      return fail(register ? 'unavailable' : 'invalid', input.next);
    }
    const next = safeCheckoutDestination(input.next) || dashboard(account.role);
    if (!register && account.role === 'customer' && getSecuritySettings().require_customer_login_otp === 1 && emailDeliveryReady()) {
      const challenge = createLoginOtpChallenge(account.id, next);
      await sendShopEmail(
        account.email,
        'Mã xác thực đăng nhập (OTP)',
        `Mã OTP đăng nhập của bạn là: ${challenge.code}. Mã có hiệu lực trong ${challenge.ttlMinutes} phút.`,
        '/login/'
      );
      const nextParam = input.next ? `&next=${encodeURIComponent(safeCheckoutDestination(input.next))}` : '';
      return redirect(`/login/?otp_challenge=${encodeURIComponent(challenge.challengeId)}${nextParam}`, 303);
    }
    setSession(context, account.id);
    return redirect(next, 303);
  } finally {
    inFlight -= 1;
  }
};
