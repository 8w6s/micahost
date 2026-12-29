import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * Prod5: bật node hạ tầng (saveInfraNode chuyển sang enabled) phải tự
 * báo interest + kiểm slot waitlist cho gói đã xuất bản — không chờ
 * admin bấm tay ở màn Xuất bản. Claim-first idempotent, lỗi notify
 * không chặn bật node (log + audit).
 */
const dir = mkdtempSync(join(tmpdir(), 'micahost-node-enable-'));
process.env.MICAHOST_DB = join(dir, 'node-enable.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const pub = await import('./publish');
let db = accounts.database();
let alice = 0;
let bob = 0;

async function waitFor(check: () => boolean, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return check();
}

const interestStatus = () => db.query<{ status: string; notified_at: number | null }, [number]>(
  'SELECT status, notified_at FROM plan_interest WHERE account_id = ?', ).get(alice);
const waitlistStatus = () => db.query<{ status: string; notified_at: number | null }, [number]>(
  'SELECT status, notified_at FROM plan_waitlist WHERE account_id = ?', ).get(bob);

beforeAll(() => {
  accounts.closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'node-enable2.sqlite');
  db = accounts.database();
  shop.seedCatalog();
  const insertAccount = (email: string) => Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, 'test', 'customer', 0)",
  ).run(email).lastInsertRowid);
  alice = insertAccount('alice@node-enable.test');
  bob = insertAccount('bob@node-enable.test');
  // Gói đã xuất bản (enabled) nhưng chưa có node: chưa mở bán thật.
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations,
     enabled, is_template, provision_config, updated_at)
    VALUES ('ne-game-4gb', 'hosting', 'game', 'Gói NE 4GB', '2 vCPU', '4 GB', '40 GB NVMe',
     'Node enable test', 95000, '["Singapore"]', 1, 0,
     '{"eggId":"factorio","dockerImage":"example/factorio:2.0.0"}', ?)`)
    .run(Date.now());
  pub.registerInterest(alice, 'ne-game-4gb', 'monthly');
  const now = Date.now();
  db.query(`INSERT INTO plan_waitlist
    (id, account_id, product_id, product_name, ram_gb, status, created_at, updated_at)
    VALUES (?, ?, 'ne-game-4gb', 'Gói NE 4GB', 4, 'waiting', ?, ?)`)
    .run(randomUUID(), bob, now, now);
}, 60_000);

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

test('node-enable: lưu node tắt không báo; bật node báo interest + waitlist, có audit', async () => {
  const nodeInput = {
    name: 'Node NE', driver: 'mica-agent', endpoint: 'https://node-ne.example.test',
    // Weak-token guard: agent tokens need >=8 distinct characters.
    authToken: `${randomUUID()}${randomUUID()}`, location: 'Singapore', cpuCores: 8, ramGb: 32, diskGb: 500, actorId: 'system' as const,
  };
  const disabled = shop.saveInfraNode({ ...nodeInput, enabled: false });
  expect(disabled.enabled).toBe(0);
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(interestStatus()?.status).toBe('active');
  expect(waitlistStatus()?.status).toBe('waiting');

  const enabled = shop.saveInfraNode({ ...nodeInput, id: disabled.id, enabled: true });
  expect(enabled.enabled).toBe(1);
  expect(await waitFor(() => interestStatus()?.status === 'notified'
    && waitlistStatus()?.status === 'notified')).toBe(true);
  const audit = db.query<{ detail: string }, []>(
    "SELECT detail FROM admin_audit_logs WHERE action = 'Báo mở bán sau bật node' ORDER BY id DESC",
  ).get();
  expect(audit?.detail).toContain('interest đã báo 1');
  expect(audit?.detail).toContain('waitlist đã báo 1');
});

test('node-enable: tắt rồi bật lại không báo trùng (claim-first idempotent)', async () => {
  const node = shop.listInfraNodes()[0];
  const before = { interest: interestStatus()?.notified_at, waitlist: waitlistStatus()?.notified_at };
  const base = {
    id: node.id, name: node.name, driver: node.driver, endpoint: node.endpoint,
    location: node.location, cpuCores: node.cpu_cores, ramGb: node.ram_gb, diskGb: node.disk_gb,
    actorId: 'system' as const,
  };
  shop.saveInfraNode({ ...base, enabled: false });
  shop.saveInfraNode({ ...base, enabled: true });
  // Chờ audit của lượt bật thứ hai rồi mới so notified_at.
  expect(await waitFor(() => (db.query<{ cnt: number }, []>(
    "SELECT COUNT(*) AS cnt FROM admin_audit_logs WHERE action = 'Báo mở bán sau bật node'",
  ).get()?.cnt ?? 0) >= 2)).toBe(true);
  expect(interestStatus()?.notified_at).toBe(before.interest);
  expect(waitlistStatus()?.notified_at).toBe(before.waitlist);
  const audit = db.query<{ detail: string }, []>(
    "SELECT detail FROM admin_audit_logs WHERE action = 'Báo mở bán sau bật node' ORDER BY id DESC",
  ).get();
  expect(audit?.detail).toContain('interest đã báo 0');
  expect(audit?.detail).toContain('waitlist đã báo 0');
});

test('node-enable: notify lỗi không throw, nhánh còn lại vẫn chạy, audit ghi lỗi', async () => {
  const node = shop.listInfraNodes()[0];
  const result = await shop.notifySalesOpenAfterNodeEnable(node, null, {
    notifyInterest: async () => { throw new Error('smtp boom'); },
    notifyWaitlist: async () => [{ id: 'w1' }],
  });
  expect(result.interestNotified).toBe(0);
  expect(result.waitlistNotified).toBe(1);
  expect(result.errors).toEqual(['interest: smtp boom']);
  const audit = db.query<{ detail: string }, []>(
    "SELECT detail FROM admin_audit_logs WHERE action = 'Báo mở bán sau bật node (có lỗi)' ORDER BY id DESC",
  ).get();
  expect(audit?.detail).toContain('smtp boom');
});
