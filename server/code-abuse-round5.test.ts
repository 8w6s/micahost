import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-codeabuse-r5-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
const originalFetch = globalThis.fetch;

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let abuse: typeof import('./code-abuse');
let hosting: typeof import('./code-hosting');
let accountId: number;
let nodeId: string;

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  abuse = await import('./code-abuse');
  hosting = await import('./code-hosting');
  const db = database();
  accountId = Number(db.query("INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', 'customer')")
    .run('coder5@example.test').lastInsertRowid);
  nodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, location, created_at, updated_at)
    VALUES (?, 'docker-1', 'docker', 'http://127.0.0.1:2375', ?, 'VN', 0, 0)`)
    .run(nodeId, 'x'.repeat(40));
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES ('code-r5-mini', 'hosting', 'code', 'Bot Mini', '-', '-', '-', '-', 9000, '[]', 1, 0, ?, 0)`)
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
    VALUES (?, ?, 'code-r5-mini', 'Bot Mini', 'hosting', 'code', 'VN', '-', '-', '-', 1, 9000, 9000, 'active', ?)`)
    .run(orderId, accountId, now);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, docker_container_id, infra_node_id)
    VALUES (?, ?, ?, 'Bot Mini', 'hosting', 'code', 'VN', '-', '-', '-', 'active', ?, ?, ?, ?)`)
    .run(serviceId, orderId, accountId, now, now + 30 * 86_400_000, `ctr-${serviceId.slice(0, 8)}`, nodeId);
  return serviceId;
}

test('round5 mining: 89% pin and 80% duty-cycle over 2h flag for review', () => {
  const t0 = Date.now();
  const at89 = Array.from({ length: 46 }, (_, i) => ({ at: t0 + i * 60_000, cpuPercentOfCap: 89 }));
  expect(hosting.evaluateSustainedCpu(at89).flagged).toBe(true);
  const duty = Array.from({ length: 121 }, (_, i) => ({
    at: t0 + i * 60_000, cpuPercentOfCap: (i % 45) < 36 ? 100 : 0,
  }));
  expect(hosting.evaluateSustainedCpu(duty).flagged).toBe(true);
  // A busy-but-legit worker averaging 60% stays unflagged.
  const busy = Array.from({ length: 121 }, (_, i) => ({ at: t0 + i * 60_000, cpuPercentOfCap: 60 }));
  expect(hosting.evaluateSustainedCpu(busy).flagged).toBe(false);
  // Idle for 80 minutes, then pinned: the trailing slice must flag
  // even though the full-window average is diluted.
  const idleThenPin = Array.from({ length: 126 }, (_, i) => ({
    at: t0 + i * 60_000, cpuPercentOfCap: i < 80 ? 2 : 97,
  }));
  expect(hosting.evaluateSustainedCpu(idleThenPin).flagged).toBe(true);
});

test('round5 panel sampler: restart counter-reset is charged, not free (docker-direct)', async () => {
  const serviceId = insertCodeService();
  const t0 = Date.UTC(2026, 11, 10, 0, 0, 0);
  let tx = 0;
  const deps = {
    inspect: async (_n: unknown, cid: string) => cid === `ctr-${serviceId.slice(0, 8)}`
      ? { state: 'running', cpuPercent: 1, netRxBytes: 0, netTxBytes: tx, restartCount: 0 }
      : { state: 'exited', cpuPercent: 0, netRxBytes: 0, netTxBytes: 0, restartCount: 0 },
    stop: async () => {},
  };
  await abuse.runCodeAbuseSweep(t0, deps); // baseline tx=0
  tx = 1_000_000;
  await abuse.runCodeAbuseSweep(t0 + 60_000, deps); // +1MB metered
  // Flood for a minute, restart just before the sweep: counter resets
  // to near zero. The invisible minute must be charged at least
  // elapsed x tier rate (60s x 5Mbps = 37.5MB), like the agent (F6).
  tx = 100;
  await abuse.runCodeAbuseSweep(t0 + 120_000, deps);
  const row = database().query<{ tx_bytes_period: number }, [string]>(
    'SELECT tx_bytes_period FROM code_usage_state WHERE service_id = ?',
  ).get(serviceId);
  expect(row!.tx_bytes_period).toBeGreaterThanOrEqual(1_000_000 + 37_500_000);
});

test('round5 panel sampler: ingress (RX) flood above tier rate stops too', async () => {
  const serviceId = insertCodeService();
  const t0 = Date.UTC(2026, 11, 20, 0, 0, 0);
  let rx = 0;
  let stopped = 0;
  const deps = {
    inspect: async (_n: unknown, cid: string) => cid === `ctr-${serviceId.slice(0, 8)}`
      ? { state: 'running', cpuPercent: 1, netRxBytes: rx, netTxBytes: 0, restartCount: 0 }
      : { state: 'exited', cpuPercent: 0, netRxBytes: 0, netTxBytes: 0, restartCount: 0 },
    stop: async () => { stopped++; },
  };
  await abuse.runCodeAbuseSweep(t0, deps);
  rx += 120 * 1024 * 1024; // 2MB/s download vs 5Mbps cap, twice
  await abuse.runCodeAbuseSweep(t0 + 60_000, deps);
  rx += 120 * 1024 * 1024;
  const s = await abuse.runCodeAbuseSweep(t0 + 120_000, deps);
  expect(s.rateStopped).toBeGreaterThanOrEqual(1);
  expect(stopped).toBe(1);
});

test('round5 eggs: bun installs ignore lifecycle scripts, no full-install fallback', () => {
  for (const id of hosting.CODE_EGG_IDS) {
    const egg = hosting.codeEggById(id)!;
    expect(hosting.validateCodeEgg(egg)).toEqual([]);
    if (egg.installScript.includes('bun install')) {
      expect(egg.installScript).toContain('--ignore-scripts');
      expect(egg.installScript).not.toContain('|| timeout');
    }
    if (egg.installScript.includes('npm install')) {
      expect(egg.installScript).toContain('--ignore-scripts');
    }
  }
  // validateCodeEgg itself refuses a script-running install.
  const egg = JSON.parse(JSON.stringify(hosting.codeEggById('bun-bot')!));
  egg.installScript = 'timeout 300 bun install --production';
  expect(hosting.validateCodeEgg(egg).join(' ')).toContain('ignore-scripts');
});

test('round5 env: loader/registry hijack keys blocked panel-side too', () => {
  for (const key of [
    'PYTHONPATH', 'PYTHONHOME', 'JAVA_TOOL_OPTIONS', 'GIT_SSH_COMMAND',
    'SSLKEYLOGFILE', 'npm_config_script_shell', 'PIP_INDEX_URL', 'VIRTUAL_ENV',
    'NODE_OPTIONS', 'LD_PRELOAD', 'BUN_CONFIG_REGISTRY',
  ]) {
    expect(hosting.isBlockedCodeEnvKey(key)).toBe(true);
  }
  expect(hosting.isBlockedCodeEnvKey('DISCORD_TOKEN')).toBe(false);
});

test('round5 docker-direct: hardening caps enforced before any daemon call', async () => {
  const { provisionDockerContainer } = await import('./docker');
  const egg = hosting.codeEggById('discord-bot-node')!;
  const tier = hosting.codeTier('free'); // 0.1 vCPU / 256MB / 512MB
  const hardening = hosting.buildCodeContainerLimits(egg, tier) as any;
  expect(hardening.ulimits).toContainEqual({ Name: 'nofile', Soft: 256, Hard: 256 });
  expect(hardening.ulimits).toContainEqual({ Name: 'core', Soft: 0, Hard: 0 });
  let fetches = 0;
  globalThis.fetch = (async () => { fetches++; throw new Error('must not be called'); }) as unknown as typeof fetch;
  const node = database().query<never, [string]>('SELECT * FROM infra_nodes WHERE id = ?').get(nodeId) as never;
  await expect(provisionDockerContainer(node, {
    name: 'mica-r5', image: 'node:22-slim', memoryMb: 65_536,
    nanoCpus: 64_000_000_000, diskMb: 1_048_576, hardening,
  })).rejects.toThrow(/code|tier|giới hạn/i);
  expect(fetches).toBe(0);
  globalThis.fetch = originalFetch;
});

test('round5 docs/toS name the destination + ingress policy', () => {
  const doc = readFileSync(join(import.meta.dir, '..', 'docs', 'code-hosting.md'), 'utf8');
  expect(doc).toContain('169.254');
  expect(hosting.CODE_TOS_RULES_VI.map((r) => r.body).join(' ')).toContain('25');
});
