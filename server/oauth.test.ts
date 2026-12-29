import { afterEach, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { buildOAuthAuthorizeUrl, getOAuthProviders } from './oauth';

const keys = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'DISCORD_CLIENT_ID', 'DISCORD_CLIENT_SECRET'] as const;
const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const key of keys) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

test('providers are disabled without full credentials', () => {
  for (const key of keys) delete process.env[key];
  process.env.GOOGLE_CLIENT_ID = 'id-only';
  expect(getOAuthProviders()).toEqual({ google: false, discord: false });
  expect(buildOAuthAuthorizeUrl('google', 'https://shop.test', 'state')).toBeNull();
  expect(buildOAuthAuthorizeUrl('discord', 'https://shop.test', 'state')).toBeNull();
});

test('google authorize URL carries state and callback, never the secret', () => {
  process.env.GOOGLE_CLIENT_ID = 'gid';
  process.env.GOOGLE_CLIENT_SECRET = 'gsecret';
  const url = new URL(buildOAuthAuthorizeUrl('google', 'https://shop.test', 'st@te&x') ?? '');
  expect(url.origin).toBe('https://accounts.google.com');
  expect(url.searchParams.get('state')).toBe('st@te&x');
  expect(url.searchParams.get('client_id')).toBe('gid');
  expect(url.searchParams.get('redirect_uri')).toBe('https://shop.test/api/auth/oauth/google/callback');
  expect(url.toString()).not.toContain('gsecret');
});

test('discord authorize URL uses identify email scope', () => {
  process.env.DISCORD_CLIENT_ID = 'did';
  process.env.DISCORD_CLIENT_SECRET = 'dsecret';
  const url = new URL(buildOAuthAuthorizeUrl('discord', 'https://shop.test', 's') ?? '');
  expect(url.hostname).toBe('discord.com');
  expect(url.searchParams.get('scope')).toBe('identify email');
  expect(url.toString()).not.toContain('dsecret');
});

import { allowOAuthAttempt, oauthStateCookieValue, oauthStateMatches } from './oauth';

test('oauth state is bound to its provider and compared exactly', () => {
  const cookie = oauthStateCookieValue('google', 'abc123state');
  expect(oauthStateMatches('google', 'abc123state', cookie)).toBe(true);
  // Mix-up: a state minted for Google must not validate on Discord.
  expect(oauthStateMatches('discord', 'abc123state', cookie)).toBe(false);
  expect(oauthStateMatches('google', 'abc123statf', cookie)).toBe(false);
  expect(oauthStateMatches('google', 'short', cookie)).toBe(false);
  expect(oauthStateMatches('google', '', cookie)).toBe(false);
  expect(oauthStateMatches('google', 'abc123state', '')).toBe(false);
  expect(oauthStateMatches('google', 'abc123state', 'abc123state')).toBe(false);
});

test('oauth attempts are rate limited per IP and flow', () => {
  const ip = '203.0.113.77';
  for (let i = 0; i < 30; i++) expect(allowOAuthAttempt('callback', ip)).toBe(true);
  expect(allowOAuthAttempt('callback', ip)).toBe(false);
  // Initiate bucket and other IPs are unaffected.
  expect(allowOAuthAttempt('initiate', ip)).toBe(true);
  expect(allowOAuthAttempt('callback', '203.0.113.78')).toBe(true);
});

import {
  exchangeOAuthCode,
  generateOAuthPkce,
  oauthCodeChallenge,
  oauthCookieNames,
  oauthPkceVerifier,
} from './oauth';
import { createHash } from 'node:crypto';

test('oauth cookie names: __Host- on https, plain on dev http', () => {
  expect(oauthCookieNames(true)).toEqual({
    state: '__Host-micahost_oauth_state',
    next: '__Host-micahost_oauth_next',
  });
  expect(oauthCookieNames(false)).toEqual({
    state: 'micahost_oauth_state',
    next: 'micahost_oauth_next',
  });
});

test('google PKCE S256: challenge khớp verifier, verifier gắn state cookie', () => {
  const { verifier, challenge } = generateOAuthPkce();
  expect(verifier).toMatch(/^[A-Za-z0-9\-._~]{43,128}$/);
  expect(challenge).toBe(createHash('sha256').update(verifier).digest('base64url'));
  expect(oauthCodeChallenge(verifier)).toBe(challenge);

  process.env.GOOGLE_CLIENT_ID = 'gid';
  process.env.GOOGLE_CLIENT_SECRET = 'gsecret';
  const url = new URL(buildOAuthAuthorizeUrl('google', 'https://shop.test', 'state123', challenge) ?? '');
  expect(url.searchParams.get('code_challenge')).toBe(challenge);
  expect(url.searchParams.get('code_challenge_method')).toBe('S256');

  const cookie = oauthStateCookieValue('google', 'state123', verifier);
  expect(oauthStateMatches('google', 'state123', cookie)).toBe(true);
  expect(oauthPkceVerifier('google', 'state123', cookie)).toBe(verifier);
  // Verifier không dùng được với state/provider khác.
  expect(oauthPkceVerifier('google', 'otherstate', cookie)).toBeNull();
  expect(oauthPkceVerifier('discord', 'state123', cookie)).toBeNull();
  // Discord không PKCE (chưa xác nhận hỗ trợ).
  process.env.DISCORD_CLIENT_ID = 'did';
  process.env.DISCORD_CLIENT_SECRET = 'dsecret';
  const discord = new URL(buildOAuthAuthorizeUrl('discord', 'https://shop.test', 's') ?? '');
  expect(discord.searchParams.get('code_challenge')).toBeNull();
});

test('google exchange gửi code_verifier; thiếu verifier thì fail-closed', async () => {
  process.env.GOOGLE_CLIENT_ID = 'gid';
  process.env.GOOGLE_CLIENT_SECRET = 'gsecret';
  const { verifier, challenge } = generateOAuthPkce();
  const originalFetch = globalThis.fetch;
  const bodies: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    if (url.includes('oauth2.googleapis.com/token')) {
      bodies.push(String(init.body));
      return Response.json({ access_token: 'at' });
    }
    return Response.json({ email: 'user@example.test', name: 'User', email_verified: true });
  }) as typeof fetch;
  try {
    // No verifier: no token request at all.
    expect(await exchangeOAuthCode('google', 'code1', 'https://shop.test')).toBeNull();
    expect(bodies.length).toBe(0);
    const profile = await exchangeOAuthCode('google', 'code1', 'https://shop.test', verifier);
    expect(profile?.email).toBe('user@example.test');
    const sent = new URLSearchParams(bodies[0]);
    expect(sent.get('code_verifier')).toBe(verifier);
    // Challenge sent at authorize time must derive from this verifier.
    expect(oauthCodeChallenge(sent.get('code_verifier')!)).toBe(challenge);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
