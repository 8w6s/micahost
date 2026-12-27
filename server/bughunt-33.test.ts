import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
setDefaultTimeout(30_000);

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const dbPath = join(tmpdir(), `micahost-hunt33-${crypto.randomUUID()}.sqlite`);
const backupDir = mkdtempSync(join(tmpdir(), 'micahost-hunt33-artifacts-'));
const originalEnv = { ...process.env };
let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let backups: typeof import('./service-backups');
let accountId: number;
let nodeId: string;
const T0 = Date.UTC(2026, 11, 27, 0, 0, 0);
const HOUR = 3_600_000;
const RAW = 'agent archive failed: open /srv/servers/x/world/region/r.0.0.mca: permission denied (errno 13)';

function insertService(createdAt = T0) {
  const db = database();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, ptero_backups, created_at)
    VALUES (?, ?, 'hunt33-product', 'Minecraft Paper', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', 1, 72000, 72000, 'active', 3, ?)`)
    .run(orderId, accountId, createdAt);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, docker_container_id, infra_node_id, ip_address)
    VALUES (?, ?, ?, 'Minecraft Paper', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', 'active', ?, ?, ?, ?, '127.0.0.1')`)
    .run(serviceId, orderId, accountId, createdAt, T0 + 30 * 86_400_000,
      `ctr-${serviceId.slice(0, 8)}`, nodeId);
  return serviceId;
}

function insertBackup(serviceId: string, kind: string, status: string, at: number) {
  const db = database();
  backups.ensureBackupSchema(db);
  db.query(`INSERT INTO service_backups
    (id, service_id, account_id, kind, status, size_bytes, sha256, paths_json, included_json, skipped_json, entries, created_at, completed_at)
    VALUES (?, ?, ?, ?, ?, 1024, ?, '["world"]', '["world"]', '[]', 3, ?, ?)`)
    .run(crypto.randomUUID(), serviceId, accountId, kind, status,
      status === 'ready' ? 'a'.repeat(64) : null, at, at + 1000);
}

async function setSleeping(serviceId: string) {
  const { ensureSleepSchema } = await import('./shop/sleep');
  ensureSleepSchema(database());
  database().query(`INSERT INTO service_sleep_settings (service_id, enabled, state, updated_at)
    VALUES (?, 1, 'sleeping', ?)`).run(serviceId, T0);
}

function deps(overrides: Partial<import('./service-backups').BackupDeps> = {}) {
  const base: import('./service-backups').BackupDeps = {
    archive: async (_node, _containerId, paths) => ({
      stream: new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new Uint8Array(128).fill(7)); controller.close(); },
      }),
      included: paths, skipped: [], entries: 3,
    }),
    restore: async () => ({ files: 3, dirs: 1, bytes: 128 }),
    inspectRunning: async () => false,
    power: async () => {},
    consoleCommand: async () => {},
    offsite: async () => {},
    sleep: async () => {},
  };
  return { ...base, ...overrides };
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  process.env.MICAHOST_BACKUP_DIR = backupDir;
  delete process.env.MICAHOST_BACKUP_OFFSITE_CMD;
  ({ database, closeDatabase } = await import('./accounts'));
  backups = await import('./service-backups');
  const db = database();
  accountId = Number(db.query("INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', 'customer')")
    .run('hunt33@example.test').lastInsertRowid);
  nodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, enabled, created_at, updated_at)
    VALUES (?, 'agent-hunt33', 'mica-agent', 'http://127.0.0.1:9720', 'x', 1, ?, ?)`)
    .run(nodeId, T0, T0);
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, ptero_backups, provision_config, enabled, is_template, updated_at)
    VALUES ('hunt33-product', 'hosting', 'game', 'Minecraft Paper', '2 vCPU', '4 GB', '20 GB', 'game', 72000, '[]', 3, ?, 1, 0, ?)`)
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

describe('bughunt33 adversarial ux9 (backup/panel/games)', () => {
  test('next-auto mirrors the sleeping skip, not just last+interval', async () => {
    // Ready 24h ago + sleeping: scheduler skips until ready+3 intervals.
    const sleeping = insertService(T0 - 10 * 86_400_000);
    insertBackup(sleeping, 'scheduled', 'ready', T0 - 24 * HOUR);
    await setSleeping(sleeping);
    expect(backups.getBackupStatus(sleeping, T0)!.nextScheduledAt).toBe(T0 + 48 * HOUR);

    // Fresh sleeping service: first backup waits out the same window
    // from service creation, it is not due at the next tick.
    const fresh = insertService(T0);
    await setSleeping(fresh);
    expect(backups.getBackupStatus(fresh, T0 + HOUR)!.nextScheduledAt).toBe(T0 + 72 * HOUR);

    // Long-asleep with a failed retry already due: due now, no extra wait.
    const longAsleep = insertService(T0 - 10 * 86_400_000);
    insertBackup(longAsleep, 'scheduled', 'ready', T0 - 80 * HOUR);
    insertBackup(longAsleep, 'scheduled', 'failed', T0 - 2 * HOUR);
    await setSleeping(longAsleep);
    expect(backups.getBackupStatus(longAsleep, T0)!.nextScheduledAt).toBe(T0 - HOUR);
  });

  test('failed create: raw agent error stays in DB/admin, out of customer channels', async () => {
    const serviceId = insertService();
    const failing = deps({ archive: async () => { throw new Error(RAW); } });
    let message = '';
    try {
      await backups.createServiceBackup(serviceId, 'manual', { accountId, now: T0, deps: failing });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).not.toContain('/srv/servers');
    expect(message).not.toContain('errno');
    const status = backups.getBackupStatus(serviceId, T0)!;
    // Task-tray outcome slot rides this payload for 10 minutes.
    expect(JSON.stringify(status)).not.toContain('/srv/servers');
    // VI service history renders event notes verbatim.
    const notes = database().query<{ note: string }, [string]>(
      'SELECT note FROM service_events WHERE service_id = ?').all(serviceId)
      .map((r) => r.note).join('\n');
    expect(notes).not.toContain('/srv/servers');
    // Ops still see the raw failure.
    expect(JSON.stringify(backups.getAdminBackupSummary(T0))).toContain('/srv/servers');
  });

  test('failed restore: raw agent error out of message/outcome/history, safety id kept', async () => {
    const serviceId = insertService();
    const ready = await backups.createServiceBackup(serviceId, 'manual', {
      accountId, now: T0, deps: deps(),
    });
    let message = '';
    try {
      await backups.restoreServiceBackup(serviceId, ready.id, {
        accountId, now: T0 + HOUR,
        deps: deps({ restore: async () => { throw new Error(RAW); } }),
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).not.toContain('/srv/servers');
    expect(message).toContain('bản sao lưu an toàn');
    const status = backups.getBackupStatus(serviceId, T0 + HOUR)!;
    expect(JSON.stringify(status)).not.toContain('/srv/servers');
    const notes = database().query<{ note: string }, [string]>(
      'SELECT note FROM service_events WHERE service_id = ?').all(serviceId)
      .map((r) => r.note).join('\n');
    expect(notes).not.toContain('/srv/servers');
  });

  test('backup card copy: no promise the current state cannot keep', () => {
    const panel = read('src/components/GameServerPanel.astro');
    // Failed row with no ready copy anywhere must not claim one works.
    expect(panel).toContain('bkFailedNoteNoReady');
    const vi = read('src/lib/locales/panel-vi.ts');
    const en = read('src/lib/locales/panel-en.ts');
    expect(vi).toContain('bkFailedNoteNoReady');
    expect(en).toContain('bkFailedNoteNoReady');
    // Offsite-failed note must not promise restore on inactive/unsupported
    // services where restore is disabled and refused.
    expect(vi).not.toContain('bản trên panel vẫn tải/khôi phục được');
    expect(en).not.toContain('can still be downloaded or restored');
    // Inactive note promises downloads only when export is really open
    // (pending/failed/terminated/closed-window cannot export a snapshot).
    expect(panel).toContain('bkInactiveNoteNoDownload');
    expect(panel).toContain('canExport');
  });

  test('snap/world failures in the backup card carry no raw agent error', () => {
    for (const file of ['server/service-backups.ts', 'server/micasnap.ts', 'server/world-import.ts']) {
      // Raw message may still be stored/logged for ops; it must never be
      // interpolated into a customer error message or history note.
      expect(read(file)).not.toContain(': ${message');
      expect(read(file)).not.toContain('(${message');
    }
  });
});
