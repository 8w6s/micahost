import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { oauthClientIp } from './oauth';
import { paymentCheckoutRateLimited } from './rate-limit';
import { redactSnapConfigText } from './micasnap-format';
import { RegistryClient } from './image-pinning';
import { isMetadataOrLinkLocalHost } from './ip-ranges';
import { validateAgentEndpoint } from './mica-agent';
import { validateInfraEndpoint } from './shop';
import { redactFields, scrubSecrets } from './logger';
import { createDirectAdminAccount } from './directadmin';

setDefaultTimeout(30_000);
const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

const ENV_KEYS = [
  'MICAHOST_TRUST_PROXY', 'MICAHOST_TRUST_CLOUDFLARE', 'MICAHOST_TRUSTED_PROXY_IPS',
  'MICAHOST_DIRECTADMIN_URL', 'MICAHOST_DIRECTADMIN_USERNAME', 'MICAHOST_DIRECTADMIN_LOGIN_KEY',
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const realFetch = globalThis.fetch;
afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  globalThis.fetch = realFetch;
});

describe('sec-ssrf 1: OAuth/payment/session/telemetry IP behind Caddy', () => {
  const req = (headers: Record<string, string>) =>
    new Request('https://shop.test/', { headers });

  test('oauthClientIp uses trusted-proxy x-real-ip, not one global bucket', () => {
    process.env.MICAHOST_TRUST_PROXY = '1';
    delete process.env.MICAHOST_TRUST_CLOUDFLARE;
    expect(oauthClientIp('127.0.0.1', req({ 'x-real-ip': '203.0.113.7' }))).toBe('203.0.113.7');
    expect(oauthClientIp('127.0.0.1', req({ 'x-real-ip': '203.0.113.8' }))).toBe('203.0.113.8');
    // Garbage / spoofed-from-untrusted-peer values never become the bucket.
    expect(oauthClientIp('127.0.0.1', req({ 'x-real-ip': 'not-an-ip' }))).toBe('127.0.0.1');
    expect(oauthClientIp('198.51.100.9', req({ 'x-real-ip': '203.0.113.7' }))).toBe('198.51.100.9');
  });

  test('payment checkout IP bucket is per real client behind Caddy', () => {
    process.env.MICAHOST_TRUST_PROXY = '1';
    delete process.env.MICAHOST_TRUST_CLOUDFLARE;
    const action = `sec-ssrf-${crypto.randomUUID()}`;
    let limited = false;
    for (let i = 0; i < 31; i++) {
      if (paymentCheckoutRateLimited(action, `acct-${i}`, '127.0.0.1',
        req({ 'x-real-ip': '203.0.113.50' }))) limited = true;
    }
    expect(limited).toBe(true);
    // A different real client is not locked out by the first one's bucket.
    expect(paymentCheckoutRateLimited(action, 'acct-other', '127.0.0.1',
      req({ 'x-real-ip': '203.0.113.51' }))).toBe(false);
  });

  test('session + telemetry record the shared resolved IP', () => {
    expect(read('src/lib/session.ts')).toContain('clientIpOf(context)');
    expect(read('src/lib/session.ts')).not.toContain('cf-connecting-ip');
    expect(read('src/pages/api/telemetry/device.ts')).toContain('resolveClientIp(clientAddress');
    expect(read('src/pages/api/telemetry/device.ts')).not.toContain('cf-connecting-ip');
  });
});

describe('sec-ssrf 2: micasnap redaction bypasses', () => {
  const cases: Array<[string, string, string]> = [
    ['config.yml', 'token: |\n  block-secret-a\n  block-secret-b\nname: keep', 'block-secret'],
    ['config.yml', 'token: >-\n  folded-secret\n  more-secret\nother: keep', 'folded-secret'],
    ['config.yml', 'token:\n  plain-secret\nname: keep', 'plain-secret'],
    ['myserver.xml', '<ServerPassword>xml-secret</ServerPassword><ServerName>keep</ServerName>', 'xml-secret'],
    ['myserver.xml', '<password>\n  multi-secret\n</password>\n<name>keep</name>', 'multi-secret'],
    ['config.json', '{\n  "token":\n    "nextline-secret",\n  "name": "keep"\n}', 'nextline-secret'],
    ['config.json', '{"tok\\u0065n":"escaped-key-secret","name":"keep"}', 'escaped-key-secret'],
    ['config.php', "<?php $password = 'php-secret'; return ['token' => 'arr-secret', 'name' => 'keep'];", 'php-secret'],
    ['wp-config.php', "define('DB_PASSWORD', 'db-secret'); define('DB_NAME', 'keep');", 'db-secret'],
    ['config.lua', 'local token = "lua-secret"\nname = "keep"', 'lua-secret'],
    ['config.js', 'const apiKey = "js-secret";\nexport default { password: "obj-secret", name: "keep" }', 'js-secret'],
    ['config.ts', 'export const c = { token: "ts-secret", name: "keep" };', 'ts-secret'],
    ['prod.env', 'TOKEN=env-secret\nNAME=keep', 'env-secret'],
    ['.env.example', 'API_TOKEN=template-secret\nNAME=keep', 'template-secret'],
  ];
  for (const [path, text, secret] of cases) {
    test(`${path} redacts ${secret}`, () => {
      const out = redactSnapConfigText(path, text);
      expect(out).not.toBeNull();
      expect(out!.text).not.toContain(secret);
      expect(out!.text).toContain('keep');
      expect(out!.redactions).toBeGreaterThan(0);
    });
  }

  test('nested map under secret-ish parent keeps structure, inner key redacts', () => {
    const out = redactSnapConfigText('config.yml', 'auth:\n  token: nested-secret\n  user: keep');
    expect(out!.text).not.toContain('nested-secret');
    expect(out!.text).toContain('user: keep');
  });
});

describe('sec-ssrf 3: image-pinning SSRF', () => {

  test('registry host resolving to a private address is refused before fetch', async () => {
    let fetched = false;
    const client = new RegistryClient({
      fetchFn: (async () => { fetched = true; return new Response(null); }) as unknown as typeof fetch,
      lookupFn: async () => [{ address: '169.254.169.254' }],
      sleep: async () => {},
    });
    const result = await client.resolveDigest('evil.example.com/app:v1');
    expect(result.ok).toBe(false);
    expect(result.failure).toBe('private-or-unknown-registry');
    expect(fetched).toBe(false);
  });

  test('token realm on an internal host is never fetched', async () => {
    const urls: string[] = [];
    const client = new RegistryClient({
      fetchFn: (async (input: string | URL | Request) => {
        urls.push(String(input));
        return new Response(null, {
          status: 401,
          headers: {
            'www-authenticate':
              'Bearer realm="https://169.254.169.254/latest/meta-data",service="x",scope="repository:app:pull"',
          },
        });
      }) as unknown as typeof fetch,
      lookupFn: async () => [{ address: '93.184.216.34' }],
      sleep: async () => {},
    });
    const result = await client.resolveDigest('ghcr.io/owner/app:v1');
    expect(result.ok).toBe(false);
    expect(urls.some((u) => u.includes('169.254'))).toBe(false);
  });

  test('requests use redirect:error and manifest body is capped', async () => {
    const inits: RequestInit[] = [];
    const client = new RegistryClient({
      fetchFn: (async (_input: string | URL | Request, init: RequestInit = {}) => {
        inits.push(init);
        return new Response('x'.repeat(9 * 1024 * 1024), {
          status: 200,
          headers: { 'content-type': 'application/vnd.oci.image.manifest.v1+json' },
        });
      }) as unknown as typeof fetch,
      lookupFn: async () => [{ address: '93.184.216.34' }],
      sleep: async () => {},
    });
    const result = await client.resolveDigest('ghcr.io/owner/app:v1');
    expect(inits.every((i) => i.redirect === 'error')).toBe(true);
    // Oversize manifest without digest header: no digest is invented.
    expect(result.ok).toBe(false);
    expect(result.digest).toBeNull();
  });
});

describe('sec-ssrf 4: infra endpoint metadata variants', () => {
  const bad = [
    'https://[::ffff:169.254.169.254]:9710',
    'https://[::ffff:a9fe:a9fe]:9710',
    'http://169.254.10.20:9710',
    'https://0.0.0.0:9710',
    'http://0.0.0.0:9710',
    'https://[::]:9710',
    'http://[fe80::1]:9710',
    'https://[fd00:ec2::254]:9710',
    'https://metadata.google.internal.:9710',
    'https://metadata.:9710',
  ];
  for (const endpoint of bad) {
    test(`rejects ${endpoint}`, () => {
      expect(() => validateInfraEndpoint('mica-agent', endpoint)).toThrow();
      expect(() => validateAgentEndpoint(endpoint)).toThrow();
    });
  }
  test('private LAN / loopback http endpoints still allowed', () => {
    validateInfraEndpoint('mica-agent', 'http://192.168.1.10:9710');
    validateInfraEndpoint('mica-agent', 'http://127.0.0.1:9710');
    expect(validateAgentEndpoint('http://10.0.0.5:9710')).toBe('http://10.0.0.5:9710');
    expect(isMetadataOrLinkLocalHost('192.168.1.10')).toBe(false);
    expect(isMetadataOrLinkLocalHost('::ffff:10.0.0.1')).toBe(false);
  });
});

describe('sec-ssrf 5: logger webhook/dsn scrub', () => {
  test('webhook/dsn keys and URL token tails are redacted', () => {
    const fields = redactFields({
      webhookUrl: 'https://discord.com/api/webhooks/123/hook-secret',
      dsn: 'https://abc123@o1.ingest.sentry.io/42',
      sentryDsn: 'https://def456@o1.ingest.sentry.io/42',
      url: 'https://hooks.slack.com/services/T1/B2/slack-secret',
      note: 'post to https://discord.com/api/webhooks/123/hook-secret failed',
      telegram: 'https://api.telegram.org/bot123456:tg-secret/sendMessage',
      plain: 'keep-me',
    });
    const text = JSON.stringify(fields);
    for (const secret of ['hook-secret', 'abc123', 'def456', 'slack-secret', 'tg-secret']) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain('keep-me');
    expect(scrubSecrets('webhook=https://example.com/hook-secret')).not.toContain('hook-secret');
    expect(scrubSecrets('{"dsn":"https://k@h/1"}')).not.toContain('https://k@h');
  });
});

describe('sec-ssrf 6: middleware baseline headers on all responses', () => {
  test('baseline applies outside the HTML-only branch, with Permissions-Policy + default-src', () => {
    const mw = read('src/middleware.ts');
    expect(mw).toContain('applyBaselineHeaders(response);');
    expect(mw).toContain("'Permissions-Policy'");
    expect(mw).toContain("default-src 'self'; script-src 'self' 'unsafe-inline'");
    expect(mw).toContain(`"default-src 'none'; sandbox"`);
    // Turnstile remains the only external origin in the HTML policy.
    const policy = mw.slice(mw.indexOf("default-src 'self'"), mw.indexOf('form-action'));
    expect(policy).not.toMatch(/https:\/\/(?!challenges\.cloudflare\.com)/);
    const api = read('server/index.ts');
    expect(api).toContain("set.headers['permissions-policy']");
    expect(api).toContain("set.headers['content-security-policy']");
  });
});

describe('sec-ssrf 7: DirectAdmin redirect + body cap', () => {
  const setup = () => {
    process.env.MICAHOST_DIRECTADMIN_URL = 'https://panel.example.com:2222';
    process.env.MICAHOST_DIRECTADMIN_USERNAME = 'admin';
    process.env.MICAHOST_DIRECTADMIN_LOGIN_KEY = 'login-key-secret';
  };
  const input = {
    serviceId: 'svc-1', customerEmail: 'a@example.com',
    domain: 'example.com', packageName: 'basic',
  };

  test('fetch refuses redirects with the Basic credential', async () => {
    setup();
    let seenInit: RequestInit | undefined;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      seenInit = init;
      return new Response(JSON.stringify({ error: '0' }), { status: 200 });
    }) as unknown as typeof fetch;
    const out = await createDirectAdminAccount(input);
    expect(out.domain).toBe('example.com');
    expect(seenInit?.redirect).toBe('error');
  });

  test('oversize reply body fails instead of buffering unbounded', async () => {
    setup();
    globalThis.fetch = (async () =>
      new Response('x'.repeat(300 * 1024), { status: 200 })) as unknown as typeof fetch;
    await expect(createDirectAdminAccount(input)).rejects.toThrow();
  });
});
