import { randomBytes } from 'node:crypto';
import type { APIRoute } from 'astro';
import { allowOAuthAttempt, buildOAuthAuthorizeUrl, generateOAuthPkce, oauthClientIp, oauthCookieNames, oauthStateCookieValue, type OAuthProvider } from '../../../../../server/oauth';
import { isProductionEnv } from '../../../../../server/env-validation';
import { configuredPublicOrigin } from '../../../../../server/public-origin';
import { safeCheckoutDestination } from '../../../../lib/checkout';

export const prerender = false;

export const GET: APIRoute = async ({ params, url, cookies, redirect, clientAddress, request }) => {
  const provider = params.provider as OAuthProvider;
  if (provider !== 'google' && provider !== 'discord') {
    return new Response('Not found', { status: 404 });
  }
  if (!allowOAuthAttempt('initiate', oauthClientIp(clientAddress, request))) {
    return redirect('/login/?error=oauth-failed', 303);
  }

  // Canonical configured origin only (payments R1 lesson): a forged Host
  // must not shape redirect_uri or downgrade the state cookie's Secure
  // flag. Request origin is a dev-only fallback.
  const origin = configuredPublicOrigin() ?? (isProductionEnv() ? null : url.origin);
  if (!origin) {
    return redirect('/login/?error=oauth-unconfigured', 303);
  }
  const state = randomBytes(16).toString('hex');
  // PKCE S256 for Google; verifier rides in the state cookie.
  // Discord: no PKCE (support unconfirmed — see server/oauth.ts).
  const pkce = provider === 'google' ? generateOAuthPkce() : null;
  const authUrl = buildOAuthAuthorizeUrl(provider, origin, state, pkce?.challenge);
  if (!authUrl) {
    return redirect('/login/?error=oauth-unconfigured', 303);
  }

  const next = safeCheckoutDestination(url.searchParams.get('next') ?? '');
  const secure = origin.startsWith('https://');
  const cookieNames = oauthCookieNames(secure);
  cookies.set(cookieNames.state, oauthStateCookieValue(provider, state, pkce?.verifier), { path: '/', httpOnly: true, sameSite: 'lax', secure, maxAge: 600 });
  if (next) {
    cookies.set(cookieNames.next, next, { path: '/', httpOnly: true, sameSite: 'lax', secure, maxAge: 600 });
  } else {
    cookies.delete(cookieNames.next, { path: '/', httpOnly: true, sameSite: 'lax', secure });
  }

  return redirect(authUrl, 302);
};
