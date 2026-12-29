import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-codeabuse-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
const originalFetch = globalThis.fetch;

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let abuse: typeof import('./code-abuse');
let accountId: number;
let nodeId: string;

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  abuse = await import('./code-abuse');
  const db = database();
  accountId = Number(db.query("INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', 'customer')")
    .run('codeabuse@example.test').lastInsertRowid);
  nodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, location, created_at, updated_at)
    VALUES (?, 'agent-1', 'mica-agent', 'http://127.0.0.1:9710', ?, 'VN', 0, 0)`)
    .run(nodeId, 'x'.repeat(40));
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES ('code-test-mini', 'hosting', 'code', 'Bot Mini', '-', '-', '-', '-', 19000, '[]', 1, 0, ?, 0)`)
    .run(JSON.stringify({ codeEggId: 'discord-bot-node', codeTier: 'mini' }));
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

function insertCodeService(): string {
  const db = database();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  const now = Date.now();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'code-test-mini', 'Bot Mini', 'hosting', 'code', 'VN', '-', '-', '-', 1, 19000, 19000, 'active', ?)`)
    .run(orderId, accountId, now);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, docker_container_id, infra_node_id)
    VALUES (?, ?, ?, 'Bot Mini', 'hosting', 'code', 'VN', '-', '-', '-', 'active', ?, ?, ?, ?)`)
    .run(serviceId, orderId, accountId, now, now + 30 * 86_400_000, `ctr-${serviceId.slice(0, 8)}`, nodeId);
  return serviceId;
}

function reportsFor(serviceId: string) {
  return database().query<{ category: string; summary: string; status: string }, [string]>(
    'SELECT category, summary, status FROM abuse_reports WHERE service_id = ? ORDER BY created_at',
  ).all(serviceId);
}

test('H1: provisionAgentServer payload carries code limits', async () => {
  const { provisionAgentServer } = await import('./mica-agent');
  const { buildCodeContainerLimits, codeEggById, codeTier, toAgentContainerLimits } = await import('./code-hosting');
  const egg = codeEggById('discord-bot-node')!;
  const tier = codeTier('mini');
  const limits = toAgentContainerLimits(buildCodeContainerLimits(egg, tier), tier);
  let body: Record<string, unknown> = {};
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    // Agent-response guard: id must be a Docker 64-hex id or the youki
    // id mica-<name> matching the request, like a real agent returns.
    return new Response(JSON.stringify({ id: `mica-${String(body.name)}`, name: body.name, ports: [] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  const node = database().query<never, [string]>('SELECT * FROM infra_nodes WHERE id = ?').get(nodeId) as never;
  await provisionAgentServer(node, {
    name: 'srv-test', egg: { id: egg.id }, resources: { cpu: 25, ramMb: 256, diskMb: 1024 },
    ports: [], limits,
  });
  const sent = body.limits as Record<string, unknown>;
  expect(sent.user).toBe('10001:10001');
  expect(sent.readonlyRootfs).toBe(true);
  expect(sent.capAdd).toEqual([]);
  expect(sent.pidsLimit).toBe(tier.pidsLimit);
  expect(sent.nofileSoft).toBe(tier.nofileSoft);
  expect(sent.tmpfsMb).toBe(tier.tmpfsMb);
  expect(sent.restartMaxRetry).toBe(tier.restartMaxRetry);
  expect(sent.egressMbps).toBe(tier.egressMbps);
  expect((sent.labels as Record<string, string>)['mica.egress-quota-gb']).toBe(String(tier.egressQuotaGbPerMonth));
});

test('H2: egress quota accumulation warns then stops + reports', async () => {
  const serviceId = insertCodeService();
  const t0 = Date.UTC(2026, 11, 10, 0, 0, 0);
  let tx = 0;
  let stopped = 0;
  const deps = {
    inspect: async (_n: unknown, cid: string) => cid === `ctr-${serviceId.slice(0, 8)}`
      ? { state: 'running', cpuPercent: 1, netRxBytes: 0, netTxBytes: tx, restartCount: 0 }
      : { state: 'exited', cpuPercent: 0, netRxBytes: 0, netTxBytes: 0, restartCount: 0 },
    stop: async () => { stopped++; },
  };
  await abuse.runCodeAbuseSweep(t0, deps); // baseline
  tx = 45 * 1024 ** 3; // 90% of mini 50GB
  // Spread over a long interval so the rate check does not fire first.
  const warn = await abuse.runCodeAbuseSweep(t0 + 10 * 86_400_000, deps);
  expect(warn.egressWarned).toBeGreaterThanOrEqual(1);
  expect(stopped).toBe(0);
  tx = 55 * 1024 ** 3; // over quota
  const over = await abuse.runCodeAbuseSweep(t0 + 11 * 86_400_000, deps);
  expect(over.egressStopped).toBeGreaterThanOrEqual(1);
  expect(stopped).toBe(1);
  const reports = reportsFor(serviceId);
  expect(reports.some((r) => r.summary.includes('egress-warn'))).toBe(true);
  expect(reports.some((r) => r.summary.includes('egress-exceeded') && r.status === 'actioned')).toBe(true);
});

test('H2: sustained egress rate above tier cap stops after 2 intervals', async () => {
  const serviceId = insertCodeService();
  const t0 = Date.UTC(2026, 11, 20, 0, 0, 0);
  let tx = 0;
  let stopped = 0;
  const deps = {
    inspect: async (_n: unknown, cid: string) => cid === `ctr-${serviceId.slice(0, 8)}`
      ? { state: 'running', cpuPercent: 1, netRxBytes: 0, netTxBytes: tx, restartCount: 0 }
      : { state: 'exited', cpuPercent: 0, netRxBytes: 0, netTxBytes: 0, restartCount: 0 },
    stop: async () => { stopped++; },
  };
  await abuse.runCodeAbuseSweep(t0, deps);
  // Mini cap 5 Mbps = 625KB/s; send 2MB/s for a minute, twice.
  tx += 120 * 1024 * 1024;
  await abuse.runCodeAbuseSweep(t0 + 60_000, deps);
  expect(stopped).toBe(0);
  tx += 120 * 1024 * 1024;
  const s = await abuse.runCodeAbuseSweep(t0 + 120_000, deps);
  expect(s.rateStopped).toBeGreaterThanOrEqual(1);
  expect(stopped).toBe(1);
  expect(reportsFor(serviceId).some((r) => r.summary.includes('egress-rate'))).toBe(true);
});

test('H2: mining CPU samples and crash loop produce reports / hold', async () => {
  const serviceId = insertCodeService();
  const t0 = Date.UTC(2026, 10, 5, 0, 0, 0);
  let restarts = 0;
  let stopped = 0;
  const deps = {
    // Mini cap 25% of a core; pinning at 24% = 96% of cap.
    inspect: async (_n: unknown, cid: string) => cid === `ctr-${serviceId.slice(0, 8)}`
      ? { state: 'running', cpuPercent: 24, netRxBytes: 0, netTxBytes: 0, restartCount: restarts }
      : { state: 'exited', cpuPercent: 0, netRxBytes: 0, netTxBytes: 0, restartCount: 0 },
    stop: async () => { stopped++; },
  };
  for (let i = 0; i <= 12; i++) {
    await abuse.runCodeAbuseSweep(t0 + i * 3 * 60_000, deps);
  }
  expect(reportsFor(serviceId).some((r) => r.category === 'mining')).toBe(true);
  restarts = 6; // 6 crashes inside the window
  const s = await abuse.runCodeAbuseSweep(t0 + 37 * 60_000, deps);
  expect(s.crashHeld).toBeGreaterThanOrEqual(1);
  expect(stopped).toBeGreaterThanOrEqual(1);
  expect(reportsFor(serviceId).some((r) => r.summary.includes('crash-loop'))).toBe(true);
});

test('bughunt8: stats-unavailable sample does not double-count egress', async () => {
  const serviceId = insertCodeService();
  const t0 = Date.UTC(2026, 11, 15, 0, 0, 0);
  let tx = 0;
  let statsOk = true;
  let stopped = 0;
  const deps = {
    inspect: async (_n: unknown, cid: string) => cid === `ctr-${serviceId.slice(0, 8)}`
      ? {
          state: 'running', cpuPercent: statsOk ? 1 : 0,
          netRxBytes: 0, netTxBytes: statsOk ? tx : 0,
          restartCount: 0, statsAvailable: statsOk,
        }
      : { state: 'exited', cpuPercent: 0, netRxBytes: 0, netTxBytes: 0, restartCount: 0 },
    stop: async () => { stopped++; },
  };
  await abuse.runCodeAbuseSweep(t0, deps); // baseline
  tx = 40 * 1024 ** 3; // 80% of mini 50GB, spread over days (no rate stop)
  await abuse.runCodeAbuseSweep(t0 + 10 * 86_400_000, deps);
  statsOk = false; // stats read fails: placeholder zeros
  await abuse.runCodeAbuseSweep(t0 + 10 * 86_400_000 + 60_000, deps);
  statsOk = true;
  tx = 40.1 * 1024 ** 3;
  const s = await abuse.runCodeAbuseSweep(t0 + 10 * 86_400_000 + 120_000, deps);
  // Before the fix the zero sample reset last_tx_counter and the whole
  // 40.1GB was counted again -> exceeded -> wrongful stop.
  expect(stopped).toBe(0);
  expect(s.egressStopped).toBe(0);
  const row = database().query<{ tx_bytes_period: number }, [string]>(
    'SELECT tx_bytes_period FROM code_usage_state WHERE service_id = ?',
  ).get(serviceId);
  expect(row!.tx_bytes_period).toBeLessThan(41 * 1024 ** 3);
});

test('bughunt8: egress power hold blocks restart until quota resets', async () => {
  const serviceId = insertCodeService();
  const now = Date.now();
  // No usage yet: no hold.
  expect(abuse.codeEgressPowerHold(serviceId, now)).toBeNull();
  const t0 = now - 60_000;
  let tx = 0;
  const deps = {
    inspect: async (_n: unknown, cid: string) => cid === `ctr-${serviceId.slice(0, 8)}`
      ? { state: 'running', cpuPercent: 1, netRxBytes: 0, netTxBytes: tx, restartCount: 0 }
      : { state: 'exited', cpuPercent: 0, netRxBytes: 0, netTxBytes: 0, restartCount: 0 },
    stop: async () => {},
  };
  await abuse.runCodeAbuseSweep(t0, deps);
  tx = 55 * 1024 ** 3; // over mini 50GB quota
  await abuse.runCodeAbuseSweep(now, deps);
  const hold = abuse.codeEgressPowerHold(serviceId, now);
  expect(hold).toContain('quota egress');
});
