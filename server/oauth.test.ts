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
