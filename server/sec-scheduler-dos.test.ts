import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_SERVER_LOCK_QUEUE,
  createBackupArchiveWithin,
  directoryUsageDetailed,
  readDirNamesCapped,
  withServerLock,
} from '../agent/agent';
import { WakeByteAccumulator as AgentWakeAccumulator } from '../agent/wake-proxy';
import { WakeByteAccumulator as PanelWakeAccumulator } from './shop/wake-proxy';
import { CloudflareDnsProvider } from './shop/dns-provider';

/**
 * Security round 3: scheduler/jobs/queues/resource exhaustion.
 *
 * 1. Wake proxies accumulated pre-splice bytes with Buffer.concat
 *    per TCP segment: 1-byte dribbles to the 64KiB cap forced
 *    ~2GiB of copying (~280ms CPU) per unauthenticated connection.
 * 2. Agent directory walks materialized whole tenant directories
 *    (readdirSync, then localeCompare-sort in backup collection)
 *    before consulting entry budgets; skipped entries (symlinks)
 *    never counted against the backup walk budget at all.
 * 3. Sleep/code-abuse ticks and due server schedules ran strictly
 *    sequentially against 15-30s node timeouts (schedules inside
 *    the billing tick, unbounded count), so slow/dead nodes or
 *    aligned round-hour schedules head-of-line blocked the rest.
 * 4. Backup offsite hooks spawned unbounded concurrent shell
 *    commands; panel-disk reserve/global cap were pre-create
 *    checks only, so concurrent streams could fill the disk.
 * 5. Cloudflare DNS client buffered the entire response body
 *    before slicing to its "cap".
 * 6. Agent per-server lock queue was unbounded.
 */

describe('wake byte accumulator is not quadratic', () => {
  for (const [name, Acc] of [
    ['agent', AgentWakeAccumulator],
    ['panel', PanelWakeAccumulator],
  ] as const) {
    test(`${name}: 1-byte dribbles to cap, cap rejection, consume`, () => {
      const acc = new Acc(65_536);
      const one = Buffer.from([0x61]);
      const started = performance.now();
      let allPushed = true;
      for (let i = 0; i < 65_536; i++) allPushed = acc.push(one) && allPushed;
      expect(allPushed).toBe(true);
      const elapsed = performance.now() - started;
      // Buffer.concat accumulation measured ~280ms here; geometric
      // growth is single-digit ms. Generous bound for loaded CI.
      expect(elapsed).toBeLessThan(150);
      expect(acc.length).toBe(65_536);
      expect(acc.push(one)).toBe(false);
      expect(acc.length).toBe(65_536);
      acc.consume(65_530);
      expect(acc.view().toString()).toBe('aaaaaa');
      expect(acc.push(Buffer.from('bc'))).toBe(true);
      expect(acc.view().toString()).toBe('aaaaaabc');
    });
  }
});

describe('agent directory walks respect budgets before materializing', () => {
  test('readDirNamesCapped stops at cap', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mica-sec-dir-'));
    try {
      for (let i = 0; i < 500; i++) writeFileSync(join(dir, `f${i}`), 'x');
      const capped = readDirNamesCapped(dir, 10);
      expect(capped.names.length).toBe(10);
      expect(capped.truncated).toBe(true);
      const all = readDirNamesCapped(dir, 1000);
      expect(all.names.length).toBe(500);
      expect(all.truncated).toBe(false);
      const usage = directoryUsageDetailed(dir, 10);
      expect(usage.truncated).toBe(true);
      expect(usage.entries).toBe(11);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('backup walk counts skipped symlinks against its budget', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mica-sec-archive-'));
    try {
      mkdirSync(join(dir, 'world'));
      writeFileSync(join(dir, 'world', 'level.dat'), 'data');
      for (let i = 0; i < 100; i++) {
        symlinkSync('/etc/hostname', join(dir, 'world', `link${i}`));
      }
      // Symlinks are skipped from the archive, but visiting millions
      // of them must still trip the walk budget instead of scanning
      // (and sorting) the whole directory synchronously.
      expect(() => createBackupArchiveWithin(dir, ['world'], { maxEntries: 10 }))
        .toThrow(/exceeds 10 entries/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('agent per-server lock queue is bounded', () => {
  test('overflow rejects 429, internal bypass still queues', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = withServerLock('sec-lock-srv', () => gate);
    const queued: Array<Promise<unknown>> = [];
    for (let i = 1; i < MAX_SERVER_LOCK_QUEUE; i++) {
      queued.push(withServerLock('sec-lock-srv', () => i));
    }
    await expect(withServerLock('sec-lock-srv', () => 'overflow'))
      .rejects.toThrow(/too many queued operations/);
    const bypass = withServerLock('sec-lock-srv', () => 'enforcement', {
      bypassQueueCap: true,
    });
    release();
    await first;
    await Promise.all(queued);
    expect(await bypass).toBe('enforcement');
    // Depth drains back to zero: new work is accepted again.
    expect(await withServerLock('sec-lock-srv', () => 'after')).toBe('after');
  });
});

describe('cloudflare dns response body is capped while streaming', () => {
  test('oversized body is cancelled at the cap, not buffered whole', async () => {
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(0x61);
    const fetchFn = (async () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += chunk.length;
        controller.enqueue(chunk);
      },
    }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    const provider = new CloudflareDnsProvider({
      zoneId: 'zone', token: 'token', fetchFn,
    });
    await expect(provider.listByName('smp.play.example.com')).rejects.toThrow();
    // Cap is 256KiB; stream prefetch may pull a couple of extra
    // chunks, but the infinite body must terminate near the cap
    // instead of buffering without bound.
    expect(pulled).toBeLessThanOrEqual(512 * 1024);
  });
});

/* ------------------------------------------------------------------ */
/* DB-backed scheduler concurrency                                     */
/* ------------------------------------------------------------------ */

const dbPath = join(tmpdir(), `micahost-sec-sched-${crypto.randomUUID()}.sqlite`);
// Under data/ (gitignored, roomy) rather than tmpdir: backup create
// refuses to run with <1GiB free, and some CI/tmpfs mounts are small.
// data/ does not exist on a fresh checkout (CI), so create it first.
mkdirSync(join(process.cwd(), 'data'), { recursive: true });
const backupDir = mkdtempSync(join(process.cwd(), 'data', 'sec-sched-backups-'));
const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let accountId: number;
let nodeId: string;
let fetchDelayMs = 0;
let fetchActive = 0;
let fetchMaxActive = 0;

const scheduledAt = Date.UTC(2026, 0, 15, 3, 0, 0); // 10:00 VN

let nextVmid = 100;
function insertVpsSchedule(): string {
  const vmid = ++nextVmid;
  const db = database();
  const now = Date.now();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  const scheduleId = crypto.randomUUID();
  db.query("INSERT INTO orders (id, account_id, product_id, product_name, kind, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at) VALUES (?, ?, 'sec-sched-vps', 'VPS', 'vps', 'test', '-', '-', '-', 1, 10_000, 10_000, 'active', ?)")
    .run(orderId, accountId, now);
  db.query("INSERT INTO services (id, order_id, account_id, product_name, kind, location, cpu, ram, disk, status, created_at, expires_at, proxmox_node, proxmox_vmid) VALUES (?, ?, ?, 'VPS', 'vps', 'test', '-', '-', '-', 'active', ?, ?, 'pve1', ?)")
    .run(serviceId, orderId, accountId, now, scheduledAt + 30 * 86_400_000, vmid);
  db.query("INSERT INTO server_schedules (id, service_id, account_id, name, action, frequency, weekday, run_hour, run_minute, enabled, created_at) VALUES (?, ?, ?, 'Reboot', 'reboot', 'daily', NULL, 10, 0, 1, ?)")
    .run(scheduleId, serviceId, accountId, scheduledAt - 86_400_000);
  return scheduleId;
}

function insertCodeService(): string {
  const db = database();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  const now = Date.now();
  db.query("INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at) VALUES (?, ?, 'sec-sched-code', 'Bot', 'hosting', 'code', 'VN', '-', '-', '-', 1, 19000, 19000, 'active', ?)")
    .run(orderId, accountId, now);
  db.query("INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, docker_container_id, infra_node_id) VALUES (?, ?, ?, 'Bot', 'hosting', 'code', 'VN', '-', '-', '-', 'active', ?, ?, ?, ?)")
    .run(serviceId, orderId, accountId, now, now + 30 * 86_400_000, `ctr-${serviceId.slice(0, 8)}`, nodeId);
  return serviceId;
}

function insertGameService(): string {
  const db = database();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  const now = Date.now();
  db.query("INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, ptero_backups, created_at) VALUES (?, ?, 'sec-sched-game', 'Minecraft', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', 1, 72000, 72000, 'active', 2, ?)")
    .run(orderId, accountId, now);
  db.query("INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, docker_container_id, infra_node_id) VALUES (?, ?, ?, 'Minecraft', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', 'active', ?, ?, ?, ?)")
    .run(serviceId, orderId, accountId, now, now + 30 * 86_400_000, `ctr-${serviceId.slice(0, 8)}`, nodeId);
  return serviceId;
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  process.env.MICAHOST_BACKUP_DIR = backupDir;
  process.env.MICAHOST_PROXMOX_URL = 'https://pve.example.test';
  process.env.MICAHOST_PROXMOX_TOKEN_ID = 'root@pam!test';
  process.env.MICAHOST_PROXMOX_TOKEN_SECRET = 'sec-test-secret';
  globalThis.fetch = (async () => {
    fetchActive += 1;
    fetchMaxActive = Math.max(fetchMaxActive, fetchActive);
    if (fetchDelayMs) await new Promise((r) => setTimeout(r, fetchDelayMs));
    fetchActive -= 1;
    return new Response(JSON.stringify({
      data: 'UPID:pve1:00000001:00000002:00000003:reboot:101:root@pam:',
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;

  ({ database, closeDatabase } = await import('./accounts'));
  const db = database();
  accountId = Number(db.query("INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', 'customer')")
    .run('sec-sched@example.test').lastInsertRowid);
  nodeId = crypto.randomUUID();
  db.query("INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, enabled, created_at, updated_at) VALUES (?, 'agent-1', 'mica-agent', 'http://127.0.0.1:9710', 'x', 1, 0, 0)")
    .run(nodeId);
  db.query("INSERT INTO catalog_products (id, kind, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at) VALUES ('sec-sched-vps', 'vps', 'VPS', '-', '-', '-', '-', 10_000, '[]', 0, 0, 0)").run();
  db.query("INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at) VALUES ('sec-sched-code', 'hosting', 'code', 'Bot', '-', '-', '-', '-', 19000, '[]', 1, 0, ?, 0)")
    .run(JSON.stringify({ codeEggId: 'discord-bot-node', codeTier: 'mini' }));
  db.query("INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, ptero_backups, provision_config, enabled, is_template, updated_at) VALUES ('sec-sched-game', 'hosting', 'game', 'Minecraft', '2 vCPU', '4 GB', '20 GB', '-', 72000, '[]', 2, ?, 1, 0, 0)")
    .run(JSON.stringify({ eggId: 'minecraft-paper' }));
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  rmSync(backupDir, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

describe('due server schedules: bounded tick', () => {
  test('per-tick cap and bounded concurrency across services', async () => {
    const { runDueServerSchedules } = await import('./shop');
    for (let i = 0; i < 210; i++) insertVpsSchedule();
    fetchDelayMs = 0;
    // Cap: 210 due, one tick submits at most 200.
    expect(await runDueServerSchedules(scheduledAt)).toBe(200);
    // Remainder drains on the next tick inside the catch-up window.
    expect(await runDueServerSchedules(scheduledAt + 60_000)).toBe(10);

    database().query('UPDATE server_schedules SET enabled = 0').run();
    for (let i = 0; i < 8; i++) insertVpsSchedule();
    fetchDelayMs = 40;
    fetchMaxActive = 0;
    expect(await runDueServerSchedules(scheduledAt)).toBe(8);
    expect(fetchMaxActive).toBeGreaterThan(1);
    expect(fetchMaxActive).toBeLessThanOrEqual(4);
    fetchDelayMs = 0;
    database().query('UPDATE server_schedules SET enabled = 0').run();
  });
});

describe('code-abuse sweep: bounded concurrency', () => {
  test('slow node inspect does not serialize the whole sweep', async () => {
    for (let i = 0; i < 8; i++) insertCodeService();
    const abuse = await import('./code-abuse');
    let active = 0;
    let maxActive = 0;
    const summary = await abuse.runCodeAbuseSweep(Date.now(), {
      inspect: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 40));
        active -= 1;
        return {
          state: 'running', cpuPercent: 1, netRxBytes: 0, netTxBytes: 0,
          restartCount: 0, statsAvailable: true,
        };
      },
      stop: async () => {},
      egressReport: async () => null,
      egressThrottle: async () => null,
    });
    expect(summary.sampled).toBe(8);
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(4);
  });
});

describe('backup offsite hooks: bounded concurrency', () => {
  test('hook queue caps parallel shell commands at 2', async () => {
    process.env.MICAHOST_BACKUP_OFFSITE_CMD = 'true';
    delete process.env.MICAHOST_BACKUP_GLOBAL_MAX_GIB;
    const backups = await import('./service-backups');
    let active = 0;
    let maxActive = 0;
    // Đợt 23: hold hooks at a gate until 2 are active instead of a
    // fixed 40ms sleep — create latency (fsync before ready) made
    // the sleep expire before the next create kicked its hook.
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    const deps: import('./service-backups').BackupDeps = {
      archive: async (_node, _id, paths) => ({
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(128).fill(7));
            controller.close();
          },
        }),
        included: paths,
        skipped: [],
        entries: 1,
      }),
      restore: async () => ({ files: 0, dirs: 0, bytes: 0 }),
      inspectRunning: async () => false,
      power: async () => {},
      consoleCommand: async () => {},
      offsite: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (active >= 2) releaseGate();
        await Promise.race([gate, new Promise((r) => setTimeout(r, 5_000))]);
        active -= 1;
      },
      sleep: async () => {},
    };
    const created = [];
    for (let i = 0; i < 5; i++) {
      created.push(await backups.createServiceBackup(insertGameService(), 'manual', {
        accountId, deps,
      }));
    }
    await Promise.all(created.map((b) => backups.whenOffsiteSettled(b.id)));
    expect(maxActive).toBe(2);
    for (const backup of created) {
      expect(backups.listServiceBackups(backup.service_id)
        .find((b) => b.id === backup.id)?.offsite_status).toBe('ok');
    }
    delete process.env.MICAHOST_BACKUP_OFFSITE_CMD;
  });

  test('global cap accounts for the new archive size, not just ready bytes', async () => {
    process.env.MICAHOST_BACKUP_GLOBAL_MAX_GIB = '1';
    const backups = await import('./service-backups');
    const serviceId = insertGameService();
    // Ready bytes just under the 1GiB cap: pre-create check passes,
    // but a 128-byte archive would overshoot the global cap.
    database().query(
      "INSERT INTO service_backups (id, service_id, account_id, kind, status, size_bytes, created_at) VALUES (?, ?, ?, 'scheduled', 'ready', ?, ?)",
    ).run(crypto.randomUUID(), serviceId, accountId, 1024 ** 3 - 64, Date.now());
    const deps: import('./service-backups').BackupDeps = {
      archive: async (_node, _id, paths) => ({
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(128).fill(7));
            controller.close();
          },
        }),
        included: paths,
        skipped: [],
        entries: 1,
      }),
      restore: async () => ({ files: 0, dirs: 0, bytes: 0 }),
      inspectRunning: async () => false,
      power: async () => {},
      consoleCommand: async () => {},
      offsite: async () => {},
      sleep: async () => {},
    };
    await expect(backups.createServiceBackup(serviceId, 'manual', { accountId, deps }))
      .rejects.toThrow(/giới hạn dung lượng/);
    delete process.env.MICAHOST_BACKUP_GLOBAL_MAX_GIB;
    expect(existsSync(backupDir)).toBe(true);
    const fd = openSync(join(backupDir, 'probe'), 'w');
    closeSync(fd);
  });
});
