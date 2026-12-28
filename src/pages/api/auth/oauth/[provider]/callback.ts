import type { APIRoute } from 'astro';
import { exchangeOAuthCode, findOrCreateOAuthAccount, type OAuthProvider } from '../../../../../../server/oauth';
import { adminOtpEmergencyDisabled, createLoginOtpChallenge, loginRequiresOtp, recordAdminOtpEmergencyBypass } from '../../../../../../server/accounts';
import { emailDeliveryReady, sendShopEmailBilingual } from '../../../../../../server/notifications';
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
  cookies.delete('micahost_oauth_state', { path: '/', httpOnly: true, sameSite: 'lax', secure: (process.env.MICAHOST_ORIGIN ?? url.origin).startsWith('https://') });
  cookies.delete('micahost_oauth_next', { path: '/', httpOnly: true, sameSite: 'lax', secure: (process.env.MICAHOST_ORIGIN ?? url.origin).startsWith('https://') });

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
      await sendShopEmailBilingual(account.email, 'Mật khẩu cũ đã bị vô hiệu hóa', 'Your old password was disabled',
        'Tài khoản của bạn vừa đăng nhập bằng nhà cung cấp bên ngoài với email đã xác minh. Mật khẩu đăng ký trước đó (chưa từng xác minh email) đã bị vô hiệu hóa và các phiên cũ đã bị thu hồi. Nếu cần đăng nhập bằng mật khẩu, hãy dùng chức năng quên mật khẩu.',
        'Your account just signed in through an external provider with a verified email. The previously registered password (whose email was never verified) was disabled and old sessions were revoked. To sign in with a password, use the forgot-password flow.', '/login/');
    }
    const target = safeCheckoutDestination(nextRaw) || account.home;
    // Admin/staff OAuth sign-in passes the same mandatory emailed OTP
    // as password sign-in, switch on or off; customers follow the switch.
    if (loginRequiresOtp(account.role)) {
      if (!emailDeliveryReady()) return redirect('/login/?error=otp-unavailable', 303);
      const challenge = createLoginOtpChallenge(account.id, target);
      const sent = await sendShopEmailBilingual(account.email, 'Mã xác thực đăng nhập (OTP)', 'Login verification code (OTP)',
        `Mã OTP đăng nhập của bạn là: ${challenge.code}. Mã có hiệu lực trong ${challenge.ttlMinutes} phút.`,
        `Your login OTP code is: ${challenge.code}. It is valid for ${challenge.ttlMinutes} minutes.`, '/login/');
      if (!sent) return redirect('/login/?error=otp-unavailable', 303);
      return redirect(`/login/?otp_challenge=${encodeURIComponent(challenge.challengeId)}`, 303);
    }
    if (account.role === 'admin' && adminOtpEmergencyDisabled()) {
      recordAdminOtpEmergencyBypass(account.id, account.email, 'oauth-login');
    }
    setSession(context, account.id);
    return redirect(target, 303);
  } catch {
    return redirect('/login/?error=suspended', 303);
  }
};
