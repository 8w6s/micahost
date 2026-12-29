import type { APIRoute } from 'astro';
import { allowOAuthAttempt, exchangeOAuthCode, findOrCreateOAuthAccount, oauthClientIp, oauthCookieNames, oauthPkceVerifier, oauthStateMatches, type OAuthProvider } from '../../../../../../server/oauth';
import { isProductionEnv } from '../../../../../../server/env-validation';
import { configuredPublicOrigin } from '../../../../../../server/public-origin';
import { LOGIN_OTP_RATE_LIMITED, adminOtpEmergencyDisabled, createLoginOtpChallenge, loginRequiresOtp, recordAdminOtpEmergencyBypass } from '../../../../../../server/accounts';
import { emailBudgetAvailable, emailDeliveryReady, sendShopEmailBilingual } from '../../../../../../server/notifications';
import { safeCheckoutDestination } from '../../../../../lib/checkout';
import { setSession } from '../../../../../lib/session';

export const prerender = false;

export const GET: APIRoute = async (context) => {
  const { params, url, cookies, redirect } = context;
  const provider = params.provider as OAuthProvider;
  if (provider !== 'google' && provider !== 'discord') {
    return new Response('Not found', { status: 404 });
  }

  const code = url.searchParams.get('code') ?? '';
  const state = url.searchParams.get('state') ?? '';
  const origin = configuredPublicOrigin() ?? (isProductionEnv() ? null : url.origin);
  const secure = (origin ?? '').startsWith('https://');
  const cookieNames = oauthCookieNames(secure);
  const expectedState = cookies.get(cookieNames.state)?.value ?? '';
  const nextRaw = cookies.get(cookieNames.next)?.value ?? '';
  cookies.delete(cookieNames.state, { path: '/', httpOnly: true, sameSite: 'lax', secure });
  cookies.delete(cookieNames.next, { path: '/', httpOnly: true, sameSite: 'lax', secure });

  if (!allowOAuthAttempt('callback', oauthClientIp(context.clientAddress, context.request))) {
    return redirect('/login/?error=oauth-failed', 303);
  }
  if (!origin || !code || !state || !oauthStateMatches(provider, state, expectedState)) {
    return redirect('/login/?error=oauth-failed', 303);
  }
  // Google exchange is PKCE-bound: no verifier in the state cookie,
  // no exchange (fail closed instead of downgrading the flow).
  const codeVerifier = provider === 'google'
    ? oauthPkceVerifier(provider, state, expectedState)
    : null;
  if (provider === 'google' && !codeVerifier) {
    return redirect('/login/?error=oauth-failed', 303);
  }

  let profile: Awaited<ReturnType<typeof exchangeOAuthCode>>;
  try {
    profile = await exchangeOAuthCode(provider, code, origin, codeVerifier ?? undefined);
  } catch {
    return redirect('/login/?error=oauth-failed', 303);
  }
  if (!profile) {
    return redirect('/login/?error=oauth-failed', 303);
  }

  try {
    const account = await findOrCreateOAuthAccount(profile.email, profile.name);
    if (account.passwordInvalidated) {
      const noticeSent = await sendShopEmailBilingual(account.email, 'Mật khẩu cũ đã bị vô hiệu hóa', 'Your old password was disabled',
        'Tài khoản của bạn vừa đăng nhập bằng nhà cung cấp bên ngoài với email đã xác minh. Mật khẩu đăng ký trước đó (chưa từng xác minh email) đã bị vô hiệu hóa và các phiên cũ đã bị thu hồi. Nếu cần đăng nhập bằng mật khẩu, hãy dùng chức năng quên mật khẩu.',
        'Your account just signed in through an external provider with a verified email. The previously registered password (whose email was never verified) was disabled and old sessions were revoked. To sign in with a password, use the forgot-password flow.', '/login/');
      if (!noticeSent) console.error('[oauth] password-invalidation notice email failed to send');
    }
    const target = safeCheckoutDestination(nextRaw) || account.home;
    // Admin/staff OAuth sign-in passes the same mandatory emailed OTP
    // as password sign-in, switch on or off; customers follow the switch.
    if (loginRequiresOtp(account.role)) {
      if (!emailDeliveryReady() || !emailBudgetAvailable('critical')) return redirect('/login/?error=otp-unavailable', 303);
      let challenge;
      try {
        challenge = createLoginOtpChallenge(account.id, target, undefined, account.authBinding);
      } catch (error) {
        if (error instanceof Error && error.message === LOGIN_OTP_RATE_LIMITED) {
          return redirect('/login/?error=limit', 303);
        }
        throw error;
      }
      const sent = await sendShopEmailBilingual(account.email, 'Mã xác thực đăng nhập (OTP)', 'Login verification code (OTP)',
        `Mã OTP đăng nhập của bạn là: ${challenge.code}. Mã có hiệu lực trong ${challenge.ttlMinutes} phút.`,
        `Your login OTP code is: ${challenge.code}. It is valid for ${challenge.ttlMinutes} minutes.`, '/login/', { priority: 'critical' });
      if (!sent) return redirect('/login/?error=otp-unavailable', 303);
      return redirect(`/login/?otp_challenge=${encodeURIComponent(challenge.challengeId)}`, 303);
    }
    if (account.role === 'admin' && adminOtpEmergencyDisabled()) {
      recordAdminOtpEmergencyBypass(account.id, account.email, 'oauth-login');
    }
    setSession(context, account.id, { authBinding: account.authBinding });
    return redirect(target, 303);
  } catch (error) {
    // Only a real ban is "suspended"; DB/SMTP/hash-queue failures used to
    // be misreported as a ban, hiding operational faults from the user.
    if (error instanceof Error && error.message === 'suspended') {
      return redirect('/login/?error=suspended', 303);
    }
    console.error('[oauth] callback failed:', error instanceof Error ? error.message : 'unknown error');
    return redirect('/login/?error=oauth-failed', 303);
  }
};
