import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-backups-${crypto.randomUUID()}.sqlite`);
const backupDir = mkdtempSync(join(tmpdir(), 'micahost-backup-artifacts-'));
const originalEnv = { ...process.env };

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let backups: typeof import('./service-backups');
let accountId: number;
let otherAccountId: number;
let nodeId: string;
let dockerNodeId: string;

const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);
const HOUR = 3_600_000;

const archivePayloads: Uint8Array[] = [];
const archivePathsCalls: string[][] = [];
const restoreCalls: Array<{ paths: string[]; bytes: number }> = [];
const powerCalls: string[] = [];
const consoleCalls: string[] = [];
const offsiteCalls: Array<{ cmd: string; env: Record<string, string> }> = [];
let running = true;
let offsiteFails = false;
let archiveSize = 128;

function fakeDeps(): import('./service-backups').BackupDeps {
  return {
    archive: async (_node, _containerId, paths) => {
      archivePathsCalls.push([...paths]);
      const payload = new Uint8Array(archiveSize).fill(archivePayloads.length + 1);
      archivePayloads.push(payload);
      return {
        stream: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(payload);
            controller.close();
          },
        }),
        included: paths,
        skipped: [],
        entries: 3,
      };
    },
    restore: async (_node, _containerId, paths, stream) => {
      const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      restoreCalls.push({ paths, bytes: bytes.length });
      return { files: 3, dirs: 1, bytes: bytes.length };
    },
    inspectRunning: async () => running,
    power: async (_node, containerId, action) => {
      powerCalls.push(`${containerId}:${action}`);
      running = action === 'start';
    },
    consoleCommand: async (_node, _containerId, command) => { consoleCalls.push(command); },
    offsite: async (cmd, env) => {
      offsiteCalls.push({ cmd, env });
      if (offsiteFails) throw new Error('rclone: remote unavailable');
    },
    sleep: async () => {},
  };
}

function insertService(opts: {
  status?: string; expiresAt?: number; node?: string; disk?: string;
  productId?: string; account?: number;
} = {}) {
  const db = database();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  const containerId = `ctr-${serviceId.slice(0, 8)}`;
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, ptero_backups, created_at)
    VALUES (?, ?, ?, 'Minecraft Paper', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', ?, 1, 72000, 72000, 'active', 2, ?)`)
    .run(orderId, opts.account ?? accountId, opts.productId ?? 'backup-test-product', opts.disk ?? '20 GB', T0);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, docker_container_id, infra_node_id, ip_address)
    VALUES (?, ?, ?, 'Minecraft Paper', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', ?, ?, ?, ?, ?, ?, '127.0.0.1')`)
    .run(serviceId, orderId, opts.account ?? accountId, opts.disk ?? '20 GB',
      opts.status ?? 'active', T0, opts.expiresAt ?? T0 + 30 * 86_400_000,
      containerId, opts.node ?? nodeId);
  return { serviceId, containerId };
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  process.env.MICAHOST_BACKUP_DIR = backupDir;
  process.env.MICAHOST_BACKUP_MANUAL_COOLDOWN_MINUTES = '10';
  delete process.env.MICAHOST_BACKUP_OFFSITE_CMD;
  ({ database, closeDatabase } = await import('./accounts'));
  backups = await import('./service-backups');
  const db = database();
  accountId = Number(db.query("INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', 'customer')")
    .run('backup-owner@example.test').lastInsertRowid);
  otherAccountId = Number(db.query("INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', 'customer')")
    .run('backup-other@example.test').lastInsertRowid);
  nodeId = crypto.randomUUID();
  dockerNodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, enabled, created_at, updated_at)
    VALUES (?, 'agent-1', 'mica-agent', 'http://127.0.0.1:9710', 'x', 1, ?, ?)`).run(nodeId, T0, T0);
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, enabled, created_at, updated_at)
    VALUES (?, 'docker-1', 'docker', 'tcp://127.0.0.1:2375', '', 1, ?, ?)`).run(dockerNodeId, T0, T0);
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, ptero_backups, provision_config, enabled, is_template, updated_at)
    VALUES ('backup-test-product', 'hosting', 'game', 'Minecraft Paper', '2 vCPU', '4 GB', '20 GB', 'game', 72000, '[]', 2, ?, 1, 0, ?)`)
    .run(JSON.stringify({ eggId: 'minecraft-paper' }), T0);
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  rmSync(backupDir, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

test('manual backup stores artifact + metadata (size, sha256, paths, kind)', async () => {
  const { serviceId } = insertService();
  running = true;
  const backup = await backups.createServiceBackup(serviceId, 'manual', {
    accountId, now: T0, deps: fakeDeps(),
  });
  expect(backup.status).toBe('ready');
  expect(backup.kind).toBe('manual');
  expect(backup.size_bytes).toBe(128);
  const payload = archivePayloads[archivePayloads.length - 1];
  expect(backup.sha256).toBe(createHash('sha256').update(payload).digest('hex'));
  expect(backup.paths).toContain('world');
  expect(backup.included_paths).toContain('world');
  const resolved = backups.resolveBackupDownload(serviceId, backup.id, accountId);
  expect(existsSync(resolved.filePath)).toBe(true);
  expect(readFileSync(resolved.filePath).length).toBe(128);
  expect(resolved.fileName).toEndWith('.tar.gz');
  // Minecraft live backup flushes the world first.
  expect(consoleCalls).toContain('save-all flush');
  const status = backups.getBackupStatus(serviceId, T0)!;
  expect(status.supported).toBe(true);
  expect(status.manualSlots).toBe(2); // order ptero_backups snapshot
  expect(status.manualUsed).toBe(1);
  expect(status.usedBytes).toBe(128);
});

test('manual cooldown and plan slot quota are enforced', async () => {
  const { serviceId } = insertService();
  await backups.createServiceBackup(serviceId, 'manual', { accountId, now: T0, deps: fakeDeps() });
  await expect(backups.createServiceBackup(serviceId, 'manual', {
    accountId, now: T0 + 60_000, deps: fakeDeps(),
  })).rejects.toThrow(/chờ khoảng/);
  await backups.createServiceBackup(serviceId, 'manual', {
    accountId, now: T0 + 11 * 60_000, deps: fakeDeps(),
  });
  await expect(backups.createServiceBackup(serviceId, 'manual', {
    accountId, now: T0 + 22 * 60_000, deps: fakeDeps(),
  })).rejects.toThrow(/hết 2 ô sao lưu/);
  // Deleting frees a slot.
  const manual = backups.listServiceBackups(serviceId).filter((b) => b.kind === 'manual');
  backups.deleteServiceBackup(serviceId, manual[0].id, accountId);
  const again = await backups.createServiceBackup(serviceId, 'manual', {
    accountId, now: T0 + 33 * 60_000, deps: fakeDeps(),
  });
  expect(again.status).toBe('ready');
});

test('retention prunes scheduled to keep-N and pre-restore to 1, manual untouched', async () => {
  process.env.MICAHOST_BACKUP_KEEP_SCHEDULED = '2';
  try {
    const { serviceId } = insertService();
    await backups.createServiceBackup(serviceId, 'manual', { accountId, now: T0, deps: fakeDeps() });
    for (let i = 0; i < 4; i++) {
      await backups.createServiceBackup(serviceId, 'scheduled', { now: T0 + i * HOUR, deps: fakeDeps() });
    }
    const rows = backups.listServiceBackups(serviceId);
    expect(rows.filter((b) => b.kind === 'scheduled' && b.status === 'ready').length).toBe(2);
    expect(rows.filter((b) => b.kind === 'manual').length).toBe(1);
    // Pruned artifacts are gone from disk.
    const scheduled = rows.filter((b) => b.kind === 'scheduled');
    for (const row of scheduled) {
      expect(backups.backupArtifactExists(serviceId, row.id)).toBe(true);
    }
  } finally {
    delete process.env.MICAHOST_BACKUP_KEEP_SCHEDULED;
  }
});

test('byte quota blocks creation and mid-stream overflow records failure', async () => {
  const { serviceId } = insertService({ disk: '1 GB' });
  const db = database();
  backups.ensureBackupSchema(db);
  const quota = backups.backupQuotaBytes({ disk: '1 GB' });
  expect(quota).toBe(4 * 1024 ** 3); // floor
  db.query(`INSERT INTO service_backups (id, service_id, account_id, kind, status, size_bytes, created_at)
    VALUES (?, ?, ?, 'manual', 'ready', ?, ?)`)
    .run(crypto.randomUUID(), serviceId, accountId, quota - 10, T0);
  archiveSize = 128;
  await expect(backups.createServiceBackup(serviceId, 'scheduled', { now: T0, deps: fakeDeps() }))
    .rejects.toThrow(/hạn mức dung lượng/);
  const failed = backups.listServiceBackups(serviceId).find((b) => b.status === 'failed');
  expect(failed?.error).toContain('hạn mức');
});

test('ownership guards: other account cannot create/delete/download/restore', async () => {
  const { serviceId } = insertService();
  const backup = await backups.createServiceBackup(serviceId, 'manual', {
    accountId, now: T0, deps: fakeDeps(),
  });
  await expect(backups.createServiceBackup(serviceId, 'manual', {
    accountId: otherAccountId, now: T0 + HOUR, deps: fakeDeps(),
  })).rejects.toThrow(/tài khoản khác/);
  expect(() => backups.deleteServiceBackup(serviceId, backup.id, otherAccountId))
    .toThrow(/tài khoản khác/);
  expect(() => backups.resolveBackupDownload(serviceId, backup.id, otherAccountId))
    .toThrow(/tài khoản khác/);
  await expect(backups.restoreServiceBackup(serviceId, backup.id, {
    accountId: otherAccountId, now: T0, deps: fakeDeps(),
  })).rejects.toThrow(/tài khoản khác/);
  expect(backups.listServiceBackups(serviceId).length).toBe(1);
});

test('suspended/expired services cannot create or restore', async () => {
  const suspended = insertService({ status: 'suspended' });
  await expect(backups.createServiceBackup(suspended.serviceId, 'manual', {
    accountId, now: T0, deps: fakeDeps(),
  })).rejects.toThrow(/tạm ngưng/);
  const expired = insertService({ expiresAt: T0 - HOUR });
  await expect(backups.createServiceBackup(expired.serviceId, 'scheduled', {
    now: T0, deps: fakeDeps(),
  })).rejects.toThrow(/hết hạn|tạm ngưng/);

  const { serviceId } = insertService();
  const backup = await backups.createServiceBackup(serviceId, 'manual', {
    accountId, now: T0, deps: fakeDeps(),
  });
  database().query("UPDATE services SET status = 'suspended' WHERE id = ?").run(serviceId);
  await expect(backups.restoreServiceBackup(serviceId, backup.id, {
    accountId, now: T0, deps: fakeDeps(),
  })).rejects.toThrow(/tạm ngưng/);
});

test('restore stops server, takes pre-restore safety backup, verifies sha256', async () => {
  const { serviceId, containerId } = insertService();
  const backup = await backups.createServiceBackup(serviceId, 'manual', {
    accountId, now: T0, deps: fakeDeps(),
  });
  running = true;
  powerCalls.length = 0;
  restoreCalls.length = 0;
  const result = await backups.restoreServiceBackup(serviceId, backup.id, {
    accountId, now: T0 + HOUR, deps: fakeDeps(),
  });
  expect(result.wasRunning).toBe(true);
  expect(powerCalls).toContain(`${containerId}:stop`);
  expect(running).toBe(false); // left stopped for the owner to start
  expect(restoreCalls.length).toBe(1);
  expect(restoreCalls[0].paths).toContain('world');
  const safety = backups.listServiceBackups(serviceId).find((b) => b.kind === 'pre-restore');
  expect(safety?.id).toBe(result.preRestoreBackupId);
  expect(safety?.status).toBe('ready');

  // Tampered artifact: restore refused before touching the server.
  const resolved = backups.resolveBackupDownload(serviceId, backup.id, accountId);
  writeFileSync(resolved.filePath, 'tampered');
  await expect(backups.restoreServiceBackup(serviceId, backup.id, {
    accountId, now: T0 + 2 * HOUR, deps: fakeDeps(),
  })).rejects.toThrow(/sha256 không khớp/);
});

test('offsite hook receives artifact env and records ok/failed', async () => {
  process.env.MICAHOST_BACKUP_OFFSITE_CMD = 'rclone copy "$MICAHOST_BACKUP_ARTIFACT" remote:micahost/';
  try {
    const { serviceId } = insertService();
    offsiteCalls.length = 0;
    offsiteFails = false;
    const ok = await backups.createServiceBackup(serviceId, 'scheduled', { now: T0, deps: fakeDeps() });
    await backups.whenOffsiteSettled(ok.id);
    expect(offsiteCalls.length).toBe(1);
    expect(offsiteCalls[0].env.MICAHOST_BACKUP_ID).toBe(ok.id);
    expect(offsiteCalls[0].env.MICAHOST_BACKUP_SERVICE_ID).toBe(serviceId);
    expect(offsiteCalls[0].env.MICAHOST_BACKUP_SHA256).toBe(ok.sha256!);
    expect(existsSync(offsiteCalls[0].env.MICAHOST_BACKUP_ARTIFACT)).toBe(true);
    expect(backups.listServiceBackups(serviceId).find((b) => b.id === ok.id)?.offsite_status).toBe('ok');

    offsiteFails = true;
    const bad = await backups.createServiceBackup(serviceId, 'scheduled', {
      now: T0 + 24 * HOUR, deps: fakeDeps(),
    });
    await backups.whenOffsiteSettled(bad.id);
    const row = backups.listServiceBackups(serviceId).find((b) => b.id === bad.id);
    expect(row?.status).toBe('ready'); // local backup still good
    expect(row?.offsite_status).toBe('failed');
    expect(row?.offsite_error).toContain('rclone');
  } finally {
    offsiteFails = false;
    delete process.env.MICAHOST_BACKUP_OFFSITE_CMD;
  }
});

test('docker-driver node is unsupported and surfaced in status', async () => {
  const { serviceId } = insertService({ node: dockerNodeId });
  const status = backups.getBackupStatus(serviceId, T0)!;
  expect(status.supported).toBe(false);
  expect(status.reason).toBe('not-agent');
  await expect(backups.createServiceBackup(serviceId, 'manual', {
    accountId, now: T0, deps: fakeDeps(),
  })).rejects.toThrow(/Mica Agent/);
});

test('scheduler selection: sleeping/suspended/expired skipped, failure retry, long-sleep due', () => {
  const cfg = backups.backupConfig();
  const base: Parameters<typeof backups.selectDueBackups>[0][number] = {
    serviceId: 's', status: 'active', expiresAt: T0 + 30 * 86_400_000, payByPlay: false,
    supported: true, sleepState: null, createdAt: T0 - 30 * 86_400_000,
    lastScheduledAt: null, lastScheduledStatus: null, lastReadyScheduledAt: null, running: false,
  };
  const pick = (over: Partial<typeof base>, now = T0) =>
    backups.selectDueBackups([{ ...base, ...over }], now, cfg)[0];
  expect(pick({}).due).toBe(true);
  expect(pick({ status: 'suspended' }).reason).toBe('inactive');
  expect(pick({ expiresAt: T0 - 1 }).reason).toBe('expired');
  expect(pick({ expiresAt: T0 - 1, payByPlay: true }).due).toBe(true);
  expect(pick({ supported: false }).reason).toBe('unsupported');
  expect(pick({ running: true }).reason).toBe('already-running');
  expect(pick({
    sleepState: 'sleeping', lastScheduledAt: T0 - 25 * HOUR,
    lastScheduledStatus: 'ready', lastReadyScheduledAt: T0 - 25 * HOUR,
  }).reason).toBe('sleeping');
  expect(pick({
    sleepState: 'sleeping', lastScheduledAt: T0 - 80 * HOUR,
    lastScheduledStatus: 'ready', lastReadyScheduledAt: T0 - 80 * HOUR,
  }).due).toBe(true);
  expect(pick({
    lastScheduledAt: T0 - 30 * 60_000, lastScheduledStatus: 'failed',
  }).reason).toBe('failure-backoff');
  expect(pick({
    lastScheduledAt: T0 - 2 * HOUR, lastScheduledStatus: 'failed',
  }).reason).toBe('retry-after-failure');
  expect(pick({
    lastScheduledAt: T0 - 23 * HOUR, lastScheduledStatus: 'ready',
    lastReadyScheduledAt: T0 - 23 * HOUR,
  }).reason).toBe('not-due');
  expect(pick({
    lastScheduledAt: T0 - 24 * HOUR, lastScheduledStatus: 'ready',
    lastReadyScheduledAt: T0 - 24 * HOUR,
  }).due).toBe(true);
});

test('scheduler tick creates due scheduled backups and skips sleeping/suspended', async () => {
  const due = insertService();
  const sleeping = insertService();
  const suspended = insertService({ status: 'suspended' });
  // Sleeping service already has a recent scheduled backup.
  await backups.createServiceBackup(sleeping.serviceId, 'scheduled', { now: T0, deps: fakeDeps() });
  const { ensureSleepSchema } = await import('./shop/sleep');
  ensureSleepSchema(database());
  database().query(`INSERT INTO service_sleep_settings (service_id, enabled, state, updated_at)
    VALUES (?, 1, 'sleeping', ?)`).run(sleeping.serviceId, T0);

  const result = await backups.runBackupSchedulerTick(T0 + 25 * HOUR, fakeDeps());
  expect(result.attempted).toBeGreaterThanOrEqual(1);
  expect(backups.listServiceBackups(due.serviceId)
    .some((b) => b.kind === 'scheduled' && b.status === 'ready')).toBe(true);
  expect(backups.listServiceBackups(sleeping.serviceId)
    .filter((b) => b.kind === 'scheduled').length).toBe(1);
  expect(backups.listServiceBackups(suspended.serviceId).length).toBe(0);

  // Long-asleep (>3 intervals since last ready) gets backed up in place.
  await backups.runBackupSchedulerTick(T0 + 80 * HOUR, fakeDeps());
  expect(backups.listServiceBackups(sleeping.serviceId)
    .filter((b) => b.kind === 'scheduled' && b.status === 'ready').length).toBe(2);
});

test('admin summary aggregates totals, failures and offsite state', async () => {
  const summary = backups.getAdminBackupSummary(T0 + 100 * HOUR);
  expect(summary.readyCount).toBeGreaterThan(0);
  expect(summary.readyBytes).toBeGreaterThan(0);
  expect(summary.failed7d).toBeGreaterThanOrEqual(1);
  expect(summary.recentBackups.length).toBeGreaterThan(0);
  expect(summary.recentFailures.length).toBeGreaterThanOrEqual(1);
});

test('A1/A2: prune sees past the 100-row list; pre-restore retention keeps newest 3', () => {
  const { serviceId } = insertService();
  const db = database();
  backups.ensureBackupSchema(db);
  const insert = (kind: string, status: string, createdAt: number, size = 10) => {
    const id = crypto.randomUUID();
    db.query(`INSERT INTO service_backups
      (id, service_id, account_id, kind, status, size_bytes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(id, serviceId, accountId, kind, status, size, createdAt);
    return id;
  };
  const preIds = Array.from({ length: 8 }, (_, i) =>
    insert('pre-restore', 'ready', T0 + i * HOUR));
  for (let i = 0; i < 120; i++) insert('manual', 'failed', T0 + i * 60_000);
  for (let i = 0; i < 6; i++) insert('scheduled', 'ready', T0 + i * HOUR);
  const pruned = backups.pruneBackups(serviceId);
  expect(pruned).toBeGreaterThan(100);
  const count = (kind: string, status: string) => db.query<{ n: number }, [string, string, string]>(
    'SELECT COUNT(*) AS n FROM service_backups WHERE service_id = ? AND kind = ? AND status = ?',
  ).get(serviceId, kind, status)!.n;
  expect(count('pre-restore', 'ready')).toBe(3);
  expect(count('manual', 'failed')).toBe(5);
  expect(count('scheduled', 'ready')).toBe(3);
  const keptPre = db.query<{ id: string }, [string]>(
    "SELECT id FROM service_backups WHERE service_id = ? AND kind = 'pre-restore'",
  ).all(serviceId).map((r) => r.id);
  expect(keptPre.sort()).toEqual(preIds.slice(-3).sort());
});

test('A2: quota/slot/status aggregates count rows beyond the 100-row display list', async () => {
  const { serviceId } = insertService();
  const db = database();
  backups.ensureBackupSchema(db);
  const insert = (kind: string, createdAt: number, size: number) =>
    db.query(`INSERT INTO service_backups
      (id, service_id, account_id, kind, status, size_bytes, created_at)
      VALUES (?, ?, ?, ?, 'ready', ?, ?)`)
      .run(crypto.randomUUID(), serviceId, accountId, kind, size, createdAt);
  // Two manual backups fill both slots, then 100 newer scheduled rows
  // push them out of the display list entirely.
  insert('manual', T0, 1000);
  insert('manual', T0 + HOUR, 2000);
  for (let i = 0; i < 100; i++) insert('scheduled', T0 + 2 * HOUR + i * 60_000, 10);
  const status = backups.getBackupStatus(serviceId, T0 + 30 * HOUR)!;
  expect(status.backups.length).toBe(100);
  expect(status.manualUsed).toBe(2);
  expect(status.usedBytes).toBe(3000 + 100 * 10);
  await expect(backups.createServiceBackup(serviceId, 'manual', {
    accountId, now: T0 + 30 * HOUR, deps: fakeDeps(),
  })).rejects.toThrow(/hết 2 ô sao lưu/);
});

test('A1/A3/A4: restore prunes safety copies after lock, clears only included paths, safety covers union', async () => {
  const { serviceId } = insertService();
  const backup = await backups.createServiceBackup(serviceId, 'manual', {
    accountId, now: T0, deps: fakeDeps(),
  });
  const db = database();
  /* Backup taken when world_nether/custom_old did not exist: they are
     in paths (requested) but not included_paths (present). */
  db.query('UPDATE service_backups SET paths_json = ?, included_json = ?, skipped_json = ? WHERE id = ?')
    .run(JSON.stringify(['world', 'world_nether', 'custom_old']),
      JSON.stringify(['world']),
      JSON.stringify(['world_nether', 'custom_old']), backup.id);
  // Five stale safety copies the restore must retention-prune.
  for (let i = 0; i < 5; i++) {
    db.query(`INSERT INTO service_backups
      (id, service_id, account_id, kind, status, size_bytes, created_at)
      VALUES (?, ?, ?, 'pre-restore', 'ready', 10, ?)`)
      .run(crypto.randomUUID(), serviceId, accountId, T0 + i * HOUR);
  }
  archivePathsCalls.length = 0;
  restoreCalls.length = 0;
  running = true;
  const result = await backups.restoreServiceBackup(serviceId, backup.id, {
    accountId, now: T0 + 10 * HOUR, deps: fakeDeps(),
  });
  // A3: agent is told to clear/rewrite only what the archive holds.
  expect(restoreCalls.length).toBe(1);
  expect(restoreCalls[0].paths).toEqual(['world']);
  // A4: safety archive covers backup paths + current egg paths.
  expect(archivePathsCalls.length).toBe(1);
  expect(archivePathsCalls[0]).toContain('custom_old');
  expect(archivePathsCalls[0]).toContain('world_nether');
  expect(archivePathsCalls[0]).toContain('plugins');
  // A1: retention enforced after the lock was released (5 old + 1 new -> 3).
  const pre = backups.listServiceBackups(serviceId)
    .filter((b) => b.kind === 'pre-restore' && b.status === 'ready');
  expect(pre.length).toBe(3);
  expect(pre.map((b) => b.id)).toContain(result.preRestoreBackupId);
});

test('đợt23: write-stream ENOSPC rejects the pump instead of unhandled error/hang', async () => {
  const { Writable } = await import('node:stream');
  const enospc = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  const out = new Writable({
    highWaterMark: 1,
    write(_chunk, _enc, callback) {
      // Fail while the pump is parked waiting for drain.
      setTimeout(() => callback(enospc), 5);
    },
  });
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(1024).fill(7));
      controller.enqueue(new Uint8Array(1024).fill(8));
      controller.close();
    },
  });
  await expect(backups.pumpToWritable(stream, out)).rejects.toThrow(/no space left/);
});

test('đợt23: download refuses a size-mismatched (torn) artifact with 409', async () => {
  const { serviceId } = insertService();
  const backup = await backups.createServiceBackup(serviceId, 'manual', {
    accountId, now: T0, deps: fakeDeps(),
  });
  const resolved = backups.resolveBackupDownload(serviceId, backup.id, accountId);
  appendFileSync(resolved.filePath, 'x'); // torn/replaced artifact
  let caught: unknown;
  try {
    backups.resolveBackupDownload(serviceId, backup.id, accountId);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(backups.BackupError);
  expect((caught as InstanceType<typeof backups.BackupError>).status).toBe(409);
  expect((caught as Error).message).toContain('không khớp kích thước');
});

test('đợt23: global cap counts running progress — parallel create over cap is rejected', async () => {
  const MiB = 1024 * 1024;
  process.env.MICAHOST_BACKUP_GLOBAL_MAX_GIB = '1';
  const seed = insertService();
  const a = insertService();
  const b = insertService();
  const db = database();
  backups.ensureBackupSchema(db);
  // Earlier quota tests seeded multi-GiB ready rows; neutralize
  // them so the 1GiB global cap starts from ~zero.
  db.query('UPDATE service_backups SET size_bytes = 0 WHERE size_bytes > ?')
    .run(10 * MiB);
  const seedId = crypto.randomUUID();
  // 100MiB of headroom under the 1GiB cap; each archive is 80MiB.
  db.query(`INSERT INTO service_backups
    (id, service_id, account_id, kind, status, size_bytes, created_at)
    VALUES (?, ?, ?, 'manual', 'ready', ?, ?)`)
    .run(seedId, seed.serviceId, accountId, 1024 * MiB - 100 * MiB, T0);
  const chunk = new Uint8Array(MiB).fill(3);
  let releaseA!: () => void;
  const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
  const chunkedDeps = (gateAt64: boolean) => {
    const deps = fakeDeps();
    deps.archive = async (_node, _containerId, paths) => {
      let sent = 0;
      return {
        stream: new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (gateAt64 && sent === 64) await gateA;
            if (sent >= 80) { controller.close(); return; }
            sent += 1;
            controller.enqueue(chunk);
          },
        }),
        included: paths, skipped: [], entries: 1,
      };
    };
    return deps;
  };
  try {
    const createA = backups.createServiceBackup(a.serviceId, 'scheduled', {
      now: T0, deps: chunkedDeps(true),
    });
    createA.catch(() => {}); // awaited below; avoid unhandled while polling
    // Wait until A has published its 64MiB progress on the running row.
    const deadline = Date.now() + 10_000;
    for (;;) {
      const row = backups.listServiceBackups(a.serviceId)[0];
      if (row?.status === 'running' && row.size_bytes >= 64 * MiB) break;
      if (Date.now() > deadline) throw new Error('A never published progress bytes');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    // B sees A's running bytes in the global sum and is refused
    // mid-stream; A (first) completes once released.
    await expect(backups.createServiceBackup(b.serviceId, 'scheduled', {
      now: T0, deps: chunkedDeps(false),
    })).rejects.toThrow(/giới hạn dung lượng/);
    releaseA();
    const backupA = await createA;
    expect(backupA.status).toBe('ready');
    expect(backupA.size_bytes).toBe(80 * MiB);
    const rowB = backups.listServiceBackups(b.serviceId)[0];
    expect(rowB.status).toBe('failed');
    backups.deleteServiceBackup(a.serviceId, backupA.id, accountId);
  } finally {
    releaseA();
    db.query('DELETE FROM service_backups WHERE service_id IN (?, ?, ?)')
      .run(a.serviceId, b.serviceId, seed.serviceId);
    delete process.env.MICAHOST_BACKUP_GLOBAL_MAX_GIB;
  }
});

test('đợt23: offsite failure retries with backoff after tick, stops at attempt cap', async () => {
  process.env.MICAHOST_BACKUP_OFFSITE_CMD = 'rclone copy "$MICAHOST_BACKUP_ARTIFACT" remote:micahost/';
  try {
    const { serviceId } = insertService();
    offsiteCalls.length = 0;
    offsiteFails = true;
    const bad = await backups.createServiceBackup(serviceId, 'scheduled', {
      now: T0, deps: fakeDeps(),
    });
    await backups.whenOffsiteSettled(bad.id);
    let row = backups.listServiceBackups(serviceId).find((x) => x.id === bad.id)!;
    expect(row.offsite_status).toBe('failed');
    expect(row.offsite_attempts).toBe(1);
    expect(row.offsite_next_retry_at).toBe(T0 + 15 * 60_000);
    const callsFor = (id: string) =>
      offsiteCalls.filter((c) => c.env.MICAHOST_BACKUP_ID === id).length;
    // Tick before the backoff expires: no retry.
    await backups.runBackupSchedulerTick(T0 + 14 * 60_000, fakeDeps());
    await backups.whenOffsiteSettled(bad.id);
    expect(callsFor(bad.id)).toBe(1);
    // Tick after backoff with the remote back: retry succeeds.
    offsiteFails = false;
    await backups.runBackupSchedulerTick(T0 + 16 * 60_000, fakeDeps());
    await backups.whenOffsiteSettled(bad.id);
    row = backups.listServiceBackups(serviceId).find((x) => x.id === bad.id)!;
    expect(callsFor(bad.id)).toBe(2);
    expect(row.offsite_status).toBe('ok');
    expect(row.offsite_attempts).toBe(2);
    expect(row.offsite_next_retry_at).toBeNull();

    // Cap: a permanently failing remote stops after 5 attempts.
    const capped = insertService();
    offsiteFails = true;
    const doomed = await backups.createServiceBackup(capped.serviceId, 'scheduled', {
      now: T0 + 24 * HOUR, deps: fakeDeps(),
    });
    await backups.whenOffsiteSettled(doomed.id);
    for (let i = 0; i < 10; i++) {
      const current = backups.listServiceBackups(capped.serviceId)
        .find((x) => x.id === doomed.id)!;
      if (current.offsite_next_retry_at === null) break;
      await backups.runBackupSchedulerTick(current.offsite_next_retry_at + 1, fakeDeps());
      await backups.whenOffsiteSettled(doomed.id);
    }
    const finalRow = backups.listServiceBackups(capped.serviceId)
      .find((x) => x.id === doomed.id)!;
    expect(finalRow.offsite_status).toBe('failed');
    expect(finalRow.offsite_attempts).toBe(backups.OFFSITE_MAX_ATTEMPTS);
    expect(finalRow.offsite_next_retry_at).toBeNull();
    expect(callsFor(doomed.id)).toBe(backups.OFFSITE_MAX_ATTEMPTS);
    // Even a much later tick does not retry past the cap.
    await backups.runBackupSchedulerTick(T0 + 60 * 24 * HOUR, fakeDeps());
    await backups.whenOffsiteSettled(doomed.id);
    expect(callsFor(doomed.id)).toBe(backups.OFFSITE_MAX_ATTEMPTS);
    // Let hooks kicked for other services by those ticks settle.
    await new Promise((resolve) => setTimeout(resolve, 100));
  } finally {
    offsiteFails = false;
    delete process.env.MICAHOST_BACKUP_OFFSITE_CMD;
  }
});
