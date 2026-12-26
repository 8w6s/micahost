import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * Bughunt15 (money/provisioning, first real sale):
 * M1 node capacity race, M2 catalog-editor publish notify miss,
 * M3 interest mock-notified never retried + owner spam,
 * L1 bootstrap agent-source URL shell injection.
 */
const dir = mkdtempSync(join(tmpdir(), 'micahost-hunt15-'));
process.env.MICAHOST_DB = join(dir, 'hunt15.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const pub = await import('./publish');
const prov = await import('./ovh/provisioning');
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

function insertAccount(email: string) {
  return Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, 'test', 'customer', 0)",
  ).run(email).lastInsertRowid);
}

function insertProduct(id: string, enabled = 0) {
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations,
     enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', 'game', ?, '2 vCPU', '4 GB', '40 GB NVMe', 'Hunt15 test',
     95000, '["Singapore, SG"]', ?, ?,
     '{"eggId":"factorio","dockerImage":"example/factorio:2.0.0"}', ?)`)
    .run(id, `Gói ${id}`, enabled, enabled ? 0 : 1, Date.now());
}

beforeAll(() => {
  accounts.closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'hunt15b.sqlite');
  db = accounts.database();
  shop.seedCatalog();
  alice = insertAccount('alice@hunt15.test');
  bob = insertAccount('bob@hunt15.test');
  insertProduct('h15-game-4gb');
  const now = Date.now();
  db.query(`INSERT INTO infra_nodes
    (id, name, driver, endpoint, auth_token, location, cpu_cores, ram_gb, disk_gb, enabled, created_at, updated_at)
    VALUES ('h15-node', 'Node H15', 'mica-agent', 'https://node-h15.example.test', ?, 'Singapore, SG', 8, 8, 500, 1, ?, ?)`)
    .run('x'.repeat(40), now, now);
}, 60_000);

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

test('M2: publishing via catalog editor (draft -> visible) notifies interest', async () => {
  pub.registerInterest(alice, 'h15-game-4gb', 'monthly');
  const saved = shop.saveCatalogProduct({
    id: 'h15-game-4gb', kind: 'hosting', panelType: 'game', name: 'Gói h15-game-4gb',
    cpu: '2 vCPU', ram: '4 GB', disk: '40 GB NVMe', useCase: 'Hunt15 test plan',
    price: 95_000, enabled: true, selectedLocations: ['Singapore, SG'],
  });
  expect(saved.published).toBe(true);
  // No SMTP in tests: channel records 'mock', but the entry must be
  // claimed as notified (in-account banner) without an admin re-click.
  expect(await waitFor(() => pub.myInterests(alice)
    .find((e) => e.product_id === 'h15-game-4gb')?.status === 'notified')).toBe(true);
});

test('M3: interest notified via mock (SMTP down) is retried later, then stops', async () => {
  const entry = pub.myInterests(alice).find((e) => e.product_id === 'h15-game-4gb')!;
  expect(entry.notify_channel).toBe('mock');
  // Age the mock attempt past the retry throttle, SMTP now works.
  db.query('UPDATE plan_interest SET notified_at = ? WHERE id = ?')
    .run(Date.now() - 2 * 3_600_000, entry.id);
  const sent: string[] = [];
  const notified = await pub.notifyInterestIfSalesOpen({
    notifier: async (e) => { sent.push(e.id); return true; },
  });
  expect(sent).toEqual([entry.id]);
  expect(notified[0]?.notify_channel).toBe('email');
  // Delivered for real: never again.
  expect(await pub.notifyInterestIfSalesOpen({
    notifier: async (e) => { sent.push(e.id); return true; },
  })).toHaveLength(0);
  expect(sent).toHaveLength(1);
});

test('M3: interest owner who already bought is not notified; entry closes', async () => {
  insertProduct('h15-game-owned', 1);
  // Bob registered while draft in spirit: insert directly (sales open
  // blocks fresh registration), plus a live service for the same plan.
  const now = Date.now();
  const interestId = randomUUID();
  db.query(`INSERT INTO plan_interest
    (id, account_id, product_id, product_name, panel_type, billing_type, status, created_at, updated_at)
    VALUES (?, ?, 'h15-game-owned', 'Gói h15-game-owned', 'game', 'monthly', 'active', ?, ?)`)
    .run(interestId, bob, now, now);
  const orderId = randomUUID();
  db.query(`INSERT INTO orders
    (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk,
     term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'h15-game-owned', 'Gói h15-game-owned', 'hosting', 'game', 'Singapore, SG',
     '2 vCPU', '4 GB', '40 GB NVMe', 1, 95000, 95000, 'active', ?)`)
    .run(orderId, bob, now);
  db.query(`INSERT INTO services
    (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk,
     status, created_at, expires_at)
    VALUES (?, ?, ?, 'Gói h15-game-owned', 'hosting', 'game', 'Singapore, SG',
     '2 vCPU', '4 GB', '40 GB NVMe', 'active', ?, ?)`)
    .run(randomUUID(), orderId, bob, now, now + 30 * 86_400_000);
  const sent: string[] = [];
  await pub.notifyInterestIfSalesOpen({
    notifier: async (e) => { sent.push(e.id); return true; },
  });
  expect(sent).not.toContain(interestId);
  expect(pub.myInterests(bob).some((e) => e.id === interestId)).toBe(false);
});

test('M1: reserving a node for provisioning is capacity-checked atomically', () => {
  const node = shop.listInfraNodes().find((n) => n.id === 'h15-node')!;
  const mkService = () => {
    const now = Date.now();
    const orderId = randomUUID();
    const serviceId = randomUUID();
    db.query(`INSERT INTO orders
      (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk,
       term_months, monthly_price, amount, status, created_at)
      VALUES (?, ?, 'h15-game-4gb', 'Gói h15', 'hosting', 'game', 'Singapore, SG',
       '2 vCPU', '6 GB', '40 GB NVMe', 1, 95000, 95000, 'provisioning', ?)`)
      .run(orderId, alice, now);
    db.query(`INSERT INTO services
      (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk,
       status, created_at, expires_at)
      VALUES (?, ?, ?, 'Gói h15', 'hosting', 'game', 'Singapore, SG',
       '2 vCPU', '6 GB', '40 GB NVMe', 'provisioning', ?, ?)`)
      .run(serviceId, orderId, alice, now, now + 30 * 86_400_000);
    return serviceId;
  };
  const need = { cores: 2, memoryMb: 6 * 1024, diskMb: 40 * 1024 };
  const first = mkService();
  const second = mkService();
  // Node has 8GB: first 6GB reservation lands, second must fail loudly
  // instead of both provisioning onto the node (oversell race).
  expect(shop.reserveContainerNodeForProvision(first, node, need, true)).toBe(true);
  expect(shop.reserveContainerNodeForProvision(second, node, need, true)).toBe(false);
  const rows = db.query<{ id: string; infra_node_id: string | null }, [string, string]>(
    'SELECT id, infra_node_id FROM services WHERE id IN (?, ?)',
  ).all(first, second);
  expect(rows.find((r) => r.id === first)?.infra_node_id).toBe('h15-node');
  expect(rows.find((r) => r.id === second)?.infra_node_id).toBeNull();
  // Provision failure releases the reservation so retry/other sales fit.
  shop.markServiceProvisionFailed(first, null, 'test failure');
  expect(db.query<{ infra_node_id: string | null }, [string]>(
    'SELECT infra_node_id FROM services WHERE id = ?').get(first)?.infra_node_id).toBeNull();
});

test('L1: bootstrap agent-source URL cannot inject shell', () => {
  const p = prov.createProvisioning({ planId: 'rise-game-1', region: 'sgp', nodeName: 'h15-boot', mock: true });
  expect(() => prov.buildBootstrapScript(p, 'https://example.invalid/$(touch${IFS}/tmp/pwn)/agent.ts')).toThrow();
  expect(() => prov.buildBootstrapScript(p, 'http://example.invalid/agent.ts')).toThrow();
  const ok = prov.buildBootstrapScript(p, 'https://example.invalid/agent/agent.ts');
  expect(ok).toContain("curl -fsSL 'https://example.invalid/agent/agent.ts'");
});
