import type { APIRoute } from 'astro';
import { exchangeOAuthCode, findOrCreateOAuthAccount, type OAuthProvider } from '../../../../../../server/oauth';
import { createLoginOtpChallenge, getSecuritySettings } from '../../../../../../server/accounts';
import { emailDeliveryReady, sendShopEmail } from '../../../../../../server/notifications';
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
  const expectedState = cookies.get('micahost_oauth_state')?.value ?? '';
  const nextRaw = cookies.get('micahost_oauth_next')?.value ?? '';
  cookies.delete('micahost_oauth_state', { path: '/' });
  cookies.delete('micahost_oauth_next', { path: '/' });

  if (!code || !state || !expectedState || state !== expectedState) {
    return redirect('/login/?error=oauth-failed', 303);
  }

  const origin = process.env.MICAHOST_ORIGIN ?? url.origin;
  let profile: Awaited<ReturnType<typeof exchangeOAuthCode>>;
  try {
    profile = await exchangeOAuthCode(provider, code, origin);
  } catch {
    return redirect('/login/?error=oauth-failed', 303);
  }
  if (!profile) {
    return redirect('/login/?error=oauth-failed', 303);
  }

  try {
    const account = findOrCreateOAuthAccount(profile.email, profile.name);
    if (account.passwordInvalidated) {
      await sendShopEmail(account.email, 'Mật khẩu cũ đã bị vô hiệu hóa',
        'Tài khoản của bạn vừa đăng nhập bằng nhà cung cấp bên ngoài với email đã xác minh. Mật khẩu đăng ký trước đó (chưa từng xác minh email) đã bị vô hiệu hóa và các phiên cũ đã bị thu hồi. Nếu cần đăng nhập bằng mật khẩu, hãy dùng chức năng quên mật khẩu.', '/login/');
    }
    const target = safeCheckoutDestination(nextRaw) || account.home;
    if (getSecuritySettings().require_customer_login_otp === 1) {
      if (!emailDeliveryReady()) return redirect('/login/?error=otp-unavailable', 303);
      const challenge = createLoginOtpChallenge(account.id, target);
      const sent = await sendShopEmail(account.email, 'Mã xác thực đăng nhập (OTP)',
        `Mã OTP đăng nhập của bạn là: ${challenge.code}. Mã có hiệu lực trong ${challenge.ttlMinutes} phút.`, '/login/');
      if (!sent) return redirect('/login/?error=otp-unavailable', 303);
      return redirect(`/login/?otp_challenge=${encodeURIComponent(challenge.challengeId)}`, 303);
    }
    setSession(context, account.id);
    return redirect(target, 303);
  } catch {
    return redirect('/login/?error=suspended', 303);
  }
};
