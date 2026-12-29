import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-sleep-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;

let database: typeof import('../accounts').database;
let closeDatabase: typeof import('../accounts').closeDatabase;
let sleep: typeof import('./sleep');
let accountId: number;
let nodeId: string;

const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);
const MIN = 60_000;

/* Fake Docker core: container state per container id. */
const containers = new Map<string, { state: string; startedAt: string; net: number }>();
const powerCalls: string[] = [];
const sentCommands: string[] = [];
const notifications: string[] = [];
const discordWakes: string[] = [];
let fakeLogs = '';
let fakePlayers: number | null = null;

function fakeDeps(): import('./sleep').SleepDeps {
  return {
    inspect: async (_node, containerId) => {
      const c = containers.get(containerId) ?? { state: 'exited', startedAt: '', net: 0 };
      return {
        id: containerId, name: containerId, state: c.state as never, statusText: c.state,
        startedAt: c.startedAt, image: 'test', ipAddress: '', cpuPercent: 1,
        memoryUsedBytes: 0, memoryLimitBytes: 0, netRxBytes: c.net, netTxBytes: 0,
        hostPort: 25565, containerPort: 25565,
      };
    },
    power: async (_node, containerId, action) => {
      powerCalls.push(`${containerId}:${action}`);
      const c = containers.get(containerId) ?? { state: 'exited', startedAt: '', net: 0 };
      c.state = action === 'start' ? 'running' : 'exited';
      if (action === 'start') c.startedAt = new Date().toISOString();
      containers.set(containerId, c);
    },
    logs: async () => fakeLogs,
    queryPlayers: async () => fakePlayers,
    sendCommand: async (_node, _id, command) => { sentCommands.push(command); },
    notify: (_accountId, subject) => { notifications.push(subject); },
    discordWake: (info) => { discordWakes.push(`${info.source}:${info.productName}`); },
  };
}

let serviceSeq = 0;
function insertService(opts: { balance?: number; monthly?: number; status?: string; expiresAt?: number; running?: boolean; productId?: string } = {}) {
  serviceSeq += 1;
  const db = database();
  // Isolate tests: the tick scans every enabled service on the shared account.
  try { db.query('UPDATE service_sleep_settings SET enabled = 0').run(); } catch {}
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  const containerId = `ctr-${serviceId.slice(0, 8)}`;
  db.query('UPDATE accounts SET balance = ? WHERE id = ?').run(opts.balance ?? 100_000, accountId);
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'sleep-test', 'Minecraft Test', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', 1, ?, ?, 'active', ?)`)
    .run(orderId, accountId, opts.monthly ?? 72_000, opts.monthly ?? 72_000, T0);
  if (opts.productId) database().query('UPDATE orders SET product_id = ? WHERE id = ?').run(opts.productId, orderId);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, docker_container_id, infra_node_id, ip_address)
    VALUES (?, ?, ?, 'Minecraft Test', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', ?, ?, ?, ?, ?, ?)`)
    .run(serviceId, orderId, accountId, opts.status ?? 'active', T0, opts.expiresAt ?? T0 + 30 * 86_400_000, containerId, nodeId, `203.0.113.${9 + serviceSeq}`);
  /* Paid invoice for the current period (M1: conversion credit is based
     on amounts actually paid, so the seed must have paid one). */
  const expiresAt = opts.expiresAt ?? T0 + 30 * 86_400_000;
  db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, due_at, paid_at, period_start, period_end)
    VALUES (?, ?, ?, ?, ?, 'paid', ?, ?, ?, ?)`)
    .run(crypto.randomUUID(), orderId, accountId, `MICA-TEST-${serviceId.slice(0, 6)}`,
      opts.monthly ?? 72_000, expiresAt - 30 * 86_400_000, expiresAt - 30 * 86_400_000,
      expiresAt - 30 * 86_400_000, expiresAt);
  containers.set(containerId, {
    state: opts.running === false ? 'exited' : 'running',
    startedAt: new Date(T0).toISOString(), net: 0,
  });
  return { serviceId, containerId, orderId };
}

const balance = () => database().query<{ balance: number }, [number]>(
  'SELECT balance FROM accounts WHERE id = ?').get(accountId)!.balance;
const ledger = (serviceId: string) => database().query<{ amount_vnd: number; idempotency_key: string }, [string]>(
  'SELECT amount_vnd, idempotency_key FROM service_usage_ledger WHERE service_id = ? ORDER BY period_start').all(serviceId);

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('../accounts'));
  sleep = await import('./sleep');
  const db = database();
  accountId = Number(db.query("INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, 'test', 'customer', 100000)")
    .run('sleep@example.test').lastInsertRowid);
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('sleep-test', 'hosting', 'game', 'Minecraft Test', '-', '-', '-', '-', 72000, '[]', 0, 0, 0)`).run();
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

test('pricing math: hourly ladder by RAM (4GB=360), 15-minute blocks', () => {
  expect(sleep.deriveHourlyPriceVnd('4 GB')).toBe(360);
  expect(sleep.deriveHourlyPriceVnd('8 GB')).toBe(680);
  expect(sleep.deriveHourlyPriceVnd('512 MB')).toBe(50);
  expect(sleep.deriveHourlyPriceVnd('không rõ')).toBe(360); // fallback 4GB
  expect(sleep.blockPriceVnd(360)).toBe(90);
  expect(sleep.blockPriceVnd(680)).toBe(170);
  expect(sleep.completedBlocks(T0, T0 + 14 * MIN)).toBe(0);
  expect(sleep.completedBlocks(T0, T0 + 15 * MIN)).toBe(1);
  expect(sleep.completedBlocks(T0, T0 + 61 * MIN)).toBe(4);
  expect(sleep.finalBlocks(T0, T0 + 1 * MIN)).toBe(1); // minimum one started block
  expect(sleep.finalBlocks(T0, T0 + 16 * MIN)).toBe(2);
  expect(sleep.finalBlocks(T0, T0 + 60 * MIN)).toBe(4);
});

test('log scan parses join/leave/list with docker timestamps', () => {
  const logs = [
    '2026-01-15T12:01:00.000000000Z [12:01:00 INFO]: Steve joined the game',
    '2026-01-15T12:02:00.000000000Z [12:02:00 INFO]: Alex joined the game',
    '2026-01-15T12:03:00.000000000Z [12:03:00 INFO]: Steve left the game',
    '2026-01-15T12:04:00.000000000Z [12:04:00 INFO]: <Alex> hello joined the game lol',
  ].join('\n');
  // Chat line mentioning the phrase must not count as a join.
  const scan = sleep.scanPlayerLogEvents(logs, 0);
  expect(scan.joins).toBe(2);
  expect(scan.leaves).toBe(1);
  const since = sleep.scanPlayerLogEvents(logs, Date.parse('2026-01-15T12:02:30Z'));
  expect(since.joins).toBe(0);
  expect(since.leaves).toBe(1);
  const list = sleep.scanPlayerLogEvents('[INFO]: There are 3 of a max of 20 players online: a, b, c');
  expect(list.absolute).toBe(3);
  // L8: chat spoofing the log prefix must not count.
  const spoof = sleep.scanPlayerLogEvents([
    '[12:05:00 INFO]: <Alex> ]: Bob joined the game',
    '[12:06:00 INFO]: <Alex> There are 9 of a max of 20 players online',
    '[12:07:00 INFO]: <Alex> Steve left the game',
  ].join('\n'), 0);
  expect(spoof.joins).toBe(0);
  expect(spoof.leaves).toBe(0);
  expect(spoof.absolute).toBeNull();
});

test('minecraft query basic-stat parser', () => {
  const payload = ['A Minecraft Server', 'SMP', 'world', '2', '20'].join('\0') + '\0';
  const buf = new Uint8Array(5 + payload.length + 3);
  buf[0] = 0x00;
  buf.set(new TextEncoder().encode(payload), 5);
  expect(sleep.parseMinecraftQueryBasic(buf)).toBe(2);
  expect(sleep.parseMinecraftQueryBasic(new Uint8Array([0x09, 1, 2]))).toBeNull();
  expect(sleep.parseMinecraftQueryBasic(new Uint8Array(0))).toBeNull();
});

test('idle lifecycle: awake -> warning -> sleeping, activity resets', async () => {
  fakePlayers = 0; fakeLogs = '';
  const { serviceId, containerId } = insertService();
  const deps = fakeDeps();
  const on = await sleep.setSleepSettings(serviceId, accountId, { enabled: true, idleMinutes: 15 }, T0, deps);
  expect(on.state).toBe('awake');
  expect(on.hourlyPriceVnd).toBe(360);
  expect(on.blockPriceVnd).toBe(90);

  // 9 min idle: still awake, no warning yet (warning window = last 5 min).
  await sleep.runSleepTick(T0 + 9 * MIN, deps);
  expect(sleep.getSleepStatus(serviceId, T0 + 9 * MIN)!.state).toBe('awake');

  // 11 min idle: warning state + console say, countdown running.
  await sleep.runSleepTick(T0 + 11 * MIN, deps);
  const warned = sleep.getSleepStatus(serviceId, T0 + 11 * MIN)!;
  expect(warned.state).toBe('idle_warning');
  expect(warned.countdownSeconds).toBe(4 * 60);
  expect(sentCommands.some((c) => c.startsWith('say [Micahost]'))).toBe(true);

  // A player joins: back to awake, idle clock resets.
  fakePlayers = 1;
  await sleep.runSleepTick(T0 + 12 * MIN, deps);
  expect(sleep.getSleepStatus(serviceId, T0 + 12 * MIN)!.state).toBe('awake');
  fakePlayers = 0;
  await sleep.runSleepTick(T0 + 20 * MIN, deps); // 8 min since activity
  expect(sleep.getSleepStatus(serviceId, T0 + 20 * MIN)!.state).toBe('awake');

  // 15 min after last activity (T0+12): sleeps, container stopped, billed
  // for started blocks: session T0..T0+27 = 2 blocks (1 completed at +15
  // charged by tick, final partial at sleep) = 180 VND.
  const before = balance();
  await sleep.runSleepTick(T0 + 27 * MIN, deps);
  const slept = sleep.getSleepStatus(serviceId, T0 + 27 * MIN)!;
  expect(slept.state).toBe('sleeping');
  expect(slept.sleepReason).toBe('idle');
  expect(containers.get(containerId)!.state).toBe('exited');
  expect(before - balance()).toBe(90); // only final block here; first was charged at +15 tick... see below
  expect(ledger(serviceId).map((r) => r.amount_vnd)).toEqual([90, 90]);
  expect(slept.totalCostVnd).toBe(180);
});

test('wake from panel, metering idempotent across repeated ticks (restart-safe)', async () => {
  fakePlayers = 2; fakeLogs = '';
  const { serviceId } = insertService({ running: false });
  const deps = fakeDeps();
  await sleep.setSleepSettings(serviceId, accountId, { enabled: true, idleMinutes: 15 }, T0, deps);
  expect(sleep.getSleepStatus(serviceId, T0)!.state).toBe('sleeping');

  const woke = await sleep.wakeService(serviceId, accountId, T0 + MIN, deps);
  expect(woke.state).toBe('awake');

  const startBalance = balance();
  // Tick at +16 (1 completed block), then repeat the same tick and an
  // earlier tick: no double charge.
  await sleep.runSleepTick(T0 + 16 * MIN, deps);
  await sleep.runSleepTick(T0 + 16 * MIN, deps);
  await sleep.runSleepTick(T0 + 17 * MIN, deps);
  expect(startBalance - balance()).toBe(90);
  expect(ledger(serviceId)).toHaveLength(1);

  // Sleep manually at +20: final partial block charged once.
  const slept = await sleep.sleepServiceNow(serviceId, accountId, T0 + 20 * MIN, deps);
  expect(slept.state).toBe('sleeping');
  expect(startBalance - balance()).toBe(180);
  expect(ledger(serviceId)).toHaveLength(2);
  // Sleeping again is a no-op, no extra charge.
  await sleep.sleepServiceNow(serviceId, accountId, T0 + 21 * MIN, deps);
  expect(startBalance - balance()).toBe(180);
});

test('never wakes when suspended or expired; tick force-sleeps them', async () => {
  fakePlayers = 5; fakeLogs = '';
  const deps = fakeDeps();
  const suspended = insertService({ status: 'suspended', running: false });
  database().query("INSERT INTO service_sleep_settings (service_id, enabled, state, updated_at) VALUES (?, 1, 'sleeping', ?)")
    .run(suspended.serviceId, T0);
  await expect(sleep.wakeService(suspended.serviceId, accountId, T0, deps)).rejects.toThrow('tạm ngưng');
  expect(powerCalls.some((c) => c === `${suspended.containerId}:start`)).toBe(false);

  const expired = insertService({ expiresAt: T0 + 10 * MIN });
  await sleep.setSleepSettings(expired.serviceId, accountId, { enabled: true }, T0, deps);
  // Past expiry while container still running: tick stops it, bills only
  // up to expiry (10 min = 1 started block), state sleeping.
  const before = balance();
  await sleep.runSleepTick(T0 + 40 * MIN, deps);
  const st = sleep.getSleepStatus(expired.serviceId, T0 + 40 * MIN)!;
  expect(st.state).toBe('sleeping');
  expect(st.sleepReason).toBe('expired');
  expect(containers.get(expired.containerId)!.state).toBe('exited');
  expect(before - balance()).toBe(90);
  await expect(sleep.wakeService(expired.serviceId, accountId, T0 + 41 * MIN, deps)).rejects.toThrow('hết hạn');
});

test('low balance: warns, then sleeps instead of going negative; wake blocked until top-up', async () => {
  fakePlayers = 1; fakeLogs = '';
  const deps = fakeDeps();
  // Balance covers exactly one 90 VND block.
  const { serviceId } = insertService({ balance: 90, running: false });
  await sleep.setSleepSettings(serviceId, accountId, { enabled: true }, T0, deps);
  await sleep.wakeService(serviceId, accountId, T0, deps);
  const notesBefore = notifications.length;
  // H3: as soon as the next block is unaffordable the tick sleeps — no
  // extra forgiven 15-minute block.
  await sleep.runSleepTick(T0 + 15 * MIN, deps); // block 1 charged, balance 0 -> sleep
  expect(balance()).toBe(0);
  expect(notifications.length).toBeGreaterThan(notesBefore);
  const st = sleep.getSleepStatus(serviceId, T0 + 15 * MIN)!;
  expect(st.state).toBe('sleeping');
  expect(st.sleepReason).toBe('low_balance');
  expect(balance()).toBe(0); // never negative
  expect(ledger(serviceId).map((r) => r.amount_vnd)).toEqual([90]);
  await expect(sleep.wakeService(serviceId, accountId, T0 + 31 * MIN, deps)).rejects.toThrow('Ví cần tối thiểu');
  database().query('UPDATE accounts SET balance = 5000 WHERE id = ?').run(accountId);
  const woke = await sleep.wakeService(serviceId, accountId, T0 + 32 * MIN, deps);
  expect(woke.state).toBe('awake');
});

test('external panel stop/start reconciles; disabling finalizes metering', async () => {
  fakePlayers = 1; fakeLogs = '';
  const deps = fakeDeps();
  const { serviceId, containerId } = insertService();
  await sleep.setSleepSettings(serviceId, accountId, { enabled: true }, T0, deps);
  const before = balance();
  // Owner presses Stop in the panel (container stops outside sleep flow).
  containers.get(containerId)!.state = 'exited';
  await sleep.runSleepTick(T0 + 5 * MIN, deps);
  expect(sleep.getSleepStatus(serviceId, T0 + 5 * MIN)!.state).toBe('sleeping');
  expect(before - balance()).toBe(90); // minimum one block

  // Owner presses Start: tick adopts the session and meters from start.
  const c = containers.get(containerId)!;
  c.state = 'running';
  c.startedAt = new Date(T0 + 10 * MIN).toISOString();
  await sleep.runSleepTick(T0 + 11 * MIN, deps);
  expect(sleep.getSleepStatus(serviceId, T0 + 11 * MIN)!.state).toBe('awake');

  const off = await sleep.setSleepSettings(serviceId, accountId, { enabled: false }, T0 + 12 * MIN, deps);
  expect(off.enabled).toBe(false);
  expect(before - balance()).toBe(180); // second session minimum block
});

test('catch-up cap: long downtime does not produce a shock bill', async () => {
  fakePlayers = 1; fakeLogs = '';
  const deps = fakeDeps();
  const { serviceId } = insertService({ balance: 10_000_000 });
  await sleep.setSleepSettings(serviceId, accountId, { enabled: true }, T0, deps);
  const before = balance();
  // Scheduler down for 7 days while container kept running.
  await sleep.runSleepTick(T0 + 7 * 24 * 60 * MIN, deps);
  expect(before - balance()).toBe(sleep.SLEEP_MAX_CATCHUP_BLOCKS * 90);
});

test('settings validation', async () => {
  const { serviceId } = insertService();
  const deps = fakeDeps();
  await expect(sleep.setSleepSettings(serviceId, accountId, { enabled: true, idleMinutes: 1 }, T0, deps)).rejects.toThrow('Thời gian chờ ngủ');
  await expect(sleep.setSleepSettings(serviceId, accountId, { enabled: true, idleMinutes: 999 }, T0, deps)).rejects.toThrow('Thời gian chờ ngủ');
  await expect(sleep.setSleepSettings(serviceId, accountId + 999, { enabled: true }, T0, deps)).rejects.toThrow('Không tìm thấy');
});

test('spending cap: default = approved RAM cap, custom cap sleeps and blocks wake', async () => {
  fakePlayers = 1; fakeLogs = '';
  const deps = fakeDeps();
  // Default cap is the approved 4GB cap (95_000), not the order's
  // monthly_price snapshot (72_000 in this fixture).
  const def = insertService({ balance: 500_000 });
  const on = await sleep.setSleepSettings(def.serviceId, accountId, { enabled: true }, T0, deps);
  expect(on.spendingCapVnd).toBe(95_000);
  expect(on.spendingCapSetting).toBeNull();
  expect(on.capIsDefault).toBe(true);
  await sleep.setSleepSettings(def.serviceId, accountId, { enabled: false }, T0, deps);

  // Custom cap of exactly one block: second block is forgiven, server
  // sleeps with spending_cap reason despite a healthy wallet.
  const { serviceId } = insertService({ balance: 500_000, running: false });
  await sleep.setSleepSettings(serviceId, accountId, { enabled: true, spendingCapVnd: 90 }, T0, deps);
  await sleep.wakeService(serviceId, accountId, T0, deps);
  await sleep.runSleepTick(T0 + 15 * MIN, deps); // block 1 charged, cap reached -> sleep (H3)
  const st = sleep.getSleepStatus(serviceId, T0 + 15 * MIN)!;
  expect(st.capRemainingVnd).toBe(0);
  expect(st.state).toBe('sleeping');
  expect(st.sleepReason).toBe('spending_cap');
  expect(ledger(serviceId).map((r) => r.amount_vnd)).toEqual([90]);
  await expect(sleep.wakeService(serviceId, accountId, T0 + 31 * MIN, deps)).rejects.toThrow('trần ngân sách');
  // Raising the cap unblocks wake.
  await sleep.setSleepSettings(serviceId, accountId, { enabled: true, spendingCapVnd: 0 }, T0 + 31 * MIN, deps);
  const woke = await sleep.wakeService(serviceId, accountId, T0 + 32 * MIN, deps);
  expect(woke.state).toBe('awake');
  expect(woke.spendingCapVnd).toBe(0); // unlimited
});

test('wake-on-join hook: wakes sleeping, no-ops awake, never wakes suspended', async () => {
  fakePlayers = 0; fakeLogs = '';
  const deps = fakeDeps();
  const { serviceId, containerId } = insertService({ balance: 50_000, running: false });
  await sleep.setSleepSettings(serviceId, accountId, { enabled: true }, T0, deps);
  const joined = await sleep.requestWakeOnJoin(serviceId, 'proxy', T0 + MIN, deps);
  expect(joined.accepted).toBe(true);
  expect(joined.state).toBe('awake');
  expect(joined.etaSeconds).toBe(25);
  expect(joined.motd).toContain('đang ngủ');
  expect(containers.get(containerId)!.state).toBe('running');
  const again = await sleep.requestWakeOnJoin(serviceId, 'proxy', T0 + 2 * MIN, deps);
  expect(again.accepted).toBe(true);
  expect(again.etaSeconds).toBe(0);

  const suspended = insertService({ status: 'suspended', running: false });
  database().query("INSERT INTO service_sleep_settings (service_id, enabled, state, updated_at) VALUES (?, 1, 'sleeping', ?)")
    .run(suspended.serviceId, T0);
  const blocked = await sleep.requestWakeOnJoin(suspended.serviceId, 'public_page', T0, deps);
  expect(blocked.accepted).toBe(false);
  expect(powerCalls.some((c) => c === `${suspended.containerId}:start`)).toBe(false);
  expect(sleep.sleepingMotd('SMP', 'en')).toContain('is sleeping');
});

/* ------------------------------------------------------------------ */
/* Round 2: pay-by-play plan type, disk fee, per-minute metering       */
/* ------------------------------------------------------------------ */

const DAY = 86_400_000;

test('conversion credit math + disk fee derivation (pure)', () => {
  // 72.000/month, 15 of 30 days left -> half back.
  expect(sleep.conversionCreditVnd(72_000, T0 + 15 * DAY, T0)).toBe(36_000);
  expect(sleep.conversionCreditVnd(72_000, T0 + 30 * DAY, T0)).toBe(72_000);
  expect(sleep.conversionCreditVnd(72_000, T0 - DAY, T0)).toBe(0); // expired: nothing left
  expect(sleep.conversionCreditVnd(72_000, T0 + 400 * DAY, T0)).toBe(72_000 * 12); // cap 12 months
  expect(sleep.deriveDiskFeeMonthlyVnd('4 GB')).toBe(5_000); // 1k nền + 1k/GB
  expect(sleep.deriveDiskFeeMonthlyVnd('2 GB')).toBe(3_000);
  expect(sleep.deriveDiskFeeMonthlyVnd('16 GB')).toBe(17_000);
  expect(sleep.diskDailyVnd(5_000)).toBe(167); // ceil(5000/30)
  expect(sleep.diskFeeWaived(30 * 3600)).toBe(true); // thức ≥30h/30 ngày
  expect(sleep.diskFeeWaived(29 * 3600)).toBe(false);
  expect(sleep.diskDaysDue(T0, T0 + 30 * MIN, true)).toBe(0); // grace hour
  expect(sleep.diskDaysDue(T0, T0 + 2 * 60 * MIN, true)).toBe(1); // partial day > 1h
  expect(sleep.diskDaysDue(T0, T0 + 2 * DAY + 30 * MIN, false)).toBe(2);
  expect(sleep.diskDaysDue(T0, T0 + 2 * DAY + 2 * 60 * MIN, true)).toBe(3);
});

test('convert to pay-by-play: credit, no renewal invoice, no double credit, expiry no longer blocks', async () => {
  fakePlayers = 1; fakeLogs = '';
  const deps = fakeDeps();
  const shop = await import('../shop');
  // 15 days left of a 72.000 month, wallet 10.000.
  const { serviceId, orderId } = insertService({ balance: 10_000, expiresAt: T0 + 15 * DAY, running: false });
  const before = sleep.getSleepStatus(serviceId, T0)!;
  expect(before.billingType).toBe('monthly');
  expect(before.conversionCreditVnd).toBe(36_000);
  expect(before.doubleBillingWarning).toBe(false); // not enabled yet

  // An unpaid renewal invoice exists for the next period.
  const invoiceId = crypto.randomUUID();
  database().query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, due_at, period_start, period_end)
    VALUES (?, ?, ?, 'MICA-TEST-1', 72000, 'unpaid', ?, ?, ?)`)
    .run(invoiceId, orderId, accountId, T0 + 15 * DAY, T0 + 15 * DAY, T0 + 45 * DAY);

  const { status, creditVnd } = await sleep.convertToPayByPlay(serviceId, accountId, T0, deps);
  expect(creditVnd).toBe(36_000);
  expect(balance()).toBe(46_000);
  expect(status.billingType).toBe('pay_by_play');
  expect(status.enabled).toBe(true);
  expect(status.doubleBillingWarning).toBe(false);
  expect(status.diskFeeMonthlyVnd).toBe(5_000);
  expect(status.diskDailyVnd).toBe(167);
  // Renewal invoice cancelled: monthly fee can never be billed again.
  const invoice = database().query<{ status: string }, [string]>(
    'SELECT status FROM invoices WHERE id = ?').get(invoiceId)!;
  expect(invoice.status).toBe('cancelled');

  // Double conversion throws and does not credit again.
  await expect(sleep.convertToPayByPlay(serviceId, accountId, T0, deps)).rejects.toThrow('đã ở gói');
  expect(balance()).toBe(46_000);

  // Renewal scheduler + expiry suspension skip pay-by-play entirely, even
  // long past the old monthly expiry: no double-billing, no suspension.
  shop.issueRenewalInvoices(T0 + 60 * DAY, 7);
  const orderInvoices = database().query<{ status: string }, [string]>(
    'SELECT status FROM invoices WHERE order_id = ?').all(orderId);
  expect(orderInvoices).toEqual([{ status: 'paid' }, { status: 'cancelled' }]); // no new renewal invoice
  shop.suspendExpiredServices(T0 + 60 * DAY, 0);
  const svc = database().query<{ status: string }, [string]>(
    'SELECT status FROM services WHERE id = ?').get(serviceId)!;
  expect(svc.status).toBe('active');

  // Wake still works after the old expiry (wallet governs now).
  const woke = await sleep.wakeService(serviceId, accountId, T0 + 60 * DAY, deps);
  expect(woke.state).toBe('awake');

  // Pay-by-play cannot disable auto-sleep back into a free monthly server.
  await expect(sleep.setSleepSettings(serviceId, accountId, { enabled: false }, T0 + 60 * DAY, deps))
    .rejects.toThrow('luôn bật tự ngủ');
});

test('monthly service with auto-sleep on warns about double-billing', async () => {
  const deps = fakeDeps();
  const { serviceId } = insertService({ balance: 50_000 });
  const on = await sleep.setSleepSettings(serviceId, accountId, { enabled: true }, T0, deps);
  expect(on.billingType).toBe('monthly');
  expect(on.doubleBillingWarning).toBe(true);
  expect(on.conversionCreditVnd).toBeGreaterThan(0);
});

test('disk fee accrues while asleep, settles on wake, short naps free, suspended pays nothing', async () => {
  fakePlayers = 0; fakeLogs = '';
  const deps = fakeDeps();
  const { serviceId } = insertService({ balance: 100_000, expiresAt: T0 + 15 * DAY, running: false });
  await sleep.convertToPayByPlay(serviceId, accountId, T0, deps);
  const afterConvert = balance(); // 100_000 + 36_000 credit
  expect(afterConvert).toBe(136_000);

  // Sleep stretch starts at T0 (enabled while stopped). Tick at +2 days:
  // two completed disk days at 167 = 334.
  await sleep.runSleepTick(T0 + 2 * DAY, deps);
  expect(balance()).toBe(afterConvert - 334);
  // Repeated tick is idempotent (cursor + ledger keys).
  await sleep.runSleepTick(T0 + 2 * DAY, deps);
  expect(balance()).toBe(afterConvert - 334);

  // Wake at +2 days 2 hours: partial day beyond grace adds one more day.
  await sleep.wakeService(serviceId, accountId, T0 + 2 * DAY + 2 * 60 * MIN, deps);
  expect(balance()).toBe(afterConvert - 3 * 167);
  const diskRows = database().query<{ amount_vnd: number }, [string]>(
    "SELECT amount_vnd FROM service_usage_ledger WHERE service_id = ? AND kind = 'disk' ORDER BY period_start",
  ).all(serviceId);
  expect(diskRows.map((r) => r.amount_vnd)).toEqual([167, 167, 167]);
  expect(sleep.getSleepStatus(serviceId, T0 + 2 * DAY)!.disk30dCostVnd).toBe(501);

  // Short nap (30 min) inside the grace hour: no disk fee.
  await sleep.sleepServiceNow(serviceId, accountId, T0 + 2 * DAY + 3 * 60 * MIN, deps);
  const beforeNapWake = balance();
  await sleep.wakeService(serviceId, accountId, T0 + 2 * DAY + 3 * 60 * MIN + 31 * MIN, deps);
  expect(balance()).toBe(beforeNapWake);

  // Suspended pay-by-play: no disk accrual, never wakes.
  await sleep.sleepServiceNow(serviceId, accountId, T0 + 3 * DAY, deps);
  database().query("UPDATE services SET status = 'suspended' WHERE id = ?").run(serviceId);
  const beforeSuspended = balance();
  await sleep.runSleepTick(T0 + 6 * DAY, deps);
  expect(balance()).toBe(beforeSuspended);
  const blocked = await sleep.requestWakeOnJoin(serviceId, 'proxy', T0 + 6 * DAY, deps);
  expect(blocked.accepted).toBe(false);
});

test('product flagged pay-by-play auto-converts on enable with credit', async () => {
  const deps = fakeDeps();
  database().query(`INSERT OR REPLACE INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES ('pbp-test', 'hosting', 'game', 'Minecraft Theo Giờ', '-', '-', '-', '-', 72000, '[]', 1, 0, ?, 0)`)
    .run(JSON.stringify({ billingType: 'pay_by_play', diskFeeMonthlyVnd: 6000, meteringMinutes: 1 }));
  const { serviceId } = insertService({ balance: 0, expiresAt: T0 + 30 * DAY, running: false, productId: 'pbp-test' });
  const status = await sleep.setSleepSettings(serviceId, accountId, { enabled: true }, T0, deps);
  expect(status.billingType).toBe('pay_by_play');
  expect(status.productBillingType).toBe('pay_by_play');
  expect(status.diskFeeMonthlyVnd).toBe(6_000); // product override wins
  expect(status.meteringMinutes).toBe(1); // product default unit
  expect(balance()).toBe(72_000); // full month credited back
});

test('code tier pay-by-run: tier hourly + cap = monthly, no disk fee (comp5)', async () => {
  const deps = fakeDeps();
  // Legacy published code product: provision has codeTier but no
  // hourlyPriceVnd (seeded before comp5). Metering must still charge
  // the advertised Mini 25₫/h, not the game RAM ladder (512MB = 50₫/h),
  // cap at the 9k monthly price (not the 13.750 game cap), no disk fee.
  database().query(`INSERT OR REPLACE INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES ('code-mini-legacy', 'hosting', 'code', 'Discord Bot Mini', '-', '-', '-', '-', 9000, '[]', 1, 0, ?, 0)`)
    .run(JSON.stringify({ codeEggId: 'discord-bot-node', codeTier: 'mini' }));
  const { serviceId } = insertService({ balance: 100_000, monthly: 9_000, running: false, productId: 'code-mini-legacy' });
  database().query("UPDATE orders SET panel_type = 'code', ram = '512 MB' WHERE id = (SELECT order_id FROM services WHERE id = ?)").run(serviceId);
  database().query("UPDATE services SET panel_type = 'code', ram = '512 MB' WHERE id = ?").run(serviceId);
  const status = await sleep.setSleepSettings(serviceId, accountId, { enabled: true }, T0, deps);
  expect(status.hourlyPriceVnd).toBe(25);
  expect(status.spendingCapVnd).toBe(9_000);
  expect(status.diskFeeMonthlyVnd).toBe(0);
  expect(sleep.unitPriceVnd(0, 15)).toBe(0); // free tier never meters
  expect(sleep.effectiveSpendingCapVnd({ spending_cap_vnd: null, monthly_price: 69_000, ram: '4 GB', panel_type: 'code' })).toBe(69_000);
  expect(sleep.effectiveSpendingCapVnd({ spending_cap_vnd: null, monthly_price: 69_000, ram: '4 GB', panel_type: 'game' })).toBe(95_000);
});

test('per-minute metering: derived rate, 15-minute minimum, itemized units', async () => {
  fakePlayers = 1; fakeLogs = '';
  const deps = fakeDeps();
  expect(sleep.unitPriceVnd(360, 1)).toBe(6); // 360/60 exact per-minute
  expect(sleep.unitPriceVnd(300, 1)).toBe(5);
  expect(sleep.finalBlocks(T0, T0 + 3 * MIN, 1)).toBe(15); // minimum session
  expect(sleep.finalBlocks(T0, T0 + 40 * MIN, 1)).toBe(40);
  expect(sleep.completedBlocks(T0, T0 + 40 * MIN, 1)).toBe(40);

  const { serviceId } = insertService({ balance: 10_000, running: false });
  await sleep.setSleepSettings(serviceId, accountId, { enabled: true, meteringMinutes: 1 }, T0, deps);
  const st = sleep.getSleepStatus(serviceId, T0)!;
  expect(st.meteringMinutes).toBe(1);
  expect(st.unitPriceVnd).toBe(6);
  expect(st.minSessionCostVnd).toBe(90);

  await sleep.wakeService(serviceId, accountId, T0, deps);
  await sleep.runSleepTick(T0 + 40 * MIN, deps); // 40 completed minutes
  expect(balance()).toBe(10_000 - 240);
  // Itemized: one ledger row per minute, one aggregated wallet transaction.
  const rows = ledger(serviceId);
  expect(rows.length).toBe(40);
  expect(rows.every((r) => r.amount_vnd === 6)).toBe(true);
  const walletRows = database().query<{ amount: number }, [string]>(
    "SELECT amount FROM wallet_transactions WHERE reference_id = ? AND reference_type = 'sleep_usage'",
  ).all(serviceId);
  expect(walletRows.map((r) => r.amount)).toEqual([-240]);

  // Switching back to 15-minute blocks settles the session at the old unit.
  await sleep.setSleepSettings(serviceId, accountId, { enabled: true, meteringMinutes: 15 }, T0 + 42 * MIN, deps);
  expect(balance()).toBe(10_000 - 252); // +2 minutes settled
  expect(sleep.getSleepStatus(serviceId, T0 + 42 * MIN)!.meteringMinutes).toBe(15);
  await expect(sleep.setSleepSettings(serviceId, accountId, { enabled: true, meteringMinutes: 5 }, T0, deps))
    .rejects.toThrow('1 phút hoặc 15 phút');
});

test('wake-on-join fires the Discord hook only on a real wake', async () => {
  const deps = fakeDeps();
  discordWakes.length = 0;
  const { serviceId } = insertService({ balance: 50_000, running: false });
  await sleep.setSleepSettings(serviceId, accountId, { enabled: true }, T0, deps);
  const joined = await sleep.requestWakeOnJoin(serviceId, 'public_page', T0 + MIN, deps);
  expect(joined.accepted).toBe(true);
  expect(discordWakes).toEqual(['public_page:Minecraft Test']);
  // Already awake: no duplicate notification.
  await sleep.requestWakeOnJoin(serviceId, 'public_page', T0 + 2 * MIN, deps);
  expect(discordWakes.length).toBe(1);
});


test('H3: panel power guard blocks empty-wallet start; tick stops externally started container', async () => {
  fakePlayers = 1; fakeLogs = '';
  const deps = fakeDeps();
  const { serviceId, containerId } = insertService({ balance: 0, running: false });
  await sleep.setSleepSettings(serviceId, accountId, { enabled: true }, T0, deps);
  expect(sleep.getSleepStatus(serviceId, T0)!.state).toBe('sleeping');
  const guard = sleep.panelPowerGuard(serviceId, 'start', T0);
  expect(guard.allowed).toBe(false);
  expect(guard.reason).toContain('Ví cần tối thiểu');
  expect(sleep.panelPowerGuard(serviceId, 'stop', T0).allowed).toBe(true);
  // Even if something starts the container directly, the tick stops it
  // instead of adopting a free session.
  containers.get(containerId)!.state = 'running';
  containers.get(containerId)!.startedAt = new Date(T0).toISOString();
  await sleep.runSleepTick(T0 + MIN, deps);
  expect(containers.get(containerId)!.state).toBe('exited');
  expect(sleep.getSleepStatus(serviceId, T0 + MIN)!.state).toBe('sleeping');
  // Top up: guard opens.
  database().query('UPDATE accounts SET balance = 5000 WHERE id = ?').run(accountId);
  expect(sleep.panelPowerGuard(serviceId, 'start', T0 + 2 * MIN).allowed).toBe(true);
});

test('H4: isPayByPlayService true after conversion and for pay-by-play products', async () => {
  const deps = fakeDeps();
  const { serviceId } = insertService({ balance: 50_000, expiresAt: T0 - 86_400_000, running: false });
  expect(sleep.isPayByPlayService(serviceId)).toBe(false);
  database().query("INSERT INTO service_sleep_settings (service_id, enabled, state, billing_type, updated_at) VALUES (?, 1, 'sleeping', 'pay_by_play', ?)")
    .run(serviceId, T0);
  expect(sleep.isPayByPlayService(serviceId)).toBe(true);
  void deps;
});

test('disk fee waived after >=30h awake in trailing 30 days', async () => {
  fakePlayers = 0; fakeLogs = '';
  const deps = fakeDeps();
  const { serviceId } = insertService({ balance: 100_000, expiresAt: T0 + 15 * DAY, running: false });
  await sleep.convertToPayByPlay(serviceId, accountId, T0, deps);
  const afterConvert = balance();
  // Ghi nhận 30h thức trong ledger 30 ngày qua (đã trả giờ chơi trước đó).
  database().query(`INSERT INTO service_usage_ledger
    (id, service_id, account_id, period_start, period_end, awake_seconds, kind, amount_vnd, idempotency_key, note, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'play', 24000, ?, 'giờ chơi đã trả', ?)`)
    .run(crypto.randomUUID(), serviceId, accountId, T0 - DAY, T0, 30 * 3600,
      `waiver-test:${serviceId}`, T0);
  expect(sleep.getSleepStatus(serviceId, T0)!.diskFeeWaived).toBe(true);
  // Ngủ 3 ngày: phí đĩa được miễn toàn bộ, ledger ghi 0 kèm lý do.
  await sleep.runSleepTick(T0 + 3 * DAY, deps);
  expect(balance()).toBe(afterConvert);
  const diskRows = database().query<{ amount_vnd: number; note: string }, [string]>(
    "SELECT amount_vnd, note FROM service_usage_ledger WHERE service_id = ? AND kind = 'disk' ORDER BY period_start",
  ).all(serviceId);
  expect(diskRows.length).toBeGreaterThanOrEqual(3);
  expect(diskRows.every((r) => r.amount_vnd === 0 && r.note.includes('miễn phí'))).toBe(true);
});

test('M1: conversion credit uses discounted amount actually paid, not list price', async () => {
  const deps = fakeDeps();
  // Annual term: list 72k/mo, paid 432k for 360 days (50% discount).
  // 180 days remain -> credit is half of PAID (216k), not 6x list (432k).
  const { serviceId, orderId } = insertService({ balance: 0, expiresAt: T0 + 180 * DAY, running: false });
  database().query("UPDATE invoices SET amount = 432000, period_start = ?, period_end = ? WHERE order_id = ?")
    .run(T0 - 180 * DAY, T0 + 180 * DAY, orderId);
  expect(sleep.getSleepStatus(serviceId, T0)!.conversionCreditVnd).toBe(216_000);
  const { creditVnd } = await sleep.convertToPayByPlay(serviceId, accountId, T0, deps);
  expect(creditVnd).toBe(216_000);
  expect(balance()).toBe(216_000);
});

test('M14: disk catch-up settles beyond 62 days in one wake', async () => {
  const deps = fakeDeps();
  const { serviceId } = insertService({ balance: 1_000_000, expiresAt: T0 + 15 * DAY, running: false });
  await sleep.convertToPayByPlay(serviceId, accountId, T0, deps);
  const afterConvert = balance();
  // Tick down for 100 days, then wake: all 100 disk days settle (167/day),
  // not just the old 62-day single-call cap.
  await sleep.wakeService(serviceId, accountId, T0 + 100 * DAY, deps);
  expect(balance()).toBe(afterConvert - 100 * 167);
  const diskRows = database().query<{ n: number }, [string]>(
    "SELECT COUNT(*) AS n FROM service_usage_ledger WHERE service_id = ? AND kind = 'disk'",
  ).get(serviceId)!;
  expect(diskRows.n).toBe(100);
});

test('default cap: metering stops at cap, play continues free, empty wallet can wake', async () => {
  fakePlayers = 1; fakeLogs = '';
  const deps = fakeDeps();
  const { serviceId } = insertService({ balance: 500_000, running: false });
  await sleep.setSleepSettings(serviceId, accountId, { enabled: true }, T0, deps);
  // Đã chi 94.950 trong 30 ngày (giờ chơi 94.800 + phí đĩa 150): trần
  // mặc định 4GB = 95.000, còn đúng 50 đồng tới trần.
  const seed = database().query(`INSERT INTO service_usage_ledger
    (id, service_id, account_id, period_start, period_end, awake_seconds, kind, amount_vnd, idempotency_key, note, created_at)
    VALUES (?, ?, ?, ?, ?, 3600, ?, ?, ?, 'seed cap', ?)`);
  seed.run(crypto.randomUUID(), serviceId, accountId, T0 - DAY, T0, 'play', 94_800, `cap-seed-play:${serviceId}`, T0);
  seed.run(crypto.randomUUID(), serviceId, accountId, T0 - DAY, T0, 'disk', 150, `cap-seed-disk:${serviceId}`, T0);
  const before = balance();
  await sleep.wakeService(serviceId, accountId, T0, deps);
  await sleep.runSleepTick(T0 + 30 * MIN, deps); // 2 blocks: 50 tới trần + 0 miễn phí
  const st = sleep.getSleepStatus(serviceId, T0 + 30 * MIN)!;
  expect(st.state).toBe('awake'); // chạm trần mặc định KHÔNG bị ngủ
  expect(st.capReached).toBe(true);
  expect(st.capRemainingVnd).toBe(0);
  expect(before - balance()).toBe(50); // tổng đúng trần, không vượt
  // Ngủ rồi ví rỗng vẫn thức được vì giờ chơi đã miễn phí tới hết cửa sổ.
  await sleep.sleepServiceNow(serviceId, accountId, T0 + 30 * MIN, deps);
  database().query('UPDATE accounts SET balance = 0 WHERE id = ?').run(accountId);
  const woke = await sleep.wakeService(serviceId, accountId, T0 + 31 * MIN, deps);
  expect(woke.state).toBe('awake');
  await sleep.runSleepTick(T0 + 46 * MIN, deps);
  expect(sleep.getSleepStatus(serviceId, T0 + 46 * MIN)!.state).toBe('awake');
  expect(balance()).toBe(0);
});
