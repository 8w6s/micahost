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
