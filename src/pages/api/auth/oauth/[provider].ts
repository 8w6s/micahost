import { randomBytes } from 'node:crypto';
import type { APIRoute } from 'astro';
import { buildOAuthAuthorizeUrl, type OAuthProvider } from '../../../../../server/oauth';
import { safeCheckoutDestination } from '../../../../lib/checkout';

export const prerender = false;

export const GET: APIRoute = async ({ params, url, cookies, redirect }) => {
  const provider = params.provider as OAuthProvider;
  if (provider !== 'google' && provider !== 'discord') {
    return new Response('Not found', { status: 404 });
  }

  const origin = process.env.MICAHOST_ORIGIN ?? url.origin;
  const state = randomBytes(16).toString('hex');
  const authUrl = buildOAuthAuthorizeUrl(provider, origin, state);
  if (!authUrl) {
    return redirect('/login/?error=oauth-unconfigured', 303);
  }

  const next = safeCheckoutDestination(url.searchParams.get('next') ?? '');
  const secure = origin.startsWith('https://');
  cookies.set('micahost_oauth_state', state, { path: '/', httpOnly: true, sameSite: 'lax', secure, maxAge: 600 });
  if (next) {
    cookies.set('micahost_oauth_next', next, { path: '/', httpOnly: true, sameSite: 'lax', secure, maxAge: 600 });
  } else {
    cookies.delete('micahost_oauth_next', { path: '/', httpOnly: true, sameSite: 'lax', secure: (process.env.MICAHOST_ORIGIN ?? url.origin).startsWith('https://') });
  }

  return redirect(authUrl, 302);
};
