import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { readFileSync, rmSync } from 'node:fs';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Security round 5 (2026-12-30): domains/subdomains/SRV/DNS/custom
   domain/TLS/wake-proxy routing, new directions after hunt74/round4.
   Confirmed by reproduction before patching:
   1. Compound trust names (admin-panel, support-team, secure-login,
      sepay-vietqr, api2, app/web/dashboard) were claimable under the
      trusted game base; base == shop origin (or its parent) let a
      claim adopt/delete operator DNS records.
   2. An unmarked DNS record with the right content but proxied=true /
      TTL 86400 / no ownership comment was adopted as "exact": game
      traffic hit the Cloudflare HTTP proxy and release could not
      delete it, so the released address kept resolving at the old
      node/port. Cloudflare listByName never paginated, so record
      101+ (foreign/stale SRV) was invisible to reconcile.
   3. Custom domains could target the panel API/web ports (3001/4321),
      a neighbour tenant's published port on the shared host, or any
      port outside a NAT service's allocated range; lookalike
      micahost-* domains were claimable; legacy rows and future
      verified_at bypassed routable/SSL rechecks.
   4. TXT verification had no timeout (slow authoritative server held
      the request and the sequential reverify batch).
   5. Node wake config rejected a service's second hostname (legacy +
      claimed fqdn), panel wake hold adopted a re-resolved DIFFERENT
      service and never rechecked blocked state, panel resolver
      lacked the agent's :port handshake normalization, and the
      custom-domain SRV guide published the container port instead
      of the wake port (joins bypassed wake-on-join). */

const dbPath = join(tmpdir(), `micahost-sec-domain5-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
const DAY = 86_400_000;
const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
const ENV = {
  MICAHOST_GAME_DOMAIN: 'play.example.gg',
  MICAHOST_WAKE_MODE: 'node',
  MICAHOST_WAKE_NODE_PORT: '25565',
  MICAHOST_ORIGIN: 'https://panel.example.gg',
};

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let sub: typeof import('./shop/subdomain');
let dns: typeof import('./shop/dns-provider');
let domains: typeof import('./shop/domains');
let wakeProxy: typeof import('./shop/wake-proxy');
let agentWake: typeof import('../agent/wake-proxy');
let envValidation: typeof import('./env-validation');
let nodeId: string;
let accountSeq = 0;
const closers: Array<() => Promise<void>> = [];

function makeAccount(): number {
  accountSeq += 1;
  return Number(database().query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, 'test', 'customer', 0)",
  ).run(`sec5-${accountSeq}@example.test`).lastInsertRowid);
}

let serviceSeq = 0;
function seedService(accountId: number, opts: {
  panelType?: string; productName?: string; publishedPort?: number | null;
  natStart?: number | null; natEnd?: number | null; hostname?: string | null;
  sshPort?: number | null;
} = {}): string {
  serviceSeq += 1;
  const db = database();
  const now = Date.now();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  const panelType = opts.panelType ?? 'web';
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'sec5-product', ?, 'hosting', ?, 'SG', '1 vCPU', '2 GB', '10 GB', 1, 49000, 49000, 'active', ?)`)
    .run(orderId, accountId, opts.productName ?? 'Web Test', panelType, now);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, ip_address, infra_node_id, docker_container_id, published_host_port, nat_port_start, nat_port_end, hostname, ssh_port)
    VALUES (?, ?, ?, ?, 'hosting', ?, 'SG', '1 vCPU', '2 GB', '10 GB', 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(serviceId, orderId, accountId, opts.productName ?? 'Web Test', panelType,
      now, now + 30 * DAY, `45.67.89.${10 + serviceSeq}`, nodeId,
      panelType === 'game' ? `ctr-${serviceId.slice(0, 8)}` : null,
      opts.publishedPort ?? null, opts.natStart ?? null, opts.natEnd ?? null,
      opts.hostname ?? null, opts.sshPort ?? null);
  return serviceId;
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  sub = await import('./shop/subdomain');
  dns = await import('./shop/dns-provider');
  domains = await import('./shop/domains');
  wakeProxy = await import('./shop/wake-proxy');
  agentWake = await import('../agent/wake-proxy');
  envValidation = await import('./env-validation');
  const db = database();
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('sec5-product', 'hosting', 'web', 'Web Test', '1 vCPU', '2 GB', '10 GB', '-', 49000, '["SG"]', 0, 0, 0)`).run();
  nodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, nat_public_host, enabled, created_at, updated_at)
    VALUES (?, 'node-ip', 'mica-agent', 'https://node.example.gg', '45.67.89.10', 1, 0, 0)`).run(nodeId);
});

afterAll(async () => {
  for (const close of closers) await close();
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('round5 reserved compound names + dedicated-namespace base guard', () => {
  for (const bad of [
    'admin-panel', 'support-team', 'official-micahost', 'secure-login',
    'billing-support', 'sepay-vietqr', 'api2', 'ns3', 'node1', 'panel-2',
    'app', 'web', 'dashboard', 'portal', 'verify', 'my-micahost',
  ]) {
    const verdict = sub.validateSubdomainName(bad, 'play.example.gg');
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.code).toBe('reserved-name');
  }
  // Generic segments stay claimable.
  for (const ok of ['panel-smp', 'dns-off-smp', 'game-night', 'survival-smp']) {
    expect(sub.validateSubdomainName(ok, 'play.example.gg').ok).toBe(true);
  }
  expect(sub.gameDomain({
    MICAHOST_GAME_DOMAIN: 'micahost.space', MICAHOST_ORIGIN: 'https://micahost.space',
  })).toBeNull();
  expect(sub.gameDomain({
    MICAHOST_GAME_DOMAIN: 'example.com', MICAHOST_ORIGIN: 'https://panel.example.com',
  })).toBeNull();
  expect(sub.gameDomain({
    MICAHOST_GAME_DOMAIN: 'play.micahost.space', MICAHOST_ORIGIN: 'https://micahost.space',
  })).toBe('play.micahost.space');
  const prod = {
    NODE_ENV: 'production',
    MICAHOST_ORIGIN: 'https://micahost.space',
    MICAHOST_CONFIG_ENCRYPTION_KEY: '9f2c41a8b7e03d5f1a6c8e2b4d7093f5a1c6e8b2d4f7093a5c1e6b8d2f4a7093',
    MICAHOST_DB: '/opt/micahost/data/micahost.sqlite',
    MICAHOST_SESSION_SECRET: 'sec5-session-secret-value-0123456789abcdef',
    SEPAY_BANK_CODE: 'ICB', SEPAY_ACCOUNT_NUMBER: '123456789',
    SEPAY_WEBHOOK_TOKEN: 'sec5-sepay-webhook-token-0123456789',
    TURNSTILE_SITE_KEY: 'site', TURNSTILE_SECRET_KEY: 'secret',
    MICAHOST_SMTP_URL: 'smtps://user:pass@smtp.example.com:465',
    MICAHOST_EMAIL_FROM: 'Micahost <no-reply@micahost.space>',
    MICAHOST_WAKE_MODE: 'off',
  };
  const apex = envValidation.validateProductionEnv({ ...prod, MICAHOST_GAME_DOMAIN: 'micahost.space' });
  expect(apex.errors.some((e) => e.includes('MICAHOST_GAME_DOMAIN'))).toBe(true);
  const nested = envValidation.validateProductionEnv({ ...prod, MICAHOST_GAME_DOMAIN: 'play.micahost.space' });
  expect(nested.errors.some((e) => e.includes('MICAHOST_GAME_DOMAIN'))).toBe(false);
});

test('round5 custom domain: panel/wake ports, lookalike, cross-tenant, NAT range', () => {
  const owner = makeAccount();
  const other = makeAccount();
  const web = seedService(owner);
  seedService(other, { publishedPort: 32799 });
  for (const port of [3001, 4321, 8443, 9443]) {
    expect(() => domains.addServiceDomain({
      accountId: owner, serviceId: web, domain: `p${port}.khach.vn`, targetPort: port,
    })).toThrow(/không được phép/);
  }
  expect(domains.isBlockedDomainTargetPort(25565, { MICAHOST_WAKE_MODE: 'node' })).toBe(true);
  expect(domains.isBlockedDomainTargetPort(25566, {
    MICAHOST_WAKE_MODE: 'panel', MICAHOST_WAKE_PROXY_PORT: '25566',
  })).toBe(true);
  expect(() => domains.addServiceDomain({
    accountId: owner, serviceId: web, domain: 'micahost-login.com', targetPort: 80,
  })).toThrow(/dành riêng/);
  expect(() => domains.addServiceDomain({
    accountId: owner, serviceId: web, domain: 'steal.khach.vn', targetPort: 32799,
  })).toThrow(/dịch vụ khác/);
  const nat = seedService(owner, { natStart: 21000, natEnd: 21009 });
  expect(() => domains.addServiceDomain({
    accountId: owner, serviceId: nat, domain: 'nat-out.khach.vn', targetPort: 80,
  })).toThrow(/dải được cấp/);
  expect(domains.addServiceDomain({
    accountId: owner, serviceId: nat, domain: 'nat-in.khach.vn', targetPort: 21005,
  }).target_port).toBe(21005);
});

test('round5 legacy/future-verified rows never routable or SSL-activatable', async () => {
  const owner = makeAccount();
  const admin = makeAccount();
  const web = seedService(owner);
  const claim = domains.addServiceDomain({
    accountId: owner, serviceId: web, domain: 'legacy.khach.vn', targetPort: 8080,
  });
  await domains.verifyServiceDomain(
    { id: claim.id, accountId: owner }, async () => [[claim.verification_token!]],
  );
  const db = database();
  expect(domains.listRoutableServiceDomains().some((d) => d.id === claim.id)).toBe(true);
  // Future verified_at: not fresh forever.
  db.query('UPDATE service_domains SET verified_at = ? WHERE id = ?')
    .run(Date.now() + 365 * DAY, claim.id);
  expect(domains.listRoutableServiceDomains().some((d) => d.id === claim.id)).toBe(false);
  expect(() => domains.adminUpdateServiceDomainSsl({
    id: claim.id, sslStatus: 'active', adminId: admin, adminEmail: 'a@example.test',
  })).toThrow(/chưa xác minh|30 ngày/);
  // Legacy row retargeted at the panel API port.
  db.query('UPDATE service_domains SET verified_at = ?, target_port = 3001 WHERE id = ?')
    .run(Date.now(), claim.id);
  expect(domains.listRoutableServiceDomains().some((d) => d.id === claim.id)).toBe(false);
  expect(() => domains.adminUpdateServiceDomainSsl({
    id: claim.id, sslStatus: 'active', adminId: admin, adminEmail: 'a@example.test',
  })).toThrow(/dành riêng|không hợp lệ/);
  // Legacy wildcard domain row.
  db.query("UPDATE service_domains SET target_port = 8080, domain = '*.khach.vn' WHERE id = ?")
    .run(claim.id);
  expect(domains.listRoutableServiceDomains().some((d) => d.id === claim.id)).toBe(false);
});

test('round5 TXT verify timeout is transient; reverify batch is concurrent', async () => {
  const owner = makeAccount();
  const web = seedService(owner);
  const claim = domains.addServiceDomain({
    accountId: owner, serviceId: web, domain: 'slow.khach.vn', targetPort: 8080,
  });
  await domains.verifyServiceDomain(
    { id: claim.id, accountId: owner }, async () => [[claim.verification_token!]],
  );
  const db = database();
  db.query('UPDATE service_domains SET verified_at = ? WHERE id = ?')
    .run(Date.now() - 31 * DAY, claim.id);
  const started = Date.now();
  await expect(domains.verifyServiceDomain(
    { id: claim.id, accountId: owner },
    () => new Promise<string[][]>(() => {}), // authoritative never answers
    Date.now(),
    { timeoutMs: 50 },
  )).rejects.toThrow(/lỗi tạm thời/);
  expect(Date.now() - started).toBeLessThan(2_000);
  expect(db.query<{ verification_status: string }, [string]>(
    'SELECT verification_status FROM service_domains WHERE id = ?',
  ).get(claim.id)!.verification_status).toBe('verified');

  // Four stale domains, 250ms resolver each: concurrent batch << 1s.
  const tokens = new Map<string, string>();
  for (let i = 0; i < 4; i += 1) {
    const svc = seedService(owner);
    const c = domains.addServiceDomain({
      accountId: owner, serviceId: svc, domain: `batch${i}.khach.vn`, targetPort: 8080,
    });
    await domains.verifyServiceDomain(
      { id: c.id, accountId: owner }, async () => [[c.verification_token!]],
    );
    db.query('UPDATE service_domains SET verified_at = ?, updated_at = ? WHERE id = ?')
      .run(Date.now() - 31 * DAY, Date.now() - 31 * DAY, c.id);
    tokens.set(`_micahost-verify.batch${i}.khach.vn`, c.verification_token!);
  }
  const batchStarted = Date.now();
  const downgraded = await domains.reverifyStaleServiceDomains(
    Date.now(),
    async (hostname) => {
      await new Promise((r) => setTimeout(r, 250));
      const token = tokens.get(hostname);
      return token ? [[token]] : [['wrong']];
    },
    4,
  );
  expect(downgraded).toBe(0);
  expect(Date.now() - batchStarted).toBeLessThan(800);
});

test('round5 adopted DNS record is stamped (comment/TTL/proxied) and deleted on release', async () => {
  const owner = makeAccount();
  const game = seedService(owner, {
    panelType: 'game', productName: 'Minecraft Paper', publishedPort: 32768,
  });
  sub.claimGameSubdomain({ serviceId: game, accountId: owner, name: 'adopt5-smp' }, { env: ENV });
  const provider = new dns.MockDnsProvider();
  provider.seed({
    type: 'A', name: 'adopt5-smp.play.example.gg', content: '45.67.89.10',
    ttl: 86400, comment: '', proxied: true,
  });
  provider.seed({
    type: 'SRV', name: '_minecraft._tcp.adopt5-smp.play.example.gg', content: '',
    srv: { priority: 0, weight: 5, port: 25565, target: 'adopt5-smp.play.example.gg' },
    ttl: 86400, comment: '', proxied: false,
  });
  const view = await sub.syncGameSubdomainForService(game, { env: ENV, provider });
  expect(view.syncStatus).toBe('synced');
  // SRV/wake port surfaced for the custom-domain guide (not 32768).
  expect(view.srvPort).toBe(25565);
  for (const record of provider.records.values()) {
    expect(record.comment).toBe(`micahost-game-subdomain service=${game}`);
    expect(record.ttl).toBe(300);
    expect(record.proxied).toBe(false);
  }
  sub.releaseGameSubdomain({ serviceId: game, accountId: owner, reason: 'released' }, { env: ENV });
  await sub.runSubdomainSyncTick({ env: ENV, provider });
  expect(provider.records.size).toBe(0);
});

test('round5 Cloudflare pagination fail-closed + upsert response mismatch', async () => {
  let requests = 0;
  const paged = new dns.CloudflareDnsProvider({
    zoneId: 'a'.repeat(32), token: 'x'.repeat(30),
    fetchFn: (async (url: string) => {
      requests += 1;
      const page = Number(new URL(url).searchParams.get('page') ?? 1);
      return Response.json({
        success: true,
        result: [{ id: `r${page}`, type: 'A', name: 'smp.play.example.gg', content: '45.67.89.10', ttl: 300, comment: '', proxied: false }],
        result_info: { page, per_page: 100, total_pages: 3, total_count: 250 },
      });
    }) as unknown as typeof fetch,
  });
  expect((await paged.listByName('smp.play.example.gg')).length).toBe(3);
  expect(requests).toBe(3);

  const huge = new dns.CloudflareDnsProvider({
    zoneId: 'a'.repeat(32), token: 'x'.repeat(30),
    fetchFn: (async () => Response.json({
      success: true, result: [],
      result_info: { page: 1, per_page: 100, total_pages: 99, total_count: 9900 },
    })) as unknown as typeof fetch,
  });
  await expect(huge.listByName('smp.play.example.gg')).rejects.toThrow(/một phần/);

  const lying = new dns.CloudflareDnsProvider({
    zoneId: 'a'.repeat(32), token: 'x'.repeat(30),
    fetchFn: (async () => Response.json({
      success: true,
      result: { id: 'victim', type: 'A', name: 'other.play.example.gg', content: '45.67.89.10', ttl: 300 },
    })) as unknown as typeof fetch,
  });
  await expect(lying.upsert({
    type: 'A', name: 'smp.play.example.gg', content: '45.67.89.10',
    ttl: 300, comment: 'micahost-game-subdomain service=x',
  })).rejects.toThrow(/không khớp/);
});

test('round5 agent accepts legacy+claimed hostnames for one service, rejects conflicts', () => {
  const base = {
    version: 1, nodeId: 'node-1',
    panelCallbackUrl: 'https://panel.example.test/api/agent/wake',
    listenPort: 25565,
  };
  const svc = {
    serviceId: 'svc-1', backendHost: '127.0.0.1', backendPort: 32768,
    state: 'sleeping', productName: 'SMP', motd: 'ngủ',
  };
  const ok = agentWake.normalizeWakeConfigWithReport({
    ...base,
    services: [
      { ...svc, hostname: 'legacy.example.test' },
      { ...svc, hostname: 'smp.play.example.test' },
    ],
  });
  expect(ok.config.services.map((s) => s.hostname).sort())
    .toEqual(['legacy.example.test', 'smp.play.example.test']);
  expect(ok.rejected).toEqual([]);
  const conflict = agentWake.normalizeWakeConfigWithReport({
    ...base,
    services: [
      { ...svc, hostname: 'legacy.example.test' },
      { ...svc, hostname: 'smp.play.example.test', backendPort: 32769 },
    ],
  });
  expect(conflict.config.services.length).toBe(1);
  expect(conflict.rejected.length).toBe(1);
});

/* ---- panel wake proxy hold ---- */

function handshakePacket(address: string, nextState: number): Buffer {
  const port = Buffer.alloc(2);
  port.writeUInt16BE(25565);
  return wakeProxy.encodePacket(0x00, Buffer.concat([
    wakeProxy.encodeVarInt(767), wakeProxy.encodeMcString(address), port,
    wakeProxy.encodeVarInt(nextState),
  ]));
}

async function mockBackend(): Promise<{ server: Server; port: number; received: Buffer[] }> {
  const received: Buffer[] = [];
  const server = createServer((socket) => {
    socket.on('data', (chunk: Buffer) => { received.push(chunk); socket.write(chunk); });
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  closers.push(() => new Promise<void>((done) => server.close(() => done())));
  return { server, port, received };
}

function loginAndRead(port: number, address: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const socket: Socket = connect(port, '127.0.0.1');
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => { socket.destroy(); resolve(buf); }, 4_000);
    socket.once('connect', () => socket.write(handshakePacket(address, 2)));
    socket.on('data', (chunk: Buffer) => { buf = Buffer.concat([buf, chunk]); });
    socket.on('close', () => { clearTimeout(timer); resolve(buf); });
    socket.on('error', reject);
  });
}

test('round5 panel wake hold never adopts a different service or blocked state', async () => {
  const backend = await mockBackend();
  // Re-resolve flips to another tenant's service/backend mid-hold.
  let resolves = 0;
  const proxy1 = await wakeProxy.startWakeProxy({
    port: 0,
    resolve: () => {
      resolves += 1;
      return resolves === 1
        ? { serviceId: 'svc-1', productName: 'A', backendHost: '127.0.0.1', backendPort: null }
        : { serviceId: 'svc-2', productName: 'B', backendHost: '127.0.0.1', backendPort: backend.port };
    },
    getState: () => 'awake',
    wake: async () => ({ accepted: true, reason: null }),
    holdTimeoutMs: 900, pollMs: 25, handshakeTimeoutMs: 2_000,
  });
  closers.push(proxy1.close);
  await loginAndRead(proxy1.port, 'smp.play.example.gg');
  expect(backend.received.length).toBe(0);

  // State flips to blocked before splice.
  let stateCalls = 0;
  const proxy2 = await wakeProxy.startWakeProxy({
    port: 0,
    resolve: () => ({
      serviceId: 'svc-1', productName: 'A', backendHost: '127.0.0.1', backendPort: backend.port,
    }),
    getState: () => { stateCalls += 1; return stateCalls === 1 ? 'awake' : 'blocked'; },
    wake: async () => ({ accepted: true, reason: null }),
    holdTimeoutMs: 2_000, pollMs: 25, handshakeTimeoutMs: 2_000,
  });
  closers.push(proxy2.close);
  const reply = await loginAndRead(proxy2.port, 'smp.play.example.gg');
  expect(reply.toString('utf8')).toContain('không khả dụng');
  expect(backend.received.length).toBe(0);
});

test('round5 panel resolver normalization parity (:port, case, trailing dot)', async () => {
  const owner = makeAccount();
  const game = seedService(owner, {
    panelType: 'game', productName: 'Minecraft Paper', publishedPort: 32770,
    hostname: 'legacy5.example.gg',
  });
  expect(wakeProxy.normalizeWakeHostname('SMP.Play.Example.GG.:25565'))
    .toBe('smp.play.example.gg');
  const target = await wakeProxy.resolveWakeTargetByHostname('Legacy5.Example.GG:25565');
  expect(target?.serviceId).toBe(game);
});

test('round5 wake callback route caps chunked body at 16KiB', async () => {
  const route = await import('../src/pages/api/agent/wake');
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('x'.repeat(20_000)));
      controller.close();
    },
  });
  const request = new Request('https://panel.example.gg/api/agent/wake', {
    method: 'POST', body: stream,
    // @ts-expect-error duplex required for stream bodies
    duplex: 'half',
  });
  const response = await route.POST({ request } as never);
  expect(response.status).toBe(413);
  // Guide publishes the SRV/wake port, not the allocation port.
  expect(read('src/components/GameSubdomainCard.astro')).toContain('v.srvPort');
});
