import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Bughunt58 (2026-12-28): adversarial address/allocation audit after
// comp25 published shared-IP + assigned-port truth. Mismatches fixed:
//  H1 inspect port order is not primary-first (Docker map keys /
//     agent numeric sort put Geyser 19132/udp ahead of Paper
//     25565/tcp): panel main address was the extra port, the wake
//     resolver persisted it over published_host_port, and the sleep
//     GameSpy query went to the TCP join port instead of the UDP
//     mapping. Primary is now resolved from the persisted assigned
//     port + egg primary container port (agent: meta order).
//  H2 Docker-direct provisioning stored the container bridge IP as
//     the service IP (and http://172.x:port as management_url) when
//     the node had no NAT public host; game/code rows also got
//     http://host:gamePort/ as an "external panel" link.
//  H3 customer list/detail, panel dashboard and admin surfaces
//     showed the bare shared IP (dedicated-IP/default-port read),
//     private IPs, or the internal *.local hostname, with no port.
//     Node host changes also left session/wake/list addresses stale
//     (subdomain/wake-proxy already preferred the node host).
//  H4 a stopped/sleeping container reports no bindings, so the
//     panel address card went blank although the address is stable
//     across sleep/wake; a non-Minecraft subdomain with no synced
//     port rendered as a bare fqdn (default-port read); wake/session
//     rendered a bare host when no assigned port was known.
//  H5 auto-sleep spoke Docker Engine directly, which Mica Agent
//     nodes do not expose — sleep/wake could never work there.
//  H6 youki isolated DNAT used hostPort = containerPort, so two
//     same-game servers collided on one host port; host-network
//     mode silently pointed the second server's address at the
//     first. Isolated now assigns unique persisted host ports,
//     host mode fails loudly on a clash.
//  H7 upgrade disk-recreate note omitted that a recreate can change
//     host/port; ui-kit demo allocations still showed 25565/19132.

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const dbPath = join(tmpdir(), `micahost-bughunt58-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let shop: typeof import('./shop');
let sub: typeof import('./shop/subdomain');
let accountId: number;
let seq = 0;

function insertService(opts: {
  productName?: string; panelType?: string; provisionConfig?: unknown;
  ip?: string | null; hostname?: string | null; publishedPort?: number | null;
} = {}): string {
  seq += 1;
  const db = database();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  const productId = `hunt58-product-${seq}`;
  const productName = opts.productName ?? 'Minecraft Paper';
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', ?, ?, '-', '-', '-', '-', 72000, '[]', 0, 0, ?, 0)`)
    .run(productId, opts.panelType ?? 'game', productName,
      opts.provisionConfig ? JSON.stringify(opts.provisionConfig) : null);
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, ?, 'hosting', ?, 'SG', '2 vCPU', '4 GB', '20 GB', 1, 72000, 72000, 'active', ?)`)
    .run(orderId, accountId, productId, productName, opts.panelType ?? 'game', Date.now());
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, hostname, ip_address, published_host_port, created_at, expires_at)
    VALUES (?, ?, ?, ?, 'hosting', ?, 'SG', '2 vCPU', '4 GB', '20 GB', 'active', ?, ?, ?, ?, ?)`)
    .run(serviceId, orderId, accountId, productName, opts.panelType ?? 'game',
      opts.hostname ?? null, opts.ip ?? null, opts.publishedPort ?? null,
      Date.now(), Date.now() + 30 * 86_400_000);
  return serviceId;
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  shop = await import('./shop');
  sub = await import('./shop/subdomain');
  accountId = Number(database().query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES ('hunt58@example.test', 'test', 'customer', 0)",
  ).run().lastInsertRowid);
});

afterAll(() => {
  closeDatabase();
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true });
});

describe('bughunt58 H1: primary port resolution', () => {
  test('orderPublishedPorts puts assigned/egg-primary first, not Geyser', async () => {
    const { orderPublishedPorts } = await import('./mica-agent');
    const ports = [
      { containerPort: 19132, protocol: 'udp' as const, hostPort: 41032 },
      { containerPort: 25565, protocol: 'udp' as const, hostPort: 41028 },
      { containerPort: 25565, protocol: 'tcp' as const, hostPort: 41027 },
    ];
    expect(orderPublishedPorts(ports, { publishedHostPort: 41027 })[0].hostPort).toBe(41027);
    // Recreate: persisted port stale, egg primary identifies the new one.
    expect(orderPublishedPorts(ports, {
      publishedHostPort: 39999, primaryContainerPort: 25565,
    })[0]).toEqual({ containerPort: 25565, protocol: 'tcp', hostPort: 41027 });
  });

  test('egg primary container port resolves per product config', () => {
    const paper = insertService({ provisionConfig: { eggId: 'minecraft-paper' } });
    expect(shop.primaryContainerPortForService(paper)).toBe(25565);
    const bedrock = insertService({
      productName: 'Minecraft Bedrock', provisionConfig: { eggId: 'minecraft-bedrock' },
    });
    expect(shop.primaryContainerPortForService(bedrock)).toBe(19132);
    const rust = insertService({ productName: 'Rust', provisionConfig: { eggId: 'rust' } });
    expect(shop.primaryContainerPortForService(rust)).toBe(28015);
  });

  test('agent inspect orders by meta; wake/sleep/panel pass hints', () => {
    const agent = read('agent/agent.ts');
    expect(agent).toContain('orderPortsByMeta(parseInspectPorts(server.inspect), server.meta?.ports)');
    expect(read('server/shop/wake-proxy.ts')).toContain('primaryContainerPortForService(row.id)');
    expect(read('server/shop/sleep.ts')).toContain("port.protocol === 'udp'");
    expect(read('src/pages/panel/[id].astro')).toContain('primaryContainerPortForService(service.id)');
  });

  test('syncPublishedHostPort updates a stale assigned port', () => {
    const svc = insertService({ publishedPort: 41027 });
    shop.syncPublishedHostPort(svc, 42000);
    const row = database().query<{ published_host_port: number }, [string]>(
      'SELECT published_host_port FROM services WHERE id = ?').get(svc);
    expect(row?.published_host_port).toBe(42000);
  });
});

describe('bughunt58 H2/H3: public host truth on surfaces', () => {
  test('provisioning never stores container IP or game-port management URL', () => {
    const shopSrc = read('server/shop.ts');
    expect(shopSrc).not.toContain("|| created.ipAddress || ''");
    // Origin-IP rule supersedes: no node host:port management URL at all.
    expect(shopSrc).not.toContain('http://${publicHost}:${created.hostPort}/');
    expect(read('src/components/GameServerPanel.astro'))
      .toContain('customerPanelUrl(rawExternalPanelUrl)');
  });

  test('public-address helper hides private/internal, requires port', async () => {
    const { formatHostPort, publicDisplayHost } = await import('../src/lib/public-address');
    expect(publicDisplayHost('172.20.0.2', 'srv-abc.micahost.local', '203.0.113.42'))
      .toBe('203.0.113.42');
    expect(publicDisplayHost('10.0.0.5')).toBeNull();
    expect(formatHostPort('203.0.113.42', 41027)).toBe('203.0.113.42:41027');
    expect(formatHostPort('203.0.113.42', null)).toBeNull();
    expect(formatHostPort('172.20.0.2', 41027)).toBeNull();
  });

  test('customer/admin surfaces render host:port for game/code', () => {
    expect(read('src/components/CustomerWorkspace.astro')).toContain('data-allocation-address');
    expect(read('src/components/CustomerWorkspace.astro')).toContain('allocationAddress(item)');
    expect(read('src/components/PanelDashboard.astro')).toContain('formatCustomerHostPort(customerDisplayHost(srv.node_nat_public_host');
    expect(read('src/components/AdminCommerce.astro')).toContain('service.published_host_port');
  });

  test('wake/session prefer node host and never render a bare host', async () => {
    const { selectPublicWakeAddress } = await import('./shop/wake-link');
    expect(selectPublicWakeAddress({
      publicHost: 'node2.example.net', ipAddress: '203.0.113.9', port: 41027,
    })).toBe('node2.example.net:41027');
    expect(selectPublicWakeAddress({ ipAddress: '203.0.113.9', port: null })).toBeNull();
    expect(selectPublicWakeAddress({ ipAddress: '203.0.113.9', port: 41027 })).toBeNull();
    expect(read('server/session-rental.ts')).toContain('node_nat_public_host');
    expect(read('src/pages/wake/[token].astro')).toContain('node_nat_public_host');
  });
});

describe('bughunt58 H4: stopped/sleeping + subdomain address states', () => {
  test('panel falls back to persisted assigned port when bindings empty', () => {
    const panel = read('src/pages/panel/[id].astro');
    expect(panel).toContain('service.published_host_port');
    expect(panel).toContain('allocationPorts');
    // Header too: inspect failure must not degrade to a bare shared IP.
    const gamePanel = read('src/components/GameServerPanel.astro');
    expect(gamePanel).toContain('primaryAllocation?.port ?? service?.published_host_port');
    expect(gamePanel).not.toContain(': formattedPortHost;');
  });

  test('non-Minecraft subdomain without synced port has no bare address', () => {
    const svc = insertService({ productName: 'Terraria' });
    const db = database();
    sub.ensureSubdomainSchema(db);
    db.query(`INSERT INTO game_subdomains
      (id, service_id, account_id, name, fqdn, base_domain, status, sync_status, target_host, target_port, minecraft, claimed_at, created_at, updated_at)
      VALUES (?, ?, ?, 'terra', 'terra.play.example.test', 'play.example.test', 'active', 'pending', NULL, NULL, 0, ?, ?, ?)`)
      .run(crypto.randomUUID(), svc, accountId, Date.now(), Date.now(), Date.now());
    const view = sub.getGameSubdomain(svc, { MICAHOST_GAME_DOMAIN: 'play.example.test' });
    expect(view.fqdn).toBe('terra.play.example.test');
    expect(view.address).toBeNull();
  });
});

describe('bughunt58 H5/H6: driver routing + youki allocation', () => {
  test('sleep defaults route through the container-core facade', () => {
    const sleep = read('server/shop/sleep.ts');
    expect(sleep).toContain('inspect: inspectContainerCore');
    expect(sleep).toContain('sendCommand: sendContainerCoreCommand');
    expect(sleep).not.toContain('inspectDockerContainer');
  });

  test('youki isolated assigns unique host ports, reuses previous', async () => {
    const { allocateYoukiHostPorts } = await import('../agent/agent');
    const taken = new Set(['tcp:25565', 'udp:25565', 'udp:19132']);
    const allocated = allocateYoukiHostPorts([
      { containerPort: 25565, protocol: 'tcp' },
      { containerPort: 25565, protocol: 'udp' },
      { containerPort: 19132, protocol: 'udp' },
    ], { isolated: true, taken });
    const hostPorts = allocated.map((p) => `${p.protocol}:${p.hostPort}`);
    expect(new Set(hostPorts).size).toBe(3);
    for (const key of hostPorts) expect(taken.has(key)).toBe(false);
    const reused = allocateYoukiHostPorts(
      [{ containerPort: 25565, protocol: 'tcp' }],
      { isolated: true, taken: new Set(), previous: allocated },
    );
    expect(reused[0].hostPort).toBe(allocated[0].hostPort);
  });

  test('youki host mode fails loudly on a port clash', async () => {
    const { allocateYoukiHostPorts } = await import('../agent/agent');
    expect(() => allocateYoukiHostPorts(
      [{ containerPort: 25565, protocol: 'tcp' }],
      { isolated: false, taken: new Set(['tcp:25565']) },
    )).toThrow(/already used/);
  });
});

describe('bughunt58 H7: copy + demo truth', () => {
  test('upgrade recreate note warns the address can change (VI+EN)', () => {
    expect(read('src/lib/locales/customer-vi.ts')).toContain('Tạo lại container có thể làm đổi host/cổng');
    expect(read('src/lib/locales/customer-en.ts')).toContain('A recreate can change the server host/port');
  });

  test('ui-kit demo allocations are assigned ports, not defaults', () => {
    const uiKit = read('src/pages/ui-kit/index.astro');
    expect(uiKit).toContain('<td>41027</td>');
    expect(uiKit).not.toContain('<td>25565</td>');
    expect(uiKit).not.toContain('<td>19132</td>');
  });
});
