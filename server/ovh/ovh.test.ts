import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findOvhPlan } from './catalog';
import { DEFAULT_OVH_PRICING, capacityForTier, planMonthlyCostVnd, suggestTierPrice } from './pricing';
import { HttpOvhClient, MockOvhClient, OvhApiError, readOvhApiConfig } from './client';
import { signOvhRequest } from '../ovhcloud';

const dbPath = join(tmpdir(), `micahost-ovh-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
let prov: typeof import('./provisioning');
let closeDatabase: typeof import('../accounts').closeDatabase;
let database: typeof import('../accounts').database;

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  prov = await import('./provisioning');
  ({ closeDatabase, database } = await import('../accounts'));
  closeDatabase();
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('catalog: số đã kiểm chứng Rise-Game-1/SYS-GAME-1, SYS chưa xác nhận APAC', () => {
  const rise = findOvhPlan('rise-game-1')!;
  expect(rise.monthlyUsd).toBe(72);
  expect(rise.setupUsd).toBe(72);
  expect(rise.cpu).toContain('5600X');
  expect(rise.apacTrafficTb).toBe(25);
  expect(rise.verified).toBe(true);
  const sys = findOvhPlan('sys-game-1')!;
  expect(sys.monthlyUsd).toBe(55.3);
  expect(sys.verified).toBe(false);
  expect(sys.apacRegions).toEqual([]);
});

test('pricing: phân bổ setup, capacity, margin, occupancy', () => {
  const rise = findOvhPlan('rise-game-1')!;
  const cfg = { ...DEFAULT_OVH_PRICING, usdVndRate: 25_000, setupAmortizationMonths: 12 };
  // (72 + 72/12) * 25000 = 78 * 25000
  expect(planMonthlyCostVnd(rise, cfg)).toBe(1_950_000);
  // 32GB - 4GB dự phòng = 28GB bán được
  expect(capacityForTier(rise, cfg, 2)).toBe(14);
  expect(capacityForTier(rise, cfg, 4)).toBe(7);
  const tier = suggestTierPrice(rise, { ...cfg, marginPercent: 60, occupancy: 0.7 }, 4);
  expect(tier.costPerSlotVnd).toBe(Math.round(1_950_000 / 7));
  expect(tier.suggestedPriceVnd % 5_000).toBe(0);
  expect(tier.suggestedPriceVnd).toBeGreaterThan(tier.costPerSlotVnd);
  expect(tier.profitAtOccupancyVnd).toBeGreaterThan(0);
  // Margin cao hơn → giá cao hơn; oversell → capacity tăng
  expect(suggestTierPrice(rise, { ...cfg, marginPercent: 120 }, 4).suggestedPriceVnd)
    .toBeGreaterThan(tier.suggestedPriceVnd);
  expect(capacityForTier(rise, { ...cfg, ramOversell: 1.5 }, 4)).toBe(10);
});

test('flag tắt / thiếu key → không có config thật; allowOrder mặc định khóa', () => {
  expect(readOvhApiConfig({})).toBeNull();
  expect(readOvhApiConfig({ MICAHOST_ENABLE_INFRA: '1' })).toBeNull();
  const cfg = readOvhApiConfig({
    MICAHOST_ENABLE_INFRA: '1',
    MICAHOST_OVH_APP_KEY: 'ak', MICAHOST_OVH_APP_SECRET: 'as', MICAHOST_OVH_CONSUMER_KEY: 'ck',
  })!;
  expect(cfg.allowOrder).toBe(false);
  expect(cfg.subsidiary).toBe('SG');
});

test('signing OVH: $1$ + SHA1(AS+CK+METHOD+URL+BODY+TS), HTTP client gửi đủ header', async () => {
  const sig = signOvhRequest('as', 'ck', 'get', 'https://eu.api.ovh.com/1.0/me', '', 1_700_000_000);
  expect(sig).toMatch(/^\$1\$[0-9a-f]{40}$/);
  expect(sig).toBe(signOvhRequest('as', 'ck', 'GET', 'https://eu.api.ovh.com/1.0/me', '', 1_700_000_000));

  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const client = new HttpOvhClient(
    { endpoint: 'https://eu.api.ovh.com/1.0', appKey: 'ak', appSecret: 'as', consumerKey: 'ck', subsidiary: 'SG', allowOrder: false },
    async (url, init) => {
      seen.push({ url: String(url), headers: init?.headers as Record<string, string> });
      return Response.json(['ns1.example']);
    },
    {}, () => 1_700_000_000,
  );
  expect(await client.listServers()).toEqual(['ns1.example']);
  expect(seen[0].headers['X-Ovh-Application']).toBe('ak');
  expect(seen[0].headers['X-Ovh-Signature']).toBe(
    signOvhRequest('as', 'ck', 'GET', 'https://eu.api.ovh.com/1.0/dedicated/server', '', 1_700_000_000));
  // Checkout bị khóa cứng khi allowOrder=false, không gọi mạng
  await expect(client.checkoutCart('cart-1', 'key-1')).rejects.toMatchObject({ code: 'order_disabled' });
  expect(seen).toHaveLength(1);
  // Chưa map planCode → chặn tạo cart
  await expect(client.createCart('rise-game-1', 'sgp', 'key-1')).rejects.toMatchObject({ code: 'plan_code_unmapped' });
});

test('HTTP client map lỗi OVH thành OvhApiError retryable', async () => {
  const client = new HttpOvhClient(
    { endpoint: 'https://eu.api.ovh.com/1.0', appKey: 'ak', appSecret: 'as', consumerKey: 'ck', subsidiary: 'SG', allowOrder: false },
    async () => new Response(JSON.stringify({ errorCode: 'RATE_LIMIT' }), { status: 429 }),
  );
  const err = await client.listServers().catch((e) => e) as OvhApiError;
  expect(err).toBeInstanceOf(OvhApiError);
  expect(err.retryable).toBe(true);
  expect(err.code).toBe('RATE_LIMIT');
});

test('mock client idempotent theo idempotency key', async () => {
  const mock = new MockOvhClient();
  const a = await mock.createCart('rise-game-1', 'sgp', 'k1');
  const b = await mock.createCart('rise-game-1', 'sgp', 'k1');
  expect(a.cartId).toBe(b.cartId);
  const o1 = await mock.checkoutCart(a.cartId, 'k1');
  const o2 = await mock.checkoutCart(a.cartId, 'k1');
  expect(o1.orderId).toBe(o2.orderId);
});

test('provisioning mock chạy hết state machine tới ready + đăng ký node', async () => {
  const mock = new MockOvhClient();
  const p = prov.createProvisioning({ planId: 'rise-game-1', region: 'sgp', nodeName: 'ovh-sgp-1', mock: true });
  expect(p.state).toBe('selected');
  expect(p.agentToken.length).toBeGreaterThanOrEqual(32);
  const done = await prov.runProvisioning(p.id, { client: mock });
  expect(done.state).toBe('ready');
  expect(done.orderId).not.toBeNull();
  expect(done.ip).toBe('203.0.113.10');
  expect(done.infraNodeId).not.toBe('');
  const script = prov.buildBootstrapScript(done);
  expect(script).toContain('MICA_AGENT_TOKEN=');
  expect(script).toContain('mica-agent.service');
});

test('provisioning lỗi → failed, retry resume không tạo đơn trùng; chờ giao thì đứng yên', async () => {
  const mock = new MockOvhClient();
  mock.failNext.set('checkoutCart', new OvhApiError(500, 'server_error', 'OVH 500 giả lập'));
  const p = prov.createProvisioning({ planId: 'rise-game-1', region: 'sgp', nodeName: 'ovh-sgp-2', mock: true });
  const failed = await prov.runProvisioning(p.id, { client: mock });
  expect(failed.state).toBe('failed');
  expect(failed.failedFrom).toBe('cart_created');
  expect(failed.error).toContain('500');
  const retried = prov.retryProvisioning(p.id);
  expect(retried.state).toBe('cart_created');
  const done = await prov.runProvisioning(p.id, { client: mock });
  expect(done.state).toBe('ready');
  expect(mock.orders.size).toBe(1);

  const slow = new MockOvhClient();
  slow.delivered = false;
  const p2 = prov.createProvisioning({ planId: 'rise-game-1', region: 'sgp', nodeName: 'ovh-sgp-3', mock: true });
  const waiting = await prov.runProvisioning(p2.id, { client: slow });
  expect(waiting.state).toBe('awaiting_delivery');
  slow.delivered = true;
  expect((await prov.runProvisioning(p2.id, { client: slow })).state).toBe('ready');
});

test('pricing config lưu/đọc qua shop_settings, normalize chặn giá trị xấu', () => {
  const saved = prov.saveOvhPricingConfig({ marginPercent: 80, usdVndRate: 27_000 });
  expect(saved.marginPercent).toBe(80);
  expect(prov.getOvhPricingConfig().usdVndRate).toBe(27_000);
  const bad = prov.saveOvhPricingConfig({ marginPercent: 99_999 });
  expect(bad.marginPercent).toBe(80);
});


test('H8: concurrent advance single-flights; ambiguous checkout never re-checks-out', async () => {
  const mock = new MockOvhClient();
  const p = prov.createProvisioning({ planId: 'rise-game-1', region: 'sgp', nodeName: 'ovh-sgp-4', mock: true });
  const [a, b] = await Promise.all([
    prov.advanceProvisioning(p.id, { client: mock }),
    prov.advanceProvisioning(p.id, { client: mock }),
  ]);
  expect([a.state, b.state].sort()).toEqual(['cart_created', 'selected']);
  expect(mock.carts.size).toBe(1);

  // Ambiguous checkout: order created at OVH but response lost (network).
  const mock2 = new MockOvhClient();
  const p2 = prov.createProvisioning({ planId: 'rise-game-1', region: 'sgp', nodeName: 'ovh-sgp-5', mock: true });
  await prov.advanceProvisioning(p2.id, { client: mock2 }); // cart
  const realCheckout = mock2.checkoutCart.bind(mock2);
  let first = true;
  mock2.checkoutCart = async (cartId: string, key: string) => {
    const order = await realCheckout(cartId, key);
    if (first) { first = false; throw new OvhApiError(0, 'network', 'lost response'); }
    return order;
  };
  const failed = await prov.advanceProvisioning(p2.id, { client: mock2 });
  expect(failed.state).toBe('failed');
  prov.retryProvisioning(p2.id);
  const done = await prov.runProvisioning(p2.id, { client: mock2 });
  expect(done.state).toBe('ready');
  expect(mock2.orders.size).toBe(1); // reconciled, not duplicated
});

test('H9: HTTP getOrder resolves serviceName from order details; install task polled not re-issued', async () => {
  const client = new HttpOvhClient(
    { endpoint: 'https://eu.api.ovh.com/1.0', appKey: 'ak', appSecret: 'as', consumerKey: 'ck', subsidiary: 'SG', allowOrder: false },
    async (url) => {
      if (String(url).endsWith('/details')) {
        return Response.json([{ domain: 'ns123.ip-203-0-113.example', orderDetailType: 'installation' }]);
      }
      return Response.json({ orderId: 42, status: 'delivered' });
    },
  );
  expect((await client.getOrder(42)).serviceName).toBe('ns123.ip-203-0-113.example');

  const mock = new MockOvhClient();
  let installCalls = 0;
  let taskStatus = 'doing';
  mock.installOs = async () => { installCalls++; return { id: 77, status: 'doing', function: 'installOs' }; };
  mock.getTask = async (_s: string, taskId: number) => ({ id: taskId, status: taskStatus, function: 'installOs' });
  const p = prov.createProvisioning({ planId: 'rise-game-1', region: 'sgp', nodeName: 'ovh-sgp-6', mock: true });
  // Advance to installing_os.
  for (let i = 0; i < 4; i++) await prov.advanceProvisioning(p.id, { client: mock });
  expect(prov.getProvisioning(p.id)!.state).toBe('installing_os');
  await prov.advanceProvisioning(p.id, { client: mock });
  await prov.advanceProvisioning(p.id, { client: mock });
  expect(installCalls).toBe(1);
  expect(prov.getProvisioning(p.id)!.installTaskId).toBe(77);
  taskStatus = 'done';
  const done = await prov.runProvisioning(p.id, { client: mock });
  expect(done.state).toBe('ready');
  expect(installCalls).toBe(1);
});


test('L4: unverified/VPS/wrong-region plans rejected; token encrypted; mock node disabled', async () => {
  expect(() => prov.createProvisioning({ planId: 'sys-game-1', region: 'sgp', nodeName: 'l4-sys', mock: true }))
    .toThrow('chưa kiểm chứng');
  expect(() => prov.createProvisioning({ planId: 'vps-1', region: 'sgp', nodeName: 'l4-vps', mock: true }))
    .toThrow('VPS');
  expect(() => prov.createProvisioning({
    planId: 'rise-game-1', region: 'xxx' as never, nodeName: 'l4-region', mock: true,
  })).toThrow('chưa xác nhận bán ở region');

  const p = prov.createProvisioning({ planId: 'rise-game-1', region: 'sgp', nodeName: 'l4-node', mock: true });
  const stored = database().query<{ agent_token: string }, [string]>(
    'SELECT agent_token FROM ovh_provisioning WHERE id = ?',
  ).get(p.id)!;
  expect(stored.agent_token.startsWith('enc:v1:')).toBe(true);
  expect(stored.agent_token).not.toContain(p.agentToken);
  expect(prov.getProvisioning(p.id)!.agentToken).toBe(p.agentToken);

  const done = await prov.runProvisioning(p.id, { client: new MockOvhClient() });
  expect(done.state).toBe('ready');
  const node = database().query<{ name: string; endpoint: string; enabled: number }, [string]>(
    'SELECT name, endpoint, enabled FROM infra_nodes WHERE id = ?',
  ).get(done.infraNodeId)!;
  expect(node.enabled).toBe(0);
  expect(node.name).toContain('(mock)');
  expect(node.endpoint).toBe('https://l4-node');
});

test('L4: bootstrap script loopback, quoted heredoc, pinned Bun, sourced health check', () => {
  const p = prov.createProvisioning({ planId: 'rise-game-1', region: 'syd', nodeName: 'l4-boot', mock: true });
  const script = prov.buildBootstrapScript(p);
  expect(script).toContain('MICA_AGENT_HOST=127.0.0.1');
  expect(script).toContain("<<'ENV'");
  expect(script).toContain("<<'UNIT'");
  expect(script).not.toContain('| bash');
  expect(script).toContain(`bash "$BUN_TMP/bun-install.sh" "bun-v${prov.BOOTSTRAP_BUN_VERSION}"`);
  expect(script).toContain('set -a; . /etc/mica-agent.env; set +a');
  expect(script).toContain('chmod 600 /etc/mica-agent.env');
  expect(script).not.toContain('|| true');
});

test('prod3: bootstrap fetches wake-proxy too, restarts on re-run, retries health', () => {
  const p = prov.createProvisioning({ planId: 'rise-game-1', region: 'syd', nodeName: 'prod3-boot', mock: true });
  const fetched = prov.buildBootstrapScript(p, 'https://example.invalid/agent/agent.ts');
  expect(fetched).toContain('/opt/mica-agent/agent.ts');
  expect(fetched).toContain('https://example.invalid/agent/wake-proxy.ts');
  expect(fetched).toContain('/opt/mica-agent/wake-proxy.ts');
  // No source URL: both files are an explicit preflight, not a TODO
  // that lets systemd crash-loop on the missing ./wake-proxy import.
  const manual = prov.buildBootstrapScript(p);
  expect(manual).toContain('test -f /opt/mica-agent/agent.ts && test -f /opt/mica-agent/wake-proxy.ts');
  // Idempotent re-run: restart picks up new token/code; health retries.
  expect(manual).toContain('systemctl enable mica-agent && systemctl restart mica-agent');
  expect(manual).toContain('seq 1 30');
  expect(manual).toContain('umask 077');
  expect(manual).toContain('RestartSec=3');
  // Tampered token must never reach the sourced env heredoc.
  expect(() => prov.buildBootstrapScript({ ...p, agentToken: 'x"; rm -rf / #' })).toThrow();
});
