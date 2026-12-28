import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
setDefaultTimeout(30_000);

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const dbPath = join(tmpdir(), `micahost-ux9-${crypto.randomUUID()}.sqlite`);
const originalEnv = { ...process.env };
let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let backups: typeof import('./service-backups');
let accountId: number;
let nodeId: string;
const T0 = Date.UTC(2026, 11, 27, 0, 0, 0);
const HOUR = 3_600_000;

function insertService(status = 'active', expiresAt = T0 + 30 * 86_400_000, node: string | null = nodeId) {
  const db = database();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, ptero_backups, created_at)
    VALUES (?, ?, 'ux9-product', 'Minecraft Paper', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', 1, 72000, 72000, 'active', 3, ?)`)
    .run(orderId, accountId, T0);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, docker_container_id, infra_node_id, ip_address)
    VALUES (?, ?, ?, 'Minecraft Paper', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', ?, ?, ?, ?, ?, '127.0.0.1')`)
    .run(serviceId, orderId, accountId, status, T0, expiresAt,
      node ? `ctr-${serviceId.slice(0, 8)}` : null, node);
  return serviceId;
}

function insertBackup(serviceId: string, kind: string, status: string, at: number,
  error: string | null = null, offsiteError: string | null = null) {
  const db = database();
  backups.ensureBackupSchema(db);
  db.query(`INSERT INTO service_backups
    (id, service_id, account_id, kind, status, size_bytes, sha256, paths_json, included_json, skipped_json, entries, error, offsite_status, offsite_error, created_at, completed_at)
    VALUES (?, ?, ?, ?, ?, 1024, ?, '["world"]', '["world"]', '[]', 3, ?, ?, ?, ?, ?)`)
    .run(crypto.randomUUID(), serviceId, accountId, kind, status,
      status === 'ready' ? 'a'.repeat(64) : null, error,
      offsiteError ? 'failed' : 'none', offsiteError, at, at + 1000);
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  backups = await import('./service-backups');
  const db = database();
  accountId = Number(db.query("INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', 'customer')")
    .run('ux9@example.test').lastInsertRowid);
  nodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, enabled, created_at, updated_at)
    VALUES (?, 'agent-ux9', 'mica-agent', 'http://127.0.0.1:9719', 'x', 1, ?, ?)`)
    .run(nodeId, T0, T0);
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, ptero_backups, provision_config, enabled, is_template, updated_at)
    VALUES ('ux9-product', 'hosting', 'game', 'Minecraft Paper', '2 vCPU', '4 GB', '20 GB', 'game', 72000, '[]', 3, ?, 1, 0, ?)`)
    .run(JSON.stringify({ eggId: 'minecraft-paper' }), T0);
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

describe('ux-audit9 regressions (backup/panel/games)', () => {
  test('backup status: no next-auto promise when suspended, unsupported, or failed-retry', () => {
    const suspended = insertService('suspended', T0 - 3 * 86_400_000);
    insertBackup(suspended, 'scheduled', 'ready', T0 - 4 * 86_400_000);
    expect(backups.getBackupStatus(suspended, T0)!.nextScheduledAt).toBeNull();

    const unsupported = insertService('active', T0 + 30 * 86_400_000, null);
    insertBackup(unsupported, 'scheduled', 'ready', T0 - HOUR);
    expect(backups.getBackupStatus(unsupported, T0)!.nextScheduledAt).toBeNull();

    const failed = insertService();
    insertBackup(failed, 'scheduled', 'failed', T0 - 2 * HOUR, 'agent archive failed: /srv/x permission denied');
    // Scheduler retries a failed scheduled backup after 1h, not 24h.
    expect(backups.getBackupStatus(failed, T0)!.nextScheduledAt).toBe(T0 - HOUR);

    const fresh = insertService();
    // First scheduled backup is due at the next tick, not "none yet".
    expect(backups.getBackupStatus(fresh, T0)!.nextScheduledAt).toBe(T0);
  });

  test('backup status: raw agent/offsite errors stay out of the customer payload', () => {
    const serviceId = insertService();
    insertBackup(serviceId, 'scheduled', 'failed', T0 - HOUR,
      'agent archive failed: open /srv/servers/x/world/region/r.0.0.mca: permission denied (errno 13)');
    insertBackup(serviceId, 'manual', 'ready', T0 - 2 * HOUR, null,
      'offsite hook exited 1: rclone copy /home/hatch/data/backups/x.tar.gz remote:bucket failed');
    const status = backups.getBackupStatus(serviceId, T0)!;
    const payload = JSON.stringify(status.backups);
    expect(payload).not.toContain('/srv/servers');
    expect(payload).not.toContain('rclone');
    expect(payload).not.toContain('/home/hatch');
    // Admin summary still sees the raw failure for ops.
    expect(JSON.stringify(backups.getAdminBackupSummary(T0))).toContain('/srv/servers');
  });

  test('panel backup card: dead actions carry a plain reason', () => {
    const panel = read('src/components/GameServerPanel.astro');
    // Create disabled for quota too, with slots/quota/inactive reasons.
    expect(panel).toContain('bkSlotsFull');
    expect(panel).toContain('bkQuotaFull');
    expect(panel).toContain('bkInactiveNote');
    // Restore cannot be clicked into a server refusal.
    expect(panel).toContain("action === 'restore' && (!st.supported || root.dataset.active !== 'true')");
    // Failed/offsite rows show plain copy, never the raw stored error.
    expect(panel).not.toContain('bits.push(String(row.error))');
    expect(panel).not.toContain('bits.push(String(row.offsite_error))');
    expect(panel).toContain('bkFailedNote');
  });

  test('panel backup card: confirm names the backup, dates carry the year', () => {
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain('bkRowLabel');
    expect(panel).toContain("replace('{label}'");
    expect(panel).toContain('bkVnYear'); // hunt67: year boundary in GMT+7, not browser tz
    expect(read('src/lib/locales/panel-vi.ts')).toContain('bkRestoreConfirm: \'Khôi phục bản {label} vào chính dịch vụ này?');
    expect(read('src/lib/locales/panel-en.ts')).toContain("bkRestoreConfirm: 'Restore the {label} backup into this same service?");
  });

  test('panel backup card: provisioning copy only while provisioning', () => {
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain("['pending', 'provisioning'].includes(msnapState?.serviceStatus)");
  });

  test('games: no Database / restart-schedule promise the panel cannot keep', () => {
    const detail = read('src/pages/games/[slug].astro');
    expect(detail).not.toContain("features.databases && 'Database'");
    expect(read('src/lib/locales/surfaces-vi.ts')).not.toContain('Lịch tự động (restart/sao lưu)');
    expect(read('src/lib/locales/surfaces-en.ts')).not.toContain('Schedules (restart/backup)');
    const card = read('src/components/PlanCard.astro');
    expect(card).not.toContain('plan.ptero_databases');
    expect(card).not.toContain('plan.ptero_allocations');
    const workspace = read('src/components/CustomerWorkspace.astro');
    expect(workspace).not.toContain('data-summary-databases');
    expect(workspace).not.toContain('data-summary-allocations');
  });
});
