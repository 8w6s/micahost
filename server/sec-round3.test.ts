import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

setDefaultTimeout(30_000);
const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

/* Security round 3: API routes / middleware / headers / SSRF /
   URL-fetching / webhook routing, new directions only. */

const dbPath = join(tmpdir(), `micahost-sec-round3-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;

let accounts: typeof import('./accounts');
let shop: typeof import('./shop');
let proxmox: typeof import('./proxmox');
let agent: typeof import('./mica-agent');
let ipRanges: typeof import('./ip-ranges');
let rateLimit: typeof import('./rate-limit');
let ovhcloud: typeof import('./ovhcloud');
let fullAdminId = 0;

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  accounts = await import('./accounts');
  accounts.closeDatabase();
  const db = accounts.database();
  fullAdminId = Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, 'test', 'admin', 0)",
  ).run(`full-${crypto.randomUUID()}@example.test`).lastInsertRowid);
  shop = await import('./shop');
  proxmox = await import('./proxmox');
  agent = await import('./mica-agent');
  ipRanges = await import('./ip-ranges');
  rateLimit = await import('./rate-limit');
  ovhcloud = await import('./ovhcloud');
});

afterAll(() => {
  accounts.closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

describe('round3 1: plain-http infra endpoint guard (f[cd] DNS-name bypass)', () => {
  const publicHttp = [
    'http://fc.evil.example:8443',
    'http://fd123.example.com',
    'http://fda.example.com:9000',
    'http://fc-node.public.example:9710',
    'http://public.example.com',
    'http://100.64.1.5:9710', // CGNAT is not a trusted LAN here
    'http://[fe80::1]:9710', // link-local = metadata territory
    'http://[2001:db8::1]:9710',
  ];
  for (const endpoint of publicHttp) {
    test(`rejects cleartext bearer to ${endpoint}`, () => {
      expect(() => shop.validateInfraEndpoint('mica-agent', endpoint)).toThrow();
      expect(() => shop.validateInfraEndpoint('docker', endpoint)).toThrow();
      expect(() => agent.validateAgentEndpoint(endpoint)).toThrow();
    });
  }
  test('private / loopback / ULA / internal-name http still allowed', () => {
    for (const endpoint of [
      'http://192.168.1.10:9710',
      'http://10.0.0.5:9710',
      'http://172.16.0.9:9710',
      'http://127.0.0.1:9710',
      'http://[::1]:9710',
      'http://[fd00::1]:9710',
      'http://[fc12:3456::1]:9710',
      'http://node.local:9710',
      'http://node.internal:9710',
      'http://node.home.arpa:9710',
      'http://localhost:9710',
    ]) {
      shop.validateInfraEndpoint('mica-agent', endpoint);
      expect(agent.validateAgentEndpoint(endpoint)).toBe(endpoint);
    }
    // https to a public name stays fine.
    shop.validateInfraEndpoint('mica-agent', 'https://fc.evil.example:8443');
  });
  test('isPlainHttpPrivateHost judges ULA on bytes, not name prefix', () => {
    expect(ipRanges.isPlainHttpPrivateHost('fd00::1')).toBe(true);
    expect(ipRanges.isPlainHttpPrivateHost('fd123.example.com')).toBe(false);
    expect(ipRanges.isPlainHttpPrivateHost('fe80::1')).toBe(false);
    expect(ipRanges.isPlainHttpPrivateHost('169.254.169.254')).toBe(false);
  });
  test('docker fetch re-validates the endpoint before sending the token', () => {
    const src = read('server/docker.ts');
    expect(src).toContain('isPlainHttpPrivateHost(host)');
    expect(src).toContain('isMetadataOrLinkLocalHost(host)');
  });
});

describe('round3 2: Proxmox config host guard spellings', () => {
  const secret = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const bad = [
    'https://localhost.:8006',
    'https://foo.localhost:8006',
    'https://metadata.google.internal.:8006',
    'https://[::ffff:169.254.169.254]:8006',
    'https://[::ffff:a9fe:a9fe]:8006',
    'https://0.0.0.0:8006',
    'https://127.0.0.2:8006',
    'https://[fd00:ec2::254]:8006',
  ];
  for (const url of bad) {
    test(`rejects ${url}`, () => {
      expect(() => proxmox.saveProxmoxPanelSettings({
        url, tokenId: 'root@pam!panel', tokenSecret: secret, actorId: fullAdminId,
      })).toThrow();
    });
  }
  test('LAN and fe8-prefixed public DNS names still save', () => {
    const saved = proxmox.saveProxmoxPanelSettings({
      url: 'https://192.168.1.10:8006', tokenId: 'root@pam!panel',
      tokenSecret: secret, actorId: fullAdminId,
    });
    expect(saved.url).toBe('https://192.168.1.10:8006');
    const saved2 = proxmox.saveProxmoxPanelSettings({
      url: 'https://fe8.example.com:8006', tokenId: 'root@pam!panel',
      tokenSecret: secret, actorId: fullAdminId,
    });
    expect(saved2.url).toBe('https://fe8.example.com:8006');
  });
  test('isLoopbackHost covers mapped/trailing-dot spellings', () => {
    expect(ipRanges.isLoopbackHost('localhost.')).toBe(true);
    expect(ipRanges.isLoopbackHost('::ffff:127.0.0.1')).toBe(true);
    expect(ipRanges.isLoopbackHost('192.168.1.1')).toBe(false);
  });
});

describe('round3 3: RateLimiter long-key memory bound', () => {
  test('long keys hash to one bucket identity; limits still apply', () => {
    const limiter = new rateLimit.RateLimiter();
    const longKey = `panel:1:svc:${'A'.repeat(8000)}`;
    const now = 3_000_000;
    expect(limiter.allow(longKey, 2, 60_000, now)).toBe(true);
    expect(limiter.allow(longKey, 2, 60_000, now)).toBe(true);
    expect(limiter.allow(longKey, 2, 60_000, now)).toBe(false);
    expect(limiter.exhausted(longKey, 2, now)).toBe(true);
    // A different long key is a different bucket.
    expect(limiter.allow(`${longKey}B`, 2, 60_000, now)).toBe(true);
    limiter.clear(longKey);
    expect(limiter.allow(longKey, 2, 60_000, now)).toBe(true);
    // record() path normalizes the same way.
    limiter.record(longKey, 60_000, now);
    expect(limiter.exhausted(longKey, 2, now)).toBe(true);
  });
});

describe('round3 4: prototype-key lookups + plain-object JSON bodies', () => {
  test('recipes/sessions shared maps use hasOwn', () => {
    for (const rel of ['src/pages/api/recipes/_shared.ts', 'src/pages/api/sessions/_shared.ts']) {
      const src = read(rel);
      expect(src).toContain('Object.hasOwn(limits, action)');
      expect(src).toContain('Object.hasOwn(ERROR_MESSAGES, message)');
    }
  });
  test('admin section permission map cannot inherit bit 0 via toString', () => {
    const src = read('src/pages/admin/[...section].astro');
    expect(src).toContain('Object.hasOwn(sectionPermissionMap, sectionRoot)');
  });
  test('recipes POST/PATCH reject non-object JSON as 400, not 500', () => {
    for (const rel of ['src/pages/api/recipes/index.ts', 'src/pages/api/recipes/[id]/index.ts']) {
      const src = read(rel);
      expect(src).toContain("typeof parsed !== 'object' || Array.isArray(parsed)");
    }
  });
  test('OVH endpoint key cannot be __proto__/constructor via `in`', () => {
    const src = read('server/ovhcloud.ts');
    expect(src).not.toContain('endpoint in OVH_ENDPOINTS');
    expect(src).toContain('Object.hasOwn(OVH_ENDPOINTS');
  });
});

describe('round3 5: OVH signed fetch redirect + body cap', () => {
  test('readOvhBodyCapped enforces the cap', async () => {
    const ok = new Response('x'.repeat(100));
    expect(await ovhcloud.readOvhBodyCapped(ok, 200)).toHaveLength(100);
    const big = new Response('x'.repeat(5000));
    await expect(ovhcloud.readOvhBodyCapped(big, 1024)).rejects.toThrow('too large');
  });
  test('every OVH fetch refuses redirects (X-Ovh-* headers survive 30x)', () => {
    for (const rel of ['server/ovhcloud.ts', 'server/ovh/client.ts']) {
      const src = read(rel);
      const fetches = src.match(/fetch\(|fetchFn\(/g) ?? [];
      const redirects = src.match(/redirect: 'error'/g) ?? [];
      expect(redirects.length).toBeGreaterThanOrEqual(fetches.length);
    }
  });
});

describe('round3 6: Caddy log redaction + catalog cache header', () => {
  test('both Caddyfiles redact legacy join codes, coupon query, credential headers', () => {
    for (const rel of ['deploy/docker/Caddyfile', 'deploy/oracle/Caddyfile']) {
      const src = read(rel);
      expect(src).toContain('/sessions/join/');
      expect(src).toContain('state|coupon');
      for (const hdr of ['X-Metrics-Token', 'X-Nowpayments-Sig', 'Paypal-Transmission-Sig']) {
        expect(src).toContain(`request>headers>${hdr} delete`);
      }
    }
  });
  test('API catalog answers no-store', () => {
    const src = read('server/index.ts');
    const catalog = src.slice(src.indexOf("'/api/catalog'"));
    expect(catalog.slice(0, 900)).toContain("'cache-control'] = 'no-store'");
  });
});
