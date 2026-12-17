import type { APIRoute } from 'astro';
import { exchangeOAuthCode, findOrCreateOAuthAccount, type OAuthProvider } from '../../../../../../server/oauth';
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
    setSession(context, account.id);
    const target = safeCheckoutDestination(nextRaw) || account.home;
    return redirect(target, 303);
  } catch {
    return redirect('/login/?error=suspended', 303);
  }
};
