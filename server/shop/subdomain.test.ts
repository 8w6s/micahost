import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-subdomain-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;

let database: typeof import('../accounts').database;
let closeDatabase: typeof import('../accounts').closeDatabase;
let sub: typeof import('./subdomain');
let dns: typeof import('./dns-provider');
let wakeNode: typeof import('./wake-node');
let wakeProxy: typeof import('./wake-proxy');
let nodeId: string;
let hostnameNodeId: string;
let accountSeq = 0;

const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);
const HOUR = 3_600_000;
const DAY = 86_400_000;
const ENV = {
  MICAHOST_GAME_DOMAIN: 'play.example.gg',
  MICAHOST_WAKE_MODE: 'node',
  MICAHOST_WAKE_NODE_PORT: '25565',
  MICAHOST_ORIGIN: 'https://panel.example.gg',
};

function makeAccount(): number {
  accountSeq += 1;
  return Number(database().query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, 'test', 'customer', 100000)",
  ).run(`sub-${accountSeq}@example.test`).lastInsertRowid);
}

function insertService(accountId: number, opts: {
  productName?: string;
  panelType?: string;
  status?: string;
  publishedPort?: number | null;
  node?: string;
  hostname?: string | null;
  dockerImage?: string | null;
} = {}): string {
  const db = database();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'sub-test', ?, 'hosting', ?, 'SG', '2 vCPU', '4 GB', '20 GB', 1, 72000, 72000, 'active', ?)`)
    .run(orderId, accountId, opts.productName ?? 'Minecraft Paper', opts.panelType ?? 'game', T0);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, docker_container_id, infra_node_id, hostname, published_host_port, docker_image)
    VALUES (?, ?, ?, ?, 'hosting', ?, 'SG', '2 vCPU', '4 GB', '20 GB', ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(serviceId, orderId, accountId, opts.productName ?? 'Minecraft Paper',
      opts.panelType ?? 'game', opts.status ?? 'active', T0, T0 + 30 * DAY,
      `ctr-${serviceId.slice(0, 8)}`, opts.node ?? nodeId,
      opts.hostname === undefined ? `svc-${serviceId.slice(0, 8)}.micahost.local` : opts.hostname,
      opts.publishedPort === undefined ? 32768 : opts.publishedPort,
      opts.dockerImage ?? null);
  return serviceId;
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('../accounts'));
  sub = await import('./subdomain');
  dns = await import('./dns-provider');
  wakeNode = await import('./wake-node');
  wakeProxy = await import('./wake-proxy');
  const db = database();
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('sub-test', 'hosting', 'game', 'Minecraft Paper', '-', '-', '-', '-', 72000, '[]', 0, 0, 0)`).run();
  nodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, nat_public_host, enabled, created_at, updated_at)
    VALUES (?, 'node-ip', 'mica-agent', 'https://node.example.gg', '45.67.89.10', 1, 0, 0)`).run(nodeId);
  hostnameNodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, nat_public_host, enabled, created_at, updated_at)
    VALUES (?, 'node-host', 'mica-agent', 'https://node2.example.gg', 'sg1.nodes.example.gg', 1, 0, 0)`).run(hostnameNodeId);
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('name validation: label rules, reserved, profanity-lite, paste fqdn', () => {
  const ok = (name: string) => sub.validateSubdomainName(name, 'play.example.gg');
  expect(ok('smp-cua-toi')).toEqual({ ok: true, name: 'smp-cua-toi' });
  expect(ok('  Survival-SMP.play.example.gg ')).toEqual({ ok: true, name: 'survival-smp' });
  expect(ok('abc123').ok).toBe(true);
  expect(ok('class-smp').ok).toBe(true); // innocent substring stays claimable
  expect(ok('shiitake-farm').ok).toBe(true);
  for (const bad of ['ab', 'a'.repeat(33), '-abc', 'abc-', 'a--b', 'a_b', 'a.b', '12345', 'xn--abc', 'tên-server', '']) {
    const verdict = ok(bad);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.code).toBe('invalid-name');
  }
  for (const reserved of ['www', 'api', 'panel', 'minecraft', 'micahost', 'micahost-vn', 'support', 'play']) {
    const verdict = ok(reserved);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.code).toBe('reserved-name');
  }
  for (const blocked of ['fuck-smp', 'sh1t-server', 'dit-me', 'pornhub-smp', 'dcm-team']) {
    const verdict = ok(blocked);
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) expect(verdict.code).toBe('blocked-name');
  }
});

test('gameDomain: feature off when unset or not a public domain', () => {
  expect(sub.gameDomain({})).toBeNull();
  expect(sub.gameDomain({ MICAHOST_GAME_DOMAIN: '' })).toBeNull();
  expect(sub.gameDomain({ MICAHOST_GAME_DOMAIN: 'play.micahost.local' })).toBeNull();
  expect(sub.gameDomain({ MICAHOST_GAME_DOMAIN: 'localhost' })).toBeNull();
  expect(sub.gameDomain({ MICAHOST_GAME_DOMAIN: '1.2.3.4' })).toBeNull();
  expect(sub.gameDomain({ MICAHOST_GAME_DOMAIN: '*.Play.Example.GG.' })).toBe('play.example.gg');
  expect(sub.subdomainFeatureEnabled(ENV)).toBe(true);
});

test('claim: feature-off, ownership, eligibility, one per service', () => {
  const accountId = makeAccount();
  const otherId = makeAccount();
  const serviceId = insertService(accountId);
  expect(() => sub.claimGameSubdomain(
    { serviceId, accountId, name: 'alpha-smp' }, { env: {}, now: T0 },
  )).toThrow(/chưa được bật/);
  expect(() => sub.claimGameSubdomain(
    { serviceId, accountId: otherId, name: 'alpha-smp' }, { env: ENV, now: T0 },
  )).toThrow(/tài khoản khác/);
  const codeService = insertService(accountId, { panelType: 'code', productName: 'Discord Bot' });
  expect(() => sub.claimGameSubdomain(
    { serviceId: codeService, accountId, name: 'alpha-smp' }, { env: ENV, now: T0 },
  )).toThrow(/chỉ dành cho máy chủ game/);
  const suspended = insertService(accountId, { status: 'suspended' });
  expect(() => sub.claimGameSubdomain(
    { serviceId: suspended, accountId, name: 'alpha-smp' }, { env: ENV, now: T0 },
  )).toThrow(/đang hoạt động/);

  const view = sub.claimGameSubdomain(
    { serviceId, accountId, name: 'Alpha-SMP' }, { env: ENV, now: T0 },
  );
  expect(view.fqdn).toBe('alpha-smp.play.example.gg');
  expect(view.syncStatus).toBe('pending');
  expect(view.minecraft).toBe(true);
  expect(() => sub.claimGameSubdomain(
    { serviceId, accountId, name: 'beta-smp' }, { env: ENV, now: T0 },
  )).toThrow(/đã có subdomain/);
  const audit = database().query<{ n: number }, [string]>(
    "SELECT COUNT(*) AS n FROM admin_audit_logs WHERE target_type = 'game-subdomain' AND target_id = ?",
  ).get('alpha-smp.play.example.gg');
  expect(audit?.n).toBe(1);
});

test('uniqueness: second claim of same name loses; availability probe agrees', () => {
  const a = makeAccount();
  const b = makeAccount();
  const svcA = insertService(a);
  const svcB = insertService(b);
  sub.claimGameSubdomain({ serviceId: svcA, accountId: a, name: 'gamma-smp' }, { env: ENV, now: T0 });
  expect(() => sub.claimGameSubdomain(
    { serviceId: svcB, accountId: b, name: 'gamma-smp' }, { env: ENV, now: T0 },
  )).toThrow(/đã có người dùng/);
  const check = sub.checkSubdomainAvailability(
    { accountId: b, serviceId: svcB, name: 'gamma-smp' }, { env: ENV, now: T0 },
  );
  expect(check.available).toBe(false);
  const free = sub.checkSubdomainAvailability(
    { accountId: b, serviceId: svcB, name: 'delta-smp' }, { env: ENV, now: T0 },
  );
  expect(free).toEqual({ available: true, name: 'delta-smp', fqdn: 'delta-smp.play.example.gg', reason: null });
  /* DB-level race backstop: a direct duplicate insert is rejected. */
  expect(() => database().query(`INSERT INTO game_subdomains
    (id, service_id, account_id, name, fqdn, base_domain, claimed_at, created_at, updated_at)
    VALUES (?, ?, ?, 'gamma-smp', 'gamma-smp.play.example.gg', 'play.example.gg', ?, ?, ?)`)
    .run(crypto.randomUUID(), svcB, b, T0, T0, T0)).toThrow(/UNIQUE/);
});

test('mock sync: Minecraft A + SRV to wake port; rename cleans old; release deletes', async () => {
  const accountId = makeAccount();
  const serviceId = insertService(accountId, { publishedPort: 32770 });
  const provider = new dns.MockDnsProvider();
  sub.claimGameSubdomain({ serviceId, accountId, name: 'epsilon-smp' }, { env: ENV, now: T0 });
  const view = await sub.syncGameSubdomainForService(serviceId, { env: ENV, now: T0, provider });
  expect(view.syncStatus).toBe('synced');
  expect(view.address).toBe('epsilon-smp.play.example.gg');
  const records = [...provider.records.values()];
  expect(records).toHaveLength(2);
  const a = records.find((r) => r.type === 'A');
  expect(a).toMatchObject({ name: 'epsilon-smp.play.example.gg', content: '45.67.89.10' });
  const srv = records.find((r) => r.type === 'SRV');
  expect(srv?.name).toBe('_minecraft._tcp.epsilon-smp.play.example.gg');
  expect(srv?.srv).toEqual({ priority: 0, weight: 5, port: 25565, target: 'epsilon-smp.play.example.gg' });
  expect(a?.comment).toContain('micahost-game-subdomain');

  /* Idempotent re-sync: no duplicates. */
  await sub.syncGameSubdomainForService(serviceId, { env: ENV, now: T0 + HOUR, provider });
  expect(provider.records.size).toBe(2);

  sub.renameGameSubdomain({ serviceId, accountId, name: 'zeta-smp' }, { env: ENV, now: T0 + HOUR });
  const renamed = await sub.syncGameSubdomainForService(serviceId, { env: ENV, now: T0 + HOUR, provider });
  expect(renamed.fqdn).toBe('zeta-smp.play.example.gg');
  expect([...provider.records.values()].every((r) => r.name.includes('zeta-smp'))).toBe(true);
  expect(provider.records.size).toBe(2);

  expect(sub.releaseGameSubdomain(
    { serviceId, accountId, reason: 'released' }, { env: ENV, now: T0 + 2 * HOUR },
  )).toBe(true);
  const after = await sub.syncGameSubdomainForService(serviceId, { env: ENV, now: T0 + 2 * HOUR, provider });
  expect(after.fqdn).toBeNull();
  expect(provider.records.size).toBe(0);
});

test('rename cooldown 24h; old name held for others, owner may reclaim after cooldown', () => {
  const a = makeAccount();
  const b = makeAccount();
  const svcA = insertService(a);
  const svcB = insertService(b);
  sub.claimGameSubdomain({ serviceId: svcA, accountId: a, name: 'eta-smp' }, { env: ENV, now: T0 });
  sub.renameGameSubdomain({ serviceId: svcA, accountId: a, name: 'theta-smp' }, { env: ENV, now: T0 + HOUR });
  expect(() => sub.renameGameSubdomain(
    { serviceId: svcA, accountId: a, name: 'iota-smp' }, { env: ENV, now: T0 + 2 * HOUR },
  )).toThrow(/24 giờ/);
  expect(() => sub.claimGameSubdomain(
    { serviceId: svcB, accountId: b, name: 'eta-smp' }, { env: ENV, now: T0 + 2 * HOUR },
  )).toThrow(/giữ chỗ/);
  /* Owner renames back to the held name once cooldown passes. */
  const back = sub.renameGameSubdomain(
    { serviceId: svcA, accountId: a, name: 'eta-smp' }, { env: ENV, now: T0 + 26 * HOUR },
  );
  expect(back.fqdn).toBe('eta-smp.play.example.gg');
});

test('release grace: others blocked 14 days, owner reclaims, then name frees', async () => {
  const a = makeAccount();
  const b = makeAccount();
  const svcA = insertService(a);
  const svcB = insertService(b);
  const provider = new dns.MockDnsProvider();
  sub.claimGameSubdomain({ serviceId: svcA, accountId: a, name: 'kappa-smp' }, { env: ENV, now: T0 });
  await sub.syncGameSubdomainForService(svcA, { env: ENV, now: T0, provider });
  sub.releaseGameSubdomain({ serviceId: svcA, accountId: a, reason: 'released' }, { env: ENV, now: T0 + HOUR });
  await sub.syncGameSubdomainForService(svcA, { env: ENV, now: T0 + HOUR, provider });
  expect(() => sub.claimGameSubdomain(
    { serviceId: svcB, accountId: b, name: 'kappa-smp' }, { env: ENV, now: T0 + DAY },
  )).toThrow(/giữ chỗ/);
  /* Same account, new service: reclaim inside grace. */
  const svcA2 = insertService(a);
  const reclaimed = sub.claimGameSubdomain(
    { serviceId: svcA2, accountId: a, name: 'kappa-smp' }, { env: ENV, now: T0 + DAY },
  );
  expect(reclaimed.fqdn).toBe('kappa-smp.play.example.gg');
  sub.releaseGameSubdomain({ serviceId: svcA2, accountId: a, reason: 'released' }, { env: ENV, now: T0 + DAY });
  /* After grace expires the name is free for anyone. */
  const freed = sub.claimGameSubdomain(
    { serviceId: svcB, accountId: b, name: 'kappa-smp' },
    { env: ENV, now: T0 + DAY + sub.SUBDOMAIN_GRACE_MS + HOUR },
  );
  expect(freed.fqdn).toBe('kappa-smp.play.example.gg');
});

test('termination releases + tick safety net releases orphans and syncs deletes', async () => {
  const a = makeAccount();
  const svc = insertService(a);
  const provider = new dns.MockDnsProvider();
  sub.claimGameSubdomain({ serviceId: svc, accountId: a, name: 'lambda-smp' }, { env: ENV, now: T0 });
  await sub.syncGameSubdomainForService(svc, { env: ENV, now: T0, provider });
  expect(provider.records.size).toBe(2);
  expect(sub.releaseSubdomainForTerminatedService(svc, T0 + HOUR)).toBe(true);
  const summary = await sub.runSubdomainSyncTick({ env: ENV, now: T0 + HOUR, provider });
  expect(summary.failed).toBe(0);
  /* Tick also reconciles other tests' pending rows into this mock;
     assert only this service's records are gone. */
  expect([...provider.records.values()].some((r) => r.name.includes('lambda-smp'))).toBe(false);
  expect(sub.getGameSubdomain(svc, ENV, T0 + HOUR).fqdn).toBeNull();

  /* Orphan: service terminated without the hook (direct status flip). */
  const svc2 = insertService(a);
  sub.claimGameSubdomain({ serviceId: svc2, accountId: a, name: 'mu-smp' }, { env: ENV, now: T0 });
  await sub.syncGameSubdomainForService(svc2, { env: ENV, now: T0, provider });
  database().query("UPDATE services SET status = 'terminated' WHERE id = ?").run(svc2);
  const tick = await sub.runSubdomainSyncTick({ env: ENV, now: T0 + HOUR, provider });
  expect(tick.released).toBe(1);
  expect([...provider.records.values()].some((r) => r.name.includes('mu-smp'))).toBe(false);
});

test('targets: non-Minecraft A only, wake-off SRV port, panel mode, hostname node, IPv6', async () => {
  const a = makeAccount();
  const provider = new dns.MockDnsProvider();

  const terraria = insertService(a, { productName: 'Terraria Server', publishedPort: 32771 });
  sub.claimGameSubdomain({ serviceId: terraria, accountId: a, name: 'terra-world' }, { env: ENV, now: T0 });
  const terraView = await sub.syncGameSubdomainForService(terraria, { env: ENV, now: T0, provider });
  expect(terraView.minecraft).toBe(false);
  expect(terraView.address).toBe('terra-world.play.example.gg:32771');
  expect([...provider.records.values()].filter((r) => r.name.includes('terra'))).toHaveLength(1);

  const bedrock = insertService(a, { productName: 'Minecraft Bedrock', publishedPort: 19132 });
  sub.claimGameSubdomain({ serviceId: bedrock, accountId: a, name: 'bedrock-smp' }, { env: ENV, now: T0 });
  const bedrockView = await sub.syncGameSubdomainForService(bedrock, { env: ENV, now: T0, provider });
  expect(bedrockView.minecraft).toBe(false); // UDP: no _minecraft._tcp SRV
  expect([...provider.records.values()].some((r) => r.type === 'SRV' && r.name.includes('bedrock'))).toBe(false);

  const direct = insertService(a, { publishedPort: 32772 });
  sub.claimGameSubdomain({ serviceId: direct, accountId: a, name: 'direct-smp' }, { env: ENV, now: T0 });
  await sub.syncGameSubdomainForService(direct, {
    env: { ...ENV, MICAHOST_WAKE_MODE: 'off' }, now: T0, provider,
  });
  const directSrv = [...provider.records.values()].find((r) => r.name === '_minecraft._tcp.direct-smp.play.example.gg');
  expect(directSrv?.srv?.port).toBe(32772);

  const panelSvc = insertService(a, { publishedPort: 32773 });
  sub.claimGameSubdomain({ serviceId: panelSvc, accountId: a, name: 'panel-smp' }, { env: ENV, now: T0 });
  await sub.syncGameSubdomainForService(panelSvc, {
    env: { ...ENV, MICAHOST_WAKE_MODE: 'panel', MICAHOST_WAKE_PROXY_PORT: '25566' },
    now: T0, provider,
  });
  const panelRecords = [...provider.records.values()].filter((r) => r.name.includes('panel-smp'));
  expect(panelRecords.find((r) => r.type === 'CNAME')?.content).toBe('panel.example.gg');
  expect(panelRecords.find((r) => r.type === 'SRV')?.srv)
    .toEqual({ priority: 0, weight: 5, port: 25566, target: 'panel.example.gg' });

  const hostSvc = insertService(a, { node: hostnameNodeId, publishedPort: 32774 });
  sub.claimGameSubdomain({ serviceId: hostSvc, accountId: a, name: 'hostnode-smp' }, { env: ENV, now: T0 });
  await sub.syncGameSubdomainForService(hostSvc, { env: ENV, now: T0, provider });
  const hostRecords = [...provider.records.values()].filter((r) => r.name.includes('hostnode-smp'));
  expect(hostRecords.find((r) => r.type === 'CNAME')?.content).toBe('sg1.nodes.example.gg');
  expect(hostRecords.find((r) => r.type === 'SRV')?.srv?.target).toBe('sg1.nodes.example.gg');

  const v6 = sub.buildDesiredDnsRecords({
    fqdn: 'v6.play.example.gg',
    serviceId: 'svc',
    target: { host: '2001:4860:4860::8888', port: 25565, minecraft: true },
  });
  expect(v6.map((r) => r.type)).toEqual(['AAAA', 'SRV']);
  expect(v6[1].srv?.target).toBe('v6.play.example.gg');
});

test('sync failures surface with backoff; provider-off keeps claim pending', async () => {
  const a = makeAccount();
  const svc = insertService(a);
  const provider = new dns.MockDnsProvider();
  sub.claimGameSubdomain({ serviceId: svc, accountId: a, name: 'nu-smp' }, { env: ENV, now: T0 });

  const noProvider = await sub.syncGameSubdomainForService(svc, { env: ENV, now: T0, provider: null });
  expect(noProvider.syncStatus).toBe('pending');
  expect(noProvider.syncError).toContain('chưa được cấu hình');

  provider.failNext = 1;
  const failed = await sub.syncGameSubdomainForService(svc, { env: ENV, now: T0 + HOUR, provider });
  expect(failed.syncStatus).toBe('error');
  expect(failed.syncError).toContain('Mock DNS');
  const row = database().query<{ next_retry_at: number }, [string]>(
    'SELECT next_retry_at FROM game_subdomains WHERE service_id = ?',
  ).get(svc);
  expect(row!.next_retry_at).toBeGreaterThan(T0 + HOUR);

  const tick = await sub.runSubdomainSyncTick({ env: ENV, now: row!.next_retry_at + 1, provider });
  expect(tick.failed).toBe(0);
  expect(sub.getGameSubdomain(svc, ENV, T0 + 2 * HOUR).syncStatus).toBe('synced');
});

test('foreign-comment record is a surfaced conflict, never overwritten', async () => {
  const a = makeAccount();
  const svc = insertService(a);
  const provider = new dns.MockDnsProvider();
  provider.seed({
    type: 'A', name: 'xi-smp.play.example.gg', content: '45.67.89.99',
    ttl: 300, comment: 'manual by admin', srv: null,
  });
  sub.claimGameSubdomain({ serviceId: svc, accountId: a, name: 'xi-smp' }, { env: ENV, now: T0 });
  const view = await sub.syncGameSubdomainForService(svc, { env: ENV, now: T0, provider });
  expect(view.syncStatus).toBe('error');
  expect(view.syncError).toContain('quản lý thủ công');
  expect([...provider.records.values()][0].content).toBe('45.67.89.99');
});

test('rate limit: claim churn is capped per account', () => {
  const a = makeAccount();
  for (let i = 0; i < 10; i++) {
    const svc = insertService(a);
    sub.claimGameSubdomain(
      { serviceId: svc, accountId: a, name: `churn-${i}-smp` }, { env: ENV, now: T0 },
    );
  }
  const svc = insertService(a);
  expect(() => sub.claimGameSubdomain(
    { serviceId: svc, accountId: a, name: 'churn-final' }, { env: ENV, now: T0 },
  )).toThrow(/quá nhanh/);
});

test('cloudflare provider: SRV body, auth header, delete-404, sanitized errors', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    if (init.method === 'DELETE') {
      return new Response(JSON.stringify({ success: false, errors: [{ code: 81044, message: 'not found' }] }), { status: 404 });
    }
    if (init.method === 'POST') {
      return new Response(JSON.stringify({
        success: true,
        result: { id: 'cf-1', type: 'SRV', name: '_minecraft._tcp.smp.play.example.gg', ttl: 300 },
      }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: true, result: [] }), { status: 200 });
  }) as typeof fetch;
  const provider = new dns.CloudflareDnsProvider({
    zoneId: 'a'.repeat(32), token: 'test-token-value-1234567890', fetchFn,
  });
  const id = await provider.upsert({
    type: 'SRV',
    name: '_minecraft._tcp.smp.play.example.gg',
    content: '',
    srv: { priority: 0, weight: 5, port: 25565, target: 'smp.play.example.gg' },
    ttl: 300,
    comment: 'micahost-game-subdomain service=x',
  });
  expect(id).toBe('cf-1');
  const body = JSON.parse(String(calls[0].init.body));
  expect(body.proxied).toBe(false);
  expect(body.data).toEqual({ priority: 0, weight: 5, port: 25565, target: 'smp.play.example.gg' });
  expect((calls[0].init.headers as Record<string, string>).Authorization)
    .toBe('Bearer test-token-value-1234567890');
  await provider.deleteRecord('gone'); // 404 = already deleted, no throw

  const failing = new dns.CloudflareDnsProvider({
    zoneId: 'a'.repeat(32),
    token: 'super-secret-token-value-xyz',
    fetchFn: (async () => new Response(
      JSON.stringify({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }),
      { status: 403 },
    )) as unknown as typeof fetch,
  });
  const error = await failing.listByName('smp.play.example.gg').then(
    () => new Error('expected failure'),
    (e: unknown) => (e instanceof Error ? e : new Error(String(e))),
  );
  expect(error.message).toContain('403');
  expect(error.message).not.toContain('super-secret');
});

test('provider config state: partial, invalid, mock refused in production', () => {
  expect(dns.dnsProviderConfigState({}).state).toBe('unconfigured');
  expect(dns.dnsProviderConfigState({ MICAHOST_CLOUDFLARE_API_TOKEN: 'x'.repeat(30) }).state).toBe('partial');
  expect(dns.dnsProviderConfigState({
    MICAHOST_CLOUDFLARE_API_TOKEN: 'x'.repeat(30),
    MICAHOST_CLOUDFLARE_ZONE_ID: 'not-hex',
  }).state).toBe('invalid');
  expect(dns.dnsProviderConfigState({
    MICAHOST_CLOUDFLARE_API_TOKEN: 'x'.repeat(30),
    MICAHOST_CLOUDFLARE_ZONE_ID: 'b'.repeat(32),
  })).toEqual({ state: 'ready', kind: 'cloudflare' });
  expect(dns.dnsProviderConfigState({ MICAHOST_DNS_PROVIDER: 'mock' }))
    .toEqual({ state: 'ready', kind: 'mock' });
  expect(dns.dnsProviderConfigState({ MICAHOST_DNS_PROVIDER: 'mock', NODE_ENV: 'production' }).state)
    .toBe('invalid');
  expect(dns.dnsProviderFromEnv({})).toBeNull();
});

test('wake routing uses claimed hostname (node config + panel resolver)', async () => {
  const a = makeAccount();
  const svc = insertService(a, { publishedPort: 32780 });
  sub.claimGameSubdomain({ serviceId: svc, accountId: a, name: 'omicron-smp' }, { env: ENV, now: T0 });

  /* No sleep settings row at all: claimed address must still route. */
  const config = wakeNode.buildWakeConfigForNode(nodeId, {
    now: T0,
    env: { MICAHOST_ORIGIN: 'https://panel.example.gg' },
  });
  const route = config?.services.find((s) => s.hostname === 'omicron-smp.play.example.gg');
  expect(route?.serviceId).toBe(svc);
  expect(route?.state).toBe('awake');
  expect(route?.backendPort).toBe(32780);

  const target = await wakeProxy.resolveWakeTargetByHostname('Omicron-SMP.play.example.gg.');
  expect(target?.serviceId).toBe(svc);
  expect(target?.backendPort).toBe(32780);
  expect(sub.claimedSubdomainFqdn(svc)).toBe('omicron-smp.play.example.gg');
});

/* ---- bughunt7 M1/M2/M7/L10 regressions ---- */

function rowFor(serviceId: string) {
  return database().query<{
    id: string; status: string; sync_status: string; fqdn: string;
    previous_fqdn: string | null;
  }, [string]>(
    'SELECT id, status, sync_status, fqdn, previous_fqdn FROM game_subdomains WHERE service_id = ? ORDER BY created_at DESC LIMIT 1',
  ).get(serviceId)!;
}

test('M1: release during in-flight sync wins; DNS deleted by next reconcile', async () => {
  const a = makeAccount();
  const svc = insertService(a);
  const inner = new dns.MockDnsProvider();
  let released = false;
  const provider = {
    kind: 'mock' as const,
    listByName: (name: string) => inner.listByName(name),
    deleteRecord: (id: string) => inner.deleteRecord(id),
    upsert: async (record: Parameters<typeof inner.upsert>[0], existingId?: string) => {
      const id = await inner.upsert(record, existingId);
      if (!released) {
        released = true;
        sub.releaseGameSubdomain(
          { serviceId: svc, accountId: a, reason: 'released' }, { env: ENV, now: T0 });
      }
      return id;
    },
  };
  sub.claimGameSubdomain({ serviceId: svc, accountId: a, name: 'race-rel-smp' }, { env: ENV, now: T0 });
  const result = await sub.syncGameSubdomain(rowFor(svc).id, { env: ENV, now: T0, provider });
  expect(result.ok).toBe(false);
  expect(rowFor(svc)).toMatchObject({ status: 'released', sync_status: 'deleting' });
  await sub.runSubdomainSyncTick({ env: ENV, now: T0, provider: inner });
  expect([...inner.records.values()]
    .some((r) => r.name.includes('race-rel-smp'))).toBe(false);
  expect(rowFor(svc).sync_status).toBe('deleted');
});

test('M1: rename during in-flight sync wins; new name syncs next round', async () => {
  const a = makeAccount();
  const svc = insertService(a);
  const inner = new dns.MockDnsProvider();
  let renamed = false;
  const provider = {
    kind: 'mock' as const,
    listByName: (name: string) => inner.listByName(name),
    deleteRecord: (id: string) => inner.deleteRecord(id),
    upsert: async (record: Parameters<typeof inner.upsert>[0], existingId?: string) => {
      const id = await inner.upsert(record, existingId);
      if (!renamed) {
        renamed = true;
        sub.renameGameSubdomain(
          { serviceId: svc, accountId: a, name: 'race-new-smp' }, { env: ENV, now: T0 });
      }
      return id;
    },
  };
  sub.claimGameSubdomain({ serviceId: svc, accountId: a, name: 'race-old-smp' }, { env: ENV, now: T0 });
  const result = await sub.syncGameSubdomain(rowFor(svc).id, { env: ENV, now: T0, provider });
  expect(result.ok).toBe(false);
  expect(rowFor(svc)).toMatchObject({
    status: 'active', sync_status: 'pending',
    fqdn: 'race-new-smp.play.example.gg',
    previous_fqdn: 'race-old-smp.play.example.gg',
  });
  const view = await sub.syncGameSubdomainForService(svc, { env: ENV, now: T0, provider: inner });
  expect(view.syncStatus).toBe('synced');
  expect([...inner.records.values()].every((r) => r.name.includes('race-new-smp'))).toBe(true);
});

test('M1: concurrent sync of same row is leased, no duplicate records', async () => {
  const a = makeAccount();
  const svc = insertService(a);
  const inner = new dns.MockDnsProvider();
  let unblock!: () => void;
  const gate = new Promise<void>((resolve) => { unblock = resolve; });
  let first = true;
  const provider = {
    kind: 'mock' as const,
    listByName: async (name: string) => {
      if (first) { first = false; await gate; }
      return inner.listByName(name);
    },
    deleteRecord: (id: string) => inner.deleteRecord(id),
    upsert: (record: Parameters<typeof inner.upsert>[0], existingId?: string) =>
      inner.upsert(record, existingId),
  };
  sub.claimGameSubdomain({ serviceId: svc, accountId: a, name: 'race-lease-smp' }, { env: ENV, now: T0 });
  const id = rowFor(svc).id;
  const p1 = sub.syncGameSubdomain(id, { env: ENV, now: T0, provider });
  const second = await sub.syncGameSubdomain(id, { env: ENV, now: T0, provider });
  expect(second).toEqual({ ok: false, error: 'sync-in-progress' });
  unblock();
  expect((await p1).ok).toBe(true);
  expect(inner.records.size).toBe(2);
});

test('M2: reconcile never deletes another service\'s records (previous + released)', async () => {
  const a = makeAccount();
  const svc = insertService(a);
  const provider = new dns.MockDnsProvider();
  sub.claimGameSubdomain({ serviceId: svc, accountId: a, name: 'own-prev-smp' }, { env: ENV, now: T0 });
  await sub.syncGameSubdomainForService(svc, { env: ENV, now: T0, provider });
  sub.renameGameSubdomain({ serviceId: svc, accountId: a, name: 'own-next-smp' }, { env: ENV, now: T0 + HOUR });
  /* Simulate: hold expired, another tenant reclaimed the old name. */
  for (const [id, record] of [...provider.records]) {
    if (record.name.includes('own-prev-smp')) provider.records.delete(id);
  }
  const otherId = provider.seed({
    type: 'A', name: 'own-prev-smp.play.example.gg', content: '45.67.89.99',
    ttl: 300, comment: dns.dnsRecordComment('other-service-id'), srv: null,
  });
  const view = await sub.syncGameSubdomainForService(svc, { env: ENV, now: T0 + HOUR, provider });
  expect(view.syncStatus).toBe('synced');
  expect(provider.records.has(otherId)).toBe(true);

  sub.releaseGameSubdomain({ serviceId: svc, accountId: a, reason: 'released' }, { env: ENV, now: T0 + 2 * HOUR });
  const otherAtReleased = provider.seed({
    type: 'A', name: 'own-next-smp.play.example.gg', content: '45.67.89.98',
    ttl: 300, comment: dns.dnsRecordComment('other-service-id'), srv: null,
  });
  await sub.syncGameSubdomainForService(svc, { env: ENV, now: T0 + 2 * HOUR, provider });
  expect(provider.records.has(otherAtReleased)).toBe(true);
  expect([...provider.records.values()]
    .some((r) => r.comment === dns.dnsRecordComment(svc))).toBe(false);
  expect(dns.dnsCommentServiceId(dns.dnsRecordComment(svc))).toBe(svc);
  expect(dns.isOurDnsComment('micahost-game-subdomain-evil service=x')).toBe(false);
});

test('M7: session + near-expiry ineligible; held cap; release/claim cooldown', () => {
  const a = makeAccount();
  const nearExpiry = insertService(a);
  database().query('UPDATE services SET expires_at = ? WHERE id = ?')
    .run(T0 + DAY, nearExpiry);
  expect(() => sub.claimGameSubdomain(
    { serviceId: nearExpiry, accountId: a, name: 'squat-exp-smp' }, { env: ENV, now: T0 },
  )).toThrow(/7 ngày/);

  const db = database();
  db.run('CREATE TABLE IF NOT EXISTS rental_sessions (id TEXT PRIMARY KEY, service_id TEXT)');
  const sessionSvc = insertService(a);
  db.query('INSERT INTO rental_sessions (id, service_id) VALUES (?, ?)')
    .run(crypto.randomUUID(), sessionSvc);
  expect(() => sub.claimGameSubdomain(
    { serviceId: sessionSvc, accountId: a, name: 'squat-sess-smp' }, { env: ENV, now: T0 },
  )).toThrow(/buổi chơi/);

  /* Release -> different name on same service: 24h cooldown; same name ok. */
  const b = makeAccount();
  const svcB = insertService(b);
  sub.claimGameSubdomain({ serviceId: svcB, accountId: b, name: 'cycle-one-smp' }, { env: ENV, now: T0 });
  sub.releaseGameSubdomain({ serviceId: svcB, accountId: b, reason: 'released' }, { env: ENV, now: T0 });
  expect(() => sub.claimGameSubdomain(
    { serviceId: svcB, accountId: b, name: 'cycle-two-smp' }, { env: ENV, now: T0 + HOUR },
  )).toThrow(/chờ khoảng/);
  expect(sub.claimGameSubdomain(
    { serviceId: svcB, accountId: b, name: 'cycle-one-smp' }, { env: ENV, now: T0 + HOUR },
  ).fqdn).toBe('cycle-one-smp.play.example.gg');

  /* Held-name cap: 5 released names held -> a 6th distinct claim blocked. */
  const c = makeAccount();
  for (let i = 0; i < sub.SUBDOMAIN_MAX_HELD_PER_ACCOUNT; i++) {
    const svc = insertService(c);
    sub.claimGameSubdomain(
      { serviceId: svc, accountId: c, name: `held-${i}-smp` }, { env: ENV, now: T0 });
    sub.releaseGameSubdomain(
      { serviceId: svc, accountId: c, reason: 'released' }, { env: ENV, now: T0 });
  }
  const svcC = insertService(c);
  expect(() => sub.claimGameSubdomain(
    { serviceId: svcC, accountId: c, name: 'held-extra-smp' }, { env: ENV, now: T0 },
  )).toThrow(/giữ chỗ/);
});

test('L10: DNS explicitly off blocks claim; base change does not write old fqdn; mock singleton', async () => {
  const a = makeAccount();
  const svc = insertService(a);
  expect(() => sub.claimGameSubdomain(
    { serviceId: svc, accountId: a, name: 'dns-off-smp' },
    { env: { ...ENV, MICAHOST_DNS_PROVIDER: 'off' }, now: T0 },
  )).toThrow(/đang tắt/);
  const provider = new dns.MockDnsProvider();
  sub.claimGameSubdomain({ serviceId: svc, accountId: a, name: 'base-move-smp' }, { env: ENV, now: T0 });
  await sub.syncGameSubdomainForService(svc, { env: ENV, now: T0, provider });
  const moved = await sub.syncGameSubdomain(rowFor(svc).id, {
    env: { ...ENV, MICAHOST_GAME_DOMAIN: 'play.other.gg' }, now: T0 + HOUR, provider,
  });
  expect(moved.ok).toBe(false);
  expect(moved.error).toContain('đã đổi');
  expect([...provider.records.values()].every((r) => r.name.endsWith('play.example.gg'))).toBe(true);
  expect(dns.dnsProviderFromEnv({ MICAHOST_DNS_PROVIDER: 'mock' }))
    .toBe(dns.dnsProviderFromEnv({ MICAHOST_DNS_PROVIDER: 'mock' }));
});

test('M7 wake cap: oldest services keep routes, newest squat evicted (not alphabetical)', () => {
  const a = makeAccount();
  const db = database();
  const total = wakeNode.WAKE_MAX_SERVICES_PER_NODE + 30;
  let oldestId = '';
  let newestId = '';
  const insert = db.transaction(() => {
    for (let i = 0; i < total; i++) {
      const serviceId = crypto.randomUUID();
      if (i === 0) oldestId = serviceId;
      if (i === total - 1) newestId = serviceId;
      const orderId = crypto.randomUUID();
      db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
        VALUES (?, ?, 'sub-test', 'Minecraft Paper', 'hosting', 'game', 'SG', '2', '4', '20', 1, 1, 1, 'active', ?)`)
        .run(orderId, a, T0 + i);
      db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, docker_container_id, infra_node_id, hostname, published_host_port)
        VALUES (?, ?, ?, 'Minecraft Paper', 'hosting', 'game', 'SG', '2', '4', '20', 'active', ?, ?, ?, ?, NULL, 32768)`)
        .run(serviceId, orderId, a, T0 + i, T0 + 30 * DAY, `ctr-${i}`, nodeId);
      /* Oldest gets the alphabetically-last name, newest the first. */
      const name = `cap-${String(total - i).padStart(4, '0')}-smp`;
      db.query(`INSERT INTO game_subdomains
        (id, service_id, account_id, name, fqdn, base_domain, status, sync_status, claimed_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'play.example.gg', 'active', 'synced', ?, ?, ?)`)
        .run(crypto.randomUUID(), serviceId, a, name, `${name}.play.example.gg`, T0 + i, T0 + i, T0 + i);
    }
  });
  insert.immediate();
  const config = wakeNode.buildWakeConfigForNode(nodeId, {
    now: T0, env: { MICAHOST_ORIGIN: 'https://panel.example.gg' },
  })!;
  expect(config.services.length).toBeLessThanOrEqual(wakeNode.WAKE_MAX_SERVICES_PER_NODE);
  expect(config.services.some((s) => s.serviceId === oldestId)).toBe(true);
  expect(config.services.some((s) => s.serviceId === newestId)).toBe(false);
});

/* ---------------- bughunt8 M5/L6 ---------------- */

test('M5: release -> immediate reclaim revives the row; DNS survives old sync', async () => {
  const a = makeAccount();
  const svc = insertService(a);
  const provider = new dns.MockDnsProvider();
  sub.claimGameSubdomain({ serviceId: svc, accountId: a, name: 'undo-smp' }, { env: ENV, now: T0 });
  await sub.syncGameSubdomainForService(svc, { env: ENV, now: T0, provider });
  expect(provider.records.size).toBeGreaterThan(0);
  const rowId = rowFor(svc).id;

  sub.releaseGameSubdomain({ serviceId: svc, accountId: a, reason: 'released' }, { env: ENV, now: T0 + HOUR });
  expect(rowFor(svc)).toMatchObject({ status: 'released', sync_status: 'deleting' });

  // The advertised undo: reclaim before the delete sync runs.
  const reclaimed = sub.claimGameSubdomain(
    { serviceId: svc, accountId: a, name: 'undo-smp' }, { env: ENV, now: T0 + HOUR });
  expect(reclaimed.fqdn).toBe('undo-smp.play.example.gg');
  // Same row revived — no second row whose DNS the old row can delete.
  expect(rowFor(svc).id).toBe(rowId);
  expect(rowFor(svc)).toMatchObject({ status: 'active', sync_status: 'pending' });
  const rows = database().query<{ n: number }, [string]>(
    'SELECT COUNT(*) AS n FROM game_subdomains WHERE service_id = ?',
  ).get(svc);
  expect(rows?.n).toBe(1);

  const synced = await sub.syncGameSubdomainForService(
    svc, { env: ENV, now: T0 + HOUR, provider });
  expect(synced.syncStatus).toBe('synced');
  expect([...provider.records.values()]
    .some((r) => r.name === 'undo-smp.play.example.gg')).toBe(true);
});

test('M5: released sync does not delete a repurposed knownRef record', async () => {
  const a = makeAccount();
  const svc = insertService(a);
  const provider = new dns.MockDnsProvider();
  sub.claimGameSubdomain({ serviceId: svc, accountId: a, name: 'repurpose-smp' }, { env: ENV, now: T0 });
  await sub.syncGameSubdomainForService(svc, { env: ENV, now: T0, provider });
  // A human repurposes one of our records (comment changed).
  const victim = [...provider.records.values()]
    .find((r) => r.name === 'repurpose-smp.play.example.gg')!;
  provider.records.set(victim.id, { ...victim, comment: 'manual: keep me' });
  sub.releaseGameSubdomain({ serviceId: svc, accountId: a, reason: 'released' }, { env: ENV, now: T0 + HOUR });
  await sub.syncGameSubdomain(rowFor(svc).id, { env: ENV, now: T0 + HOUR, provider });
  expect(provider.records.has(victim.id)).toBe(true);
  expect(rowFor(svc).sync_status).toBe('deleted');
});

test('L6: rename honours held cap + 7-day remaining; partial DNS blocks claim', () => {
  const a = makeAccount();
  const liveSvc = insertService(a);
  sub.claimGameSubdomain({ serviceId: liveSvc, accountId: a, name: 'capheld-live-smp' }, { env: ENV, now: T0 });
  // Fill the held cap, then a rename (which would add another hold) blocks.
  for (let i = 0; i < sub.SUBDOMAIN_MAX_HELD_PER_ACCOUNT; i++) {
    const svc = insertService(a);
    sub.claimGameSubdomain({ serviceId: svc, accountId: a, name: `capheld-${i}-smp` }, { env: ENV, now: T0 });
    sub.releaseGameSubdomain({ serviceId: svc, accountId: a, reason: 'released' }, { env: ENV, now: T0 });
  }
  expect(() => sub.renameGameSubdomain(
    { serviceId: liveSvc, accountId: a, name: 'capheld-next-smp' }, { env: ENV, now: T0 + DAY },
  )).toThrow(/giữ chỗ/);

  const b = makeAccount();
  const svcB = insertService(b);
  sub.claimGameSubdomain({ serviceId: svcB, accountId: b, name: 'rename-early-smp' }, { env: ENV, now: T0 });
  database().query('UPDATE services SET expires_at = ? WHERE id = ?')
    .run(T0 + 2 * DAY, svcB);
  expect(() => sub.renameGameSubdomain(
    { serviceId: svcB, accountId: b, name: 'rename-late-smp' }, { env: ENV, now: T0 + DAY },
  )).toThrow(/7 ngày/);

  const c = makeAccount();
  const svcC = insertService(c);
  expect(() => sub.claimGameSubdomain(
    { serviceId: svcC, accountId: c, name: 'partial-dns-smp' },
    { env: { ...ENV, MICAHOST_CLOUDFLARE_API_TOKEN: 'x'.repeat(30) }, now: T0 },
  )).toThrow(/chưa đủ/);
});

test('L7 (bughunt9): revive preserves sync lease + previous_fqdn on base change; rename at total cap', () => {
  const a = makeAccount();
  const svc = insertService(a);
  sub.claimGameSubdomain({ serviceId: svc, accountId: a, name: 'revive9-smp' }, { env: ENV, now: T0 });
  sub.releaseGameSubdomain({ serviceId: svc, accountId: a, reason: 'released' }, { env: ENV, now: T0 + HOUR });
  // Simulate an in-flight released-row sync holding the lease.
  const leaseCol = 'sync_claim_' + 'token';
  database().query(`UPDATE game_subdomains SET ${leaseCol} = 'lease-9', sync_claim_expires_at = ? WHERE service_id = ?`)
    .run(T0 + 2 * HOUR, svc);
  const env2 = { ...ENV, MICAHOST_GAME_DOMAIN: 'play2.example.gg' };
  const view = sub.claimGameSubdomain(
    { serviceId: svc, accountId: a, name: 'revive9-smp' }, { env: env2, now: T0 + HOUR },
  );
  expect(view.fqdn).toBe('revive9-smp.play2.example.gg');
  const row = database().query<Record<string, unknown>, [string]>(
    'SELECT * FROM game_subdomains WHERE service_id = ?',
  ).get(svc)!;
  // Lease NOT cleared: revived sync queues behind the in-flight one.
  expect(row[leaseCol]).toBe('lease-9');
  // Old-fqdn records are not orphaned by the base-domain change.
  expect(row.previous_fqdn).toBe('revive9-smp.play.example.gg');
  expect(row.status).toBe('active');

  // Rename at the total-names cap: live count stays constant.
  const b = makeAccount();
  const liveSvc = insertService(b);
  sub.claimGameSubdomain({ serviceId: liveSvc, accountId: b, name: 'cap9-live-smp' }, { env: ENV, now: T0 });
  for (let i = 0; i < sub.SUBDOMAIN_MAX_NAMES_PER_ACCOUNT - 1; i++) {
    database().query(`INSERT INTO game_subdomains
      (id, service_id, account_id, name, fqdn, base_domain, status, sync_status, claimed_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'play.example.gg', 'active', 'synced', ?, ?, ?)`)
      .run(crypto.randomUUID(), crypto.randomUUID(), b,
        `cap9-fill-${i}-smp`, `cap9-fill-${i}-smp.play.example.gg`, T0, T0, T0);
  }
  const renamed = sub.renameGameSubdomain(
    { serviceId: liveSvc, accountId: b, name: 'cap9-next-smp' }, { env: ENV, now: T0 + DAY },
  );
  expect(renamed.fqdn).toBe('cap9-next-smp.play.example.gg');
});
