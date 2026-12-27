import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Bughunt59 (2026-12-28): adversarial retention/deletion audit after
// comp26 published retention truth and flagged the launch risk:
// terminated monthly game/code data sat on the node disk forever
// (termination only stopped the container, released IP/subdomain
// and purged managed backups). Fixed: bounded deletion sweep in
// the billing tick (terminated game/code only, backoff/retry,
// kill-switch, event log), deleteInfraNode no longer strands
// attached containers, copy updated to the new reality.
const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const dbPath = join(tmpdir(), `micahost-bughunt59-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
const originalKillSwitch = process.env.MICAHOST_TERMINATED_CONTAINER_DELETE;
let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let shop: typeof import('./shop');
let accountId: number;
let nodeId: string;
let seq = 0;
const deleteCalls: string[] = [];
let deleteBehavior: (containerId: string) => Promise<void> = async () => {};

function insertService(opts: {
  status?: string; panelType?: string; containerId?: string | null;
  node?: string | null; productName?: string; retryAfter?: number | null;
  deletedAt?: number | null;
} = {}): string {
  seq += 1;
  const db = database();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  const productId = `hunt59-product-${seq}`;
  const productName = opts.productName ?? 'Minecraft Paper';
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES (?, 'hosting', ?, ?, '-', '-', '-', '-', 72000, '[]', 0, 0, 0)`)
    .run(productId, opts.panelType ?? 'game', productName);
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, ?, 'hosting', ?, 'SG', '2 vCPU', '4 GB', '20 GB', 1, 72000, 72000, 'cancelled', ?)`)
    .run(orderId, accountId, productId, productName, opts.panelType ?? 'game', Date.now());
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, docker_container_id, infra_node_id, container_deleted_at, container_delete_retry_after, created_at, expires_at)
    VALUES (?, ?, ?, ?, 'hosting', ?, 'SG', '2 vCPU', '4 GB', '20 GB', ?, ?, ?, ?, ?, ?, ?)`)
    .run(serviceId, orderId, accountId, productName, opts.panelType ?? 'game',
      opts.status ?? 'terminated',
      opts.containerId === undefined ? `mica-hunt59-${seq}` : opts.containerId,
      opts.node === undefined ? nodeId : opts.node,
      opts.deletedAt ?? null, opts.retryAfter ?? null,
      Date.now() - 40 * 86_400_000, Date.now() - 8 * 86_400_000);
  return serviceId;
}

function row(serviceId: string) {
  return database().query<{
    status: string; container_deleted_at: number | null;
    container_delete_attempts: number; container_delete_retry_after: number | null;
    container_delete_error: string | null;
  }, [string]>(`SELECT status, container_deleted_at, container_delete_attempts,
    container_delete_retry_after, container_delete_error FROM services WHERE id = ?`).get(serviceId)!;
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  delete process.env.MICAHOST_TERMINATED_CONTAINER_DELETE;
  ({ database, closeDatabase } = await import('./accounts'));
  shop = await import('./shop');
  const db = database();
  accountId = Number(db.query<{ id: number }, [number]>(
    `INSERT INTO accounts (email, password_hash, full_name, role, created_at)
     VALUES ('hunt59@example.com', 'x', 'Hunt59', 'customer', ?) RETURNING id`,
  ).get(Date.now())!.id);
  nodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, location, created_at, updated_at)
    VALUES (?, 'hunt59-node', 'mica-agent', 'http://127.0.0.1:9', '', 'SG', ?, ?)`)
    .run(nodeId, Date.now(), Date.now());
  shop.setTerminatedContainerDeleteForTests(async (_node, containerId) => {
    deleteCalls.push(containerId);
    await deleteBehavior(containerId);
  });
});

afterAll(() => {
  shop.setTerminatedContainerDeleteForTests(null);
  closeDatabase();
  rmSync(dbPath, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
  if (originalKillSwitch === undefined) delete process.env.MICAHOST_TERMINATED_CONTAINER_DELETE;
  else process.env.MICAHOST_TERMINATED_CONTAINER_DELETE = originalKillSwitch;
});

describe('bughunt59 terminated container/file deletion', () => {
  test('deletes terminated game/code only; never active/suspended/web/vps/demo/already-deleted', async () => {
    const eligible = insertService();
    const code = insertService({ panelType: 'code' });
    const active = insertService({ status: 'active' });
    const suspended = insertService({ status: 'suspended' });
    const web = insertService({ panelType: 'web' });
    const vps = insertService({ panelType: 'vps' });
    const demo = insertService({ productName: 'DEMO Minecraft' });
    const done = insertService({ deletedAt: Date.now() - 1000 });
    const noContainer = insertService({ containerId: null });
    const before = deleteCalls.length;
    const result = await shop.deleteTerminatedServiceContainers(Date.now(), 50);
    expect(result.deleted).toBe(2);
    expect(deleteCalls.length - before).toBe(2);
    expect(row(eligible).container_deleted_at).not.toBeNull();
    expect(row(code).container_deleted_at).not.toBeNull();
    for (const id of [active, suspended, web, vps, demo, noContainer]) {
      expect(row(id).container_deleted_at).toBeNull();
    }
    expect(row(done).container_deleted_at).not.toBeNull();
    // Event log records the deletion.
    const events = database().query<{ note: string }, [string]>(
      'SELECT note FROM service_events WHERE service_id = ?',).all(eligible);
    expect(events.some((e) => e.note.includes('đã xóa container và tệp trên node'))).toBe(true);
    // Idempotent: second sweep does not re-delete.
    const again = await shop.deleteTerminatedServiceContainers(Date.now(), 50);
    expect(again.attempted).toBe(0);
    expect(deleteCalls.length - before).toBe(2);
  });

  test('node failure backs off, records error/event, retries after backoff; 404 counts as deleted', async () => {
    const flaky = insertService();
    deleteBehavior = async () => { throw new Error('node unreachable'); };
    const now = Date.now();
    const failed = await shop.deleteTerminatedServiceContainers(now, 50);
    expect(failed.failed).toBe(1);
    expect(row(flaky).container_deleted_at).toBeNull();
    expect(row(flaky).container_delete_attempts).toBe(1);
    expect(row(flaky).container_delete_retry_after).toBe(now + 15 * 60_000);
    expect(row(flaky).container_delete_error).toContain('node unreachable');
    // Inside backoff: not retried.
    const early = await shop.deleteTerminatedServiceContainers(now + 60_000, 50);
    expect(early.attempted).toBe(0);
    // After backoff, agent 404 (already gone) stamps deleted.
    deleteBehavior = async () => {
      const error = new Error('server not found') as Error & { status: number };
      error.status = 404;
      throw error;
    };
    const retried = await shop.deleteTerminatedServiceContainers(now + 16 * 60_000, 50);
    expect(retried.deleted).toBe(1);
    expect(row(flaky).container_deleted_at).not.toBeNull();
    expect(row(flaky).container_delete_error).toBeNull();
    deleteBehavior = async () => {};
  });

  test('kill-switch pauses deletion without touching rows', async () => {
    const held = insertService();
    process.env.MICAHOST_TERMINATED_CONTAINER_DELETE = '0';
    try {
      const result = await shop.deleteTerminatedServiceContainers(Date.now(), 50);
      expect(result.skipped).toBe(true);
      expect(row(held).container_deleted_at).toBeNull();
    } finally {
      delete process.env.MICAHOST_TERMINATED_CONTAINER_DELETE;
    }
    const result = await shop.deleteTerminatedServiceContainers(Date.now(), 50);
    expect(result.deleted).toBe(1);
    expect(row(held).container_deleted_at).not.toBeNull();
  });

  test('deleteInfraNode refuses to strand attached containers, allows after deletion', async () => {
    const attached = insertService({ status: 'active' });
    expect(() => shop.deleteInfraNode(nodeId)).toThrow('chưa xóa');
    // Terminate + sweep clears the game container, but the row above
    // was active during refusal; terminate it now and sweep.
    database().query("UPDATE services SET status = 'terminated' WHERE id = ?").run(attached);
    await shop.deleteTerminatedServiceContainers(Date.now(), 50);
    expect(row(attached).container_deleted_at).not.toBeNull();
    // Other fixtures still reference the node with undeleted
    // containers (web/vps/demo/active-path rows): still refused.
    expect(() => shop.deleteInfraNode(nodeId)).toThrow('chưa xóa');
    // A fresh node with nothing attached deletes cleanly.
    const emptyNode = crypto.randomUUID();
    database().query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, location, created_at, updated_at)
      VALUES (?, 'hunt59-empty', 'docker', 'http://127.0.0.1:9', '', 'SG', ?, ?)`)
      .run(emptyNode, Date.now(), Date.now());
    shop.deleteInfraNode(emptyNode);
    expect(shop.getInfraNode(emptyNode)).toBeNull();
  });

  test('copy matches the new reality in VI+EN; no stale no-deletion promise', () => {
    for (const rel of ['src/lib/locales/vi.ts', 'src/lib/locales/legal-vi.ts']) {
      const text = read(rel);
      expect(text).toContain('container và tệp trên node');
      expect(text).toContain('lượt dọn định kỳ sau chấm dứt');
      expect(text).not.toContain('chưa công bố thời điểm xóa container');
    }
    for (const rel of ['src/lib/locales/en.ts', 'src/lib/locales/legal-en.ts']) {
      const text = read(rel);
      expect(text).toContain('container and files on the node are also deleted on a scheduled cleanup run after termination');
      expect(text).not.toContain('has not published when the container');
    }
    expect(read('src/lib/locales/customer-vi.ts')).toContain('container và tệp trên node sẽ bị xóa ở lượt dọn định kỳ sau chấm dứt');
    expect(read('src/lib/locales/customer-en.ts')).toContain('container and files on the node are deleted on a scheduled cleanup run after termination');
    // Web/VPS residual stays honest.
    expect(read('src/lib/locales/vi.ts')).toContain('chưa công bố mốc tự động xóa dữ liệu Web/VPS');
    expect(read('src/lib/locales/en.ts')).toContain('has not published an automatic deletion date for Web/VPS data');
    // Scheduler wiring + kill-switch documented.
    expect(read('server/shop.ts')).toContain('await deleteTerminatedServiceContainers()');
    expect(read('.env.example')).toContain('MICAHOST_TERMINATED_CONTAINER_DELETE');
  });
});
