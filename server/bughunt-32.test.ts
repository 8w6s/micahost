import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Bughunt 32 — adversarial comp9 backup/retention claims.
 * Majors: terminated services kept backups forever (owner could still
 * download after the 7-day window / abuse termination / session
 * retention deletion, artifacts counted against the global quota
 * forever); manual slots read the live catalog product instead of the
 * order snapshot; plan cards said backups "Off" (or uncapped >20)
 * while the real fallback/cap differ; code/bot copy claimed the whole
 * workspace is backed up while code eggs only archive data/; the game
 * page promised backups with no node-support caveat; env overrides of
 * the published 24h/keep-3/slot-3/7-day numbers warned nobody.
 */

const dbPath = join(tmpdir(), `micahost-hunt32-${crypto.randomUUID()}.sqlite`);
const backupDir = mkdtempSync(join(tmpdir(), 'micahost-hunt32-backups-'));
const originalEnv = { ...process.env };
const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let backups: typeof import('./service-backups');
let accountId: number;
let nodeId: string;

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

function fakeDeps(): import('./service-backups').BackupDeps {
  return {
    archive: async (_node, _containerId, paths) => ({
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(64).fill(7));
          controller.close();
        },
      }),
      included: paths,
      skipped: [],
      entries: 1,
    }),
    restore: async () => ({ files: 1, dirs: 0, bytes: 64 }),
    inspectRunning: async () => false,
    power: async () => {},
    consoleCommand: async () => {},
    offsite: async () => {},
    sleep: async () => {},
  };
}

function insertService(orderBackups: number) {
  const db = database();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, ptero_backups, created_at)
    VALUES (?, ?, 'hunt32-product', 'Minecraft Paper', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', 1, 72000, 72000, 'active', ?, ?)`)
    .run(orderId, accountId, orderBackups, T0);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, docker_container_id, infra_node_id, ip_address)
    VALUES (?, ?, ?, 'Minecraft Paper', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', 'active', ?, ?, ?, ?, '127.0.0.1')`)
    .run(serviceId, orderId, accountId, T0, T0 + 30 * 86_400_000,
      `ctr-${serviceId.slice(0, 8)}`, nodeId);
  return serviceId;
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  process.env.MICAHOST_BACKUP_DIR = backupDir;
  process.env.MICAHOST_BACKUP_MANUAL_COOLDOWN_MINUTES = '0';
  delete process.env.MICAHOST_BACKUP_OFFSITE_CMD;
  ({ database, closeDatabase } = await import('./accounts'));
  backups = await import('./service-backups');
  const db = database();
  accountId = Number(db.query("INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', 'customer')")
    .run('hunt32@example.test').lastInsertRowid);
  nodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, enabled, created_at, updated_at)
    VALUES (?, 'agent-1', 'mica-agent', 'http://127.0.0.1:9710', 'x', 1, ?, ?)`)
    .run(nodeId, T0, T0);
  // Catalog says 2 slots; orders below snapshot different values.
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, ptero_backups, provision_config, enabled, is_template, updated_at)
    VALUES ('hunt32-product', 'hosting', 'game', 'Minecraft Paper', '2 vCPU', '4 GB', '20 GB', 'game', 72000, '[]', 2, ?, 1, 0, ?)`)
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

test('manual slots come from the order snapshot, not the live catalog', () => {
  const bought5 = insertService(5);
  expect(backups.getBackupStatus(bought5, T0)!.manualSlots).toBe(5);
  // Order snapshot 0 = plan set no slots at purchase: published
  // fallback 3 applies, not whatever the catalog says today (2).
  const bought0 = insertService(0);
  expect(backups.getBackupStatus(bought0, T0)!.manualSlots).toBe(3);
  // Snapshot above the real cap is capped like enforcement.
  const bought50 = insertService(50);
  expect(backups.getBackupStatus(bought50, T0)!.manualSlots).toBe(20);
});

test('terminated service: backups unlisted, undownloadable, purged by sweep', async () => {
  const serviceId = insertService(3);
  const backup = await backups.createServiceBackup(serviceId, 'manual', {
    accountId, now: T0, deps: fakeDeps(),
  });
  const artifact = backups.resolveBackupDownload(serviceId, backup.id, accountId).filePath;
  expect(existsSync(artifact)).toBe(true);

  database().query("UPDATE services SET status = 'terminated' WHERE id = ?").run(serviceId);

  expect(backups.getBackupStatus(serviceId, T0)!.backups).toEqual([]);
  expect(() => backups.resolveBackupDownload(serviceId, backup.id, accountId))
    .toThrow(/chấm dứt|terminated/i);

  const purged = backups.purgeTerminatedServiceBackups();
  expect(purged).toBeGreaterThanOrEqual(1);
  expect(backups.listServiceBackups(serviceId)).toEqual([]);
  expect(existsSync(artifact)).toBe(false);
});

test('published numbers: env overrides warn instead of silently lying', async () => {
  const { validateProductionEnv } = await import('./env-validation');
  const base = { NODE_ENV: 'production' };
  const warned = (env: Record<string, string>) =>
    validateProductionEnv({ ...base, ...env }).warnings.join('\n');
  expect(warned({ MICAHOST_BACKUP_INTERVAL_HOURS: '48' })).toContain('published');
  expect(warned({ MICAHOST_BACKUP_KEEP_SCHEDULED: '7' })).toContain('published');
  expect(warned({ MICAHOST_BACKUP_MANUAL_SLOTS: '5' })).toContain('published');
  expect(warned({ MICAHOST_SNAP_WINDOW_DAYS: '30' })).toContain('published');
  expect(warned({
    MICAHOST_BACKUP_INTERVAL_HOURS: '24',
    MICAHOST_BACKUP_KEEP_SCHEDULED: '3',
    MICAHOST_BACKUP_MANUAL_SLOTS: '3',
    MICAHOST_SNAP_WINDOW_DAYS: '7',
  })).not.toContain('published');
});

test('copy truth: node caveat, code data/ scope, panel desc, plan slots', () => {
  const surfacesVi = read('src/lib/locales/surfaces-vi.ts');
  const surfacesEn = read('src/lib/locales/surfaces-en.ts');
  expect(surfacesVi).toContain('node hỗ trợ sao lưu tệp');
  expect(surfacesEn).toContain('nodes that support file backups');

  const legalVi = read('src/lib/locales/legal-vi.ts');
  const legalEn = read('src/lib/locales/legal-en.ts');
  // Code eggs archive only data/ — the whole workspace is not backed up.
  expect(legalVi).toContain('thư mục data/');
  expect(legalVi).not.toContain('Tệp bạn tự ghi trong workspace — kể cả tệp chứa token — là dữ liệu của bạn và được sao lưu như tệp thường');
  expect(legalEn).toContain('data/ folder');
  expect(legalEn).not.toContain('backed up like ordinary files');

  // Panel desc must not hardcode numbers/world-plugin: the schedule
  // stat below it is dynamic and code services have no world/plugins.
  const panelVi = read('src/lib/locales/panel-vi.ts');
  const panelEn = read('src/lib/locales/panel-en.ts');
  const bkVi = panelVi.match(/bkDesc: '([^']*)'/)?.[1] ?? '';
  const bkEn = panelEn.match(/bkDesc: '([^']*)'/)?.[1] ?? '';
  expect(bkVi).not.toContain('24 giờ');
  expect(bkVi).not.toContain('world/plugin');
  expect(bkEn).not.toContain('24 hours');
  expect(bkEn).not.toContain('World/plugin');

  // Plan surfaces: 0 slots shows the real fallback, >20 shows the cap,
  // never "Off" while backups actually run.
  const planCard = read('src/components/PlanCard.astro');
  expect(planCard).not.toContain('plan.ptero_backups || t.off');
  expect(planCard).toContain('Math.min(20, plan.ptero_backups || 3)');
  const workspace = read('src/components/CustomerWorkspace.astro');
  expect(workspace).not.toContain('currentPlan.ptero_backups || c.common.off');
  expect(workspace).toContain('Math.min(20, currentPlan.ptero_backups || 3)');
});
