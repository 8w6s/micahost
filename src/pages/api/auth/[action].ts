import type { APIRoute } from 'astro';
import { readTextBody } from '../../../../server/http-body';
import {
  adminOtpEmergencyDisabled,
  authenticate,
  createAccount,
  createLoginOtpChallenge,
  createPasswordReset,
  CredentialEpochMismatchError,
  dashboard,
  loginRequiresOtp,
  recordAdminOtpEmergencyBypass,
  LOGIN_OTP_RATE_LIMITED,
  loginRateKey,
  normalizeEmail,
  normalizeUsername,
  resetPassword,
  validEmail,
  validMailboxEmail,
  validNewPassword,
  validUsername,
  verifyLoginOtpChallenge,
} from '../../../../server/accounts';
import { emailBudgetAvailable, emailDeliveryReady, sendShopEmailBilingual } from '../../../../server/notifications';
import { SqliteRateLimiter } from '../../../../server/rate-limit';
import { database } from '../../../../server/accounts';
import { safeAdminDestination, safeCheckoutDestination } from '../../../lib/checkout';
import { isTurnstileEnabled, verifyTurnstileToken } from '../../../lib/turnstile';
import { clearSession, setSession } from '../../../lib/session';
import { resolveClientIp } from '../../../lib/client-ip';

export const prerender = false;

const windowMs = 15 * 60 * 1000;
/* Per-flow + per-IP / per-identifier buckets only. There is NO global
   counter: the old shared 'total' 600/15min bucket let any attacker lock
   every user out of login/register/reset (auth M1). Hash concurrency is
   capped per IP here and globally by the Argon2 semaphore in accounts.ts. */
/* SQLite counters: login/OTP/reset budgets survive restart. */
const attempts = new SqliteRateLimiter(() => database());
const inFlightByIp = new Map<string, number>();
const MAX_IN_FLIGHT_PER_IP = 2;

function allowAttempt(key: string, limit: number) {
  return attempts.allow(key, limit, windowMs);
}
function clientIp(context: { clientAddress: string }, request: Request) {
  return resolveClientIp(context.clientAddress, request.headers);
}
function acquireHashSlot(ip: string) {
  const current = inFlightByIp.get(ip) ?? 0;
  if (current >= MAX_IN_FLIGHT_PER_IP) return false;
  inFlightByIp.set(ip, current + 1);
  return true;
}
function releaseHashSlot(ip: string) {
  const current = (inFlightByIp.get(ip) ?? 1) - 1;
  if (current <= 0) inFlightByIp.delete(ip);
  else inFlightByIp.set(ip, current);
}

async function credentials(request: Request) {
  if (!request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')) return null;
  let body: string;
  try {
    body = await readTextBody(request, 8192);
  } catch {
    return null;
  }
  const params = new URLSearchParams(body);
  const rawIdentifier = (params.get('identifier') ?? params.get('email') ?? '').trim();
  return {
    turnstileToken: params.get('cf-turnstile-response') ?? '',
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
    return redirect('/login/?signed_out=1', 303);
  }
  const register = params.action === 'register';
  const action = params.action;
  if (!['register', 'login', 'verify-otp', 'admin-otp-request', 'forgot-password', 'reset-password'].includes(action ?? '')) return new Response('Not found', { status: 404 });
  // A signed-in admin whose session has not passed OTP (minted before
  // promotion/enrollment) uses verify-otp + admin-otp-request as the
  // step-up at /admin-otp/; every other auth action still bounces a
  // signed-in account to its dashboard.
  const stepUp = Boolean(context.locals.account) && (action === 'verify-otp' || action === 'admin-otp-request');
  if (context.locals.account && !stepUp) return redirect(dashboard(context.locals.account.role), 303);
  const input = await credentials(request);
  if (isTurnstileEnabled() && ['login', 'register', 'forgot-password'].includes(action ?? '')) {
    // L7: rate-limit BEFORE the siteverify fetch so bogus tokens cannot
    // force unbounded outbound Cloudflare calls.
    if (!allowAttempt(`turnstile-ip:${clientIp(context, request)}`, 30)) {
      const errTarget = action === 'register' ? '/register/?error=limit' : action === 'forgot-password' ? '/forgot-password/?error=limit' : '/login/?error=limit';
      return redirect(errTarget, 303);
    }
    const tsToken = input?.turnstileToken ?? '';
    const resolvedTurnstileIp = clientIp(context, request);
    const turnstileIp = resolvedTurnstileIp === 'unknown' ? undefined : resolvedTurnstileIp;
    if (!(await verifyTurnstileToken(tsToken, turnstileIp))) {
      const errTarget = action === 'register' ? '/register/?error=captcha' : action === 'forgot-password' ? '/forgot-password/?error=captcha' : '/login/?error=captcha';
      return redirect(errTarget, 303);
    }
  }
  if (action === 'admin-otp-request') {
    // Step-up code request for a signed-in admin session that has not
    // passed OTP yet. Fail closed when mail cannot be delivered.
    const account = context.locals.account;
    if (!account || account.role !== 'admin') return redirect('/login/', 303);
    if (account.session_otp_verified_at || adminOtpEmergencyDisabled()) return redirect('/admin/', 303);
    const ip = clientIp(context, request);
    if (!allowAttempt(`admin-otp-ip:${ip}`, 10) || !allowAttempt(`admin-otp-account:${account.id}`, 5)) {
      return redirect('/admin-otp/?error=limit', 303);
    }
    if (!emailDeliveryReady() || !emailBudgetAvailable('critical')) return redirect('/admin-otp/?error=otp-unavailable', 303);
    let challenge: ReturnType<typeof createLoginOtpChallenge>;
    try {
      challenge = createLoginOtpChallenge(account.id, '/admin/', account.credential_epoch, account.authBinding);
    } catch (error) {
      if (error instanceof Error && error.message === LOGIN_OTP_RATE_LIMITED) {
        return redirect('/admin-otp/?error=limit', 303);
      }
      // Credentials changed after this session was loaded: it is no
      // longer a live proof, send the admin back through sign-in.
      if (error instanceof CredentialEpochMismatchError
        || (error instanceof Error && error.message === 'account unavailable')) return redirect('/login/', 303);
      throw error;
    }
    const sent = await sendShopEmailBilingual(
      account.email,
      'Mã xác thực quản trị (OTP)', 'Admin verification code (OTP)',
      `Mã OTP vào khu vực quản trị của bạn là: ${challenge.code}. Mã có hiệu lực trong ${challenge.ttlMinutes} phút. Nếu bạn không yêu cầu, hãy bỏ qua email này và đổi mật khẩu.`,
      `Your admin-area OTP code is: ${challenge.code}. It is valid for ${challenge.ttlMinutes} minutes. If you did not request this, ignore this email and change your password.`,
      '/admin-otp/', { priority: 'critical' }
    );
    if (!sent) return redirect('/admin-otp/?error=otp-unavailable', 303);
    return redirect(`/admin-otp/?otp_challenge=${encodeURIComponent(challenge.challengeId)}&sent=1`, 303);
  }
  if (action === 'verify-otp') {
    const next = safeCheckoutDestination(input?.next ?? '');
    const nextQuery = next ? `&next=${encodeURIComponent(next)}` : '';
    const challenge = input?.challengeId ?? '';
    // Signed-in step-up returns to /admin-otp/ on error; a fresh
    // sign-in challenge returns to the login OTP step.
    const errorBase = stepUp ? '/admin-otp/' : '/login/';
    if (!input || !challenge || !/^\d{6}$/.test(input.otp)) {
      return redirect(`${errorBase}?otp_challenge=${encodeURIComponent(challenge)}&error=otp${nextQuery}`, 303);
    }
    // L8 (bughunt13): route-level OTP attempt limit on top of the
    // per-challenge attempt cap.
    if (!allowAttempt(`otp-ip:${clientIp(context, request)}`, 20)
      || !allowAttempt(`otp-challenge:${challenge}`, 10)) {
      return redirect(`${errorBase}?otp_challenge=${encodeURIComponent(challenge)}&error=otp${nextQuery}`, 303);
    }
    const verified = verifyLoginOtpChallenge(
      challenge, input.otp, stepUp ? context.locals.account!.id : undefined);
    if (!verified) {
      return redirect(`${errorBase}?otp_challenge=${encodeURIComponent(challenge)}&error=otp${nextQuery}`, 303);
    }
    try {
      setSession(context, verified.accountId, { otpVerified: true, expectedEpoch: verified.credentialEpoch, authBinding: verified.authBinding });
    } catch (error) {
      if (error instanceof CredentialEpochMismatchError
        || (error instanceof Error && error.message === 'account unavailable')) {
        return redirect(`${errorBase}?error=otp${nextQuery}`, 303);
      }
      throw error;
    }
    const target = safeAdminDestination(input?.next ?? '')
      || safeCheckoutDestination(verified.nextPath) || next || dashboard(verified.role);
    return redirect(target, 303);
  }
  if (action === 'forgot-password') {
    const next = safeCheckoutDestination(input?.next ?? '');
    const nextQuery = next ? `&next=${encodeURIComponent(next)}` : '';
    const forgotRedirect = `/forgot-password/?sent=1${nextQuery}`;
    if (!input || !validEmail(input.email)) return redirect(forgotRedirect, 303);
    const ip = clientIp(context, request);
    if (!allowAttempt(`forgot-ip:${ip}`, 8) || !allowAttempt(`forgot-email:${input.email}`, 4)) {
      return redirect(forgotRedirect, 303);
    }
    if (emailDeliveryReady() && emailBudgetAvailable('reset')) {
      const reset = createPasswordReset(input.email);
      if (reset) {
        const path = `/reset-password/?token=${encodeURIComponent(reset.token)}${nextQuery}`;
        // L7: do not await SMTP — response timing must not reveal whether
        // the email exists.
        void sendShopEmailBilingual(input.email, 'Đặt lại mật khẩu', 'Reset your password', 'Liên kết đặt lại mật khẩu có hiệu lực trong 30 phút. Nếu bạn không yêu cầu, hãy bỏ qua email này.', 'The password reset link is valid for 30 minutes. If you did not request this, ignore this email.', path, { priority: 'reset' }).catch(() => {});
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
    const ip = clientIp(context, request);
    if (!allowAttempt(`resetpw-ip:${ip}`, 8) || !acquireHashSlot(ip)) {
      return redirect(`/reset-password/?error=limit${retryToken}${nextQuery}`, 303);
    }
    try {
      const updated = await resetPassword(input.token, input.password);
      return redirect(updated ? `/login/?reset=1${nextQuery}` : `/reset-password/?error=expired${nextQuery}`, 303);
    } finally {
      releaseHashSlot(ip);
    }
  }
  const form = register ? '/register/' : '/login/';
  const fail = (reason: string, next = '') => {
    const target = safeCheckoutDestination(next);
    return redirect(`${form}?error=${reason}${target ? `&next=${encodeURIComponent(target)}` : ''}`, 303);
  };

  const ip = clientIp(context, request);
  const flow = register ? 'register' : 'login';
  if (!allowAttempt(`${flow}-ip:${ip}`, register ? 10 : 30)) return fail('limit');

  const identifierValid = register
    ? Boolean(input && validMailboxEmail(input.email))
    : Boolean(input && input.identifier && (input.identifier.includes('@') ? validEmail(normalizeEmail(input.identifier)) : validUsername(normalizeUsername(input.identifier))));
  if (!input || !identifierValid || !input.password || input.password.length > 128) return fail('invalid', input?.next);
  if (register && input.hasUsername && !validUsername(input.username)) return fail('username', input.next);
  if (register && (!validNewPassword(input.password) || input.password !== input.confirmation)) return fail('password', input.next);
  const rateKey = register ? input.email : loginRateKey(input.identifier);
  if (!allowAttempt(`${flow}-email:${rateKey}`, 12) || !acquireHashSlot(ip)) return fail('limit', input.next);

  try {
    const account = register
      ? await createAccount(input.email, input.password, 'customer', '', input.username)
      : await authenticate(input.identifier, input.password);
    if (!account) {
      console.warn(register ? 'auth: registration rejected' : 'auth: sign-in rejected');
      // Generic failure for wrong password, unknown account AND banned
      // account alike: a distinct 'banned' error leaked that the account
      // exists and is banned to anyone who guessed the identifier (auth M2).
      return fail(register ? 'unavailable' : 'invalid', input.next);
    }
    const next = safeCheckoutDestination(input.next) || dashboard(account.role);
    if (loginRequiresOtp(account.role)) {
      // OTP applies to every role while the system-wide switch is on,
      // to new registrations, and ALWAYS to admin/staff sign-in even
      // with the switch off (mandatory admin OTP, forced enrollment on
      // first proof). Fails closed: if the code cannot be delivered,
      // no session is issued without it (comp22: register previously
      // bypassed OTP and got a session with no mailbox proof).
      if (!emailDeliveryReady() || !emailBudgetAvailable(register ? 'reset' : 'critical')) return fail('otp-unavailable', input.next);
      let challenge: ReturnType<typeof createLoginOtpChallenge>;
      try {
        challenge = createLoginOtpChallenge(account.id, next, account.credential_epoch, account.authBinding);
      } catch (error) {
        if (error instanceof Error && error.message === LOGIN_OTP_RATE_LIMITED) {
          return fail('limit', input.next);
        }
        // Password changed between verify and challenge mint: the
        // proof is stale, fail like a wrong password.
        if (error instanceof CredentialEpochMismatchError
          || (error instanceof Error && error.message === 'account unavailable')) return fail('invalid', input.next);
        throw error;
      }
      const sent = await sendShopEmailBilingual(
        account.email,
        'Mã xác thực đăng nhập (OTP)', 'Login verification code (OTP)',
        `Mã OTP đăng nhập của bạn là: ${challenge.code}. Mã có hiệu lực trong ${challenge.ttlMinutes} phút.`,
        `Your login OTP code is: ${challenge.code}. It is valid for ${challenge.ttlMinutes} minutes.`,
        // Register OTP is unauthenticated-triggerable (Sybil signups
        // must not drain the admin OTP reserve); login OTP already
        // proved the password, so it is critical.
        '/login/', { priority: register ? 'reset' : 'critical' }
      );
      if (!sent) return fail('otp-unavailable', input.next);
      const nextParam = input.next ? `&next=${encodeURIComponent(safeCheckoutDestination(input.next))}` : '';
      return redirect(`/login/?otp_challenge=${encodeURIComponent(challenge.challengeId)}${nextParam}`, 303);
    }
    if (account.role === 'admin' && adminOtpEmergencyDisabled()) {
      recordAdminOtpEmergencyBypass(account.id, account.email, 'password-login');
    }
    try {
      setSession(context, account.id, { expectedEpoch: account.credential_epoch, authBinding: account.authBinding });
    } catch (error) {
      if (error instanceof CredentialEpochMismatchError
          || (error instanceof Error && error.message === 'account unavailable')) return fail('invalid', input.next);
      throw error;
    }
    return redirect(next, 303);
  } finally {
    releaseHashSlot(ip);
  }
};
