import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Bughunt28 (2026-12-27): adversarial pass over comp7's detail-page
// entry pricing / no-sleep copy.
//  1. Rust is egg-tagged sleep:none ("Không tự ngủ (raid/wipe vẫn diễn
//     ra)") and comp7's noSleepFact promises pay-per-running-hour with
//     manual panel stop — but pay-by-play forces sleep-settings
//     enabled=1 and the tick idle-slept EVERY enabled service after
//     idle_minutes of no detected players, Rust included. Metering
//     must continue; idle auto-sleep must not fire for sleep:none.
//  2. The pay/session facts quoted the smallest preset even when that
//     preset's product was disabled/broken and only a larger preset
//     was actually orderable/session-bookable (entry-price bait), and
//     the first-session promo was keyed on that same unbookable entry.
//  3. The facts never said pay-by-play: a monthly buyer stopping the
//     server in the panel does NOT stop the monthly fee, and the
//     world-keeping (disk) fee only exists on pay-by-play.

const dbPath = join(tmpdir(), `micahost-bughunt28-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let sleep: typeof import('./shop/sleep');
let accountId: number;
let nodeId: string;

const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);
const MIN = 60_000;
const containers = new Map<string, { state: string; startedAt: string }>();
const powerCalls: string[] = [];

function fakeDeps(): import('./shop/sleep').SleepDeps {
  return {
    inspect: async (_node, containerId) => {
      const c = containers.get(containerId) ?? { state: 'exited', startedAt: '' };
      return {
        id: containerId, name: containerId, state: c.state as never, statusText: c.state,
        startedAt: c.startedAt, image: 'test', ipAddress: '', cpuPercent: 1,
        memoryUsedBytes: 0, memoryLimitBytes: 0, netRxBytes: 0, netTxBytes: 0,
        hostPort: 28015, containerPort: 28015,
      };
    },
    power: async (_node, containerId, action) => {
      powerCalls.push(`${containerId}:${action}`);
      const c = containers.get(containerId) ?? { state: 'exited', startedAt: '' };
      c.state = action === 'start' ? 'running' : 'exited';
      containers.set(containerId, c);
    },
    logs: async () => '',
    queryPlayers: async () => null,
    sendCommand: async () => {},
    notify: () => {},
    discordWake: () => {},
  };
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  sleep = await import('./shop/sleep');
  const db = database();
  accountId = Number(db.query("INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, 'test', 'customer', 100000)")
    .run('hunt28@example.test').lastInsertRowid);
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES ('rust-8gb', 'hosting', 'game', 'Rust — 8GB', '2 vCPU', '8 GB', '40 GB', '-', 169000, '["SG"]', 1, 0, ?, 0)`)
    .run(JSON.stringify({ eggId: 'rust', billingType: 'pay_by_play', dockerImage: 'example/rust@sha256:abc' }));
  nodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, enabled, created_at, updated_at)
    VALUES (?, 'test-node', 'docker', 'unix:///tmp/docker.sock', 1, 0, 0)`).run(nodeId);
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('sleep:none (Rust) pay-by-play: tick meters running hours, never idle-sleeps', async () => {
  const db = database();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  const containerId = `ctr-${serviceId.slice(0, 8)}`;
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'rust-8gb', 'Rust — 8GB', 'hosting', 'game', 'SG', '2 vCPU', '8 GB', '40 GB', 1, 169000, 169000, 'active', ?)`)
    .run(orderId, accountId, T0);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, docker_container_id, infra_node_id, ip_address)
    VALUES (?, ?, ?, 'Rust — 8GB', 'hosting', 'game', 'SG', '2 vCPU', '8 GB', '40 GB', 'active', ?, ?, ?, ?, '127.0.0.1')`)
    .run(serviceId, orderId, accountId, T0, T0 + 30 * 86_400_000, containerId, nodeId);
  containers.set(containerId, { state: 'running', startedAt: new Date(T0).toISOString() });

  const deps = fakeDeps();
  const on = await sleep.setSleepSettings(serviceId, accountId, { enabled: true, idleMinutes: 15 }, T0, deps);
  expect(on.billingType).toBe('pay_by_play');
  // No idle countdown for a no-auto-sleep game.
  expect(on.sleepAt).toBeNull();
  expect(on.countdownSeconds).toBeNull();

  // 40 idle minutes (no players detected): metering charges the
  // completed 15-min blocks (8GB = 680/h -> 170/block) but the
  // container is NOT stopped for idleness.
  await sleep.runSleepTick(T0 + 40 * MIN, deps);
  const after = sleep.getSleepStatus(serviceId, T0 + 40 * MIN)!;
  expect(after.state).toBe('awake');
  expect(after.sleepReason).toBeNull();
  expect(powerCalls.filter((c) => c.startsWith(containerId))).toEqual([]);
  const balance = db.query<{ balance: number }, [number]>(
    'SELECT balance FROM accounts WHERE id = ?').get(accountId)!.balance;
  expect(balance).toBeLessThan(100_000);
});

test('detail pay/session facts quote smallest buyable preset, promo keyed on it', () => {
  const page = readFileSync(join(import.meta.dir, '../src/pages/games/[slug].astro'), 'utf8');
  // Fact preset selection must skip presets whose product is not
  // orderable/session-bookable when a larger preset is.
  expect(page).toContain('payFactPreset');
  expect(page).toContain('sessionFactPreset');
  expect(page).not.toContain('const preset = byRam[0]; const product = productForPreset(preset); return fmt(game.sleep');
  expect(page).toContain('sessionFactPreset.ramMb <= 4096');
});

test('pay facts are qualified as pay-by-play; promo is once per account (VI+EN)', () => {
  const vi = readFileSync(join(import.meta.dir, '../src/lib/locales/surfaces-vi.ts'), 'utf8');
  expect(vi).toContain('Ở gói trả theo giờ chơi');
  expect(vi).toContain('một lần/tài khoản');
  const en = readFileSync(join(import.meta.dir, '../src/lib/locales/surfaces-en.ts'), 'utf8');
  expect(en).toContain('On pay-by-play');
  expect(en).toContain('once per account');
});
