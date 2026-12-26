import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'micahost-gate-'));
process.env.MICAHOST_DB = join(dir, 'gate.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const pub = await import('./publish');
let db = accounts.database();

let customerId = 0;
let customer2Id = 0;

function insertAccount(email: string) {
  return Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, 'test', 'customer', 0)",
  ).run(email).lastInsertRowid);
}

function insertProduct(id: string, price: number) {
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations,
     enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', 'game', ?, '2 vCPU', '4 GB', '40 GB NVMe', 'Gate test', ?, '[]', 1, 0, '{}', ?)`)
    .run(id, `Gói ${id}`, price, Date.now());
}

function insertSoldService(accountId: number, productId: string, price: number) {
  const orderId = randomUUID();
  const now = Date.now();
  db.query(`INSERT INTO orders
    (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk,
     term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, ?, 'hosting', 'game', 'Singapore, SG', '2 vCPU', '4 GB', '40 GB', 1, ?, ?, 'active', ?)`)
    .run(orderId, accountId, productId, `Gói ${productId}`, price, price, now);
  db.query(`INSERT INTO services
    (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk,
     status, created_at, expires_at)
    VALUES (?, ?, ?, ?, 'hosting', 'game', 'Singapore, SG', '2 vCPU', '4 GB', '40 GB', 'active', ?, ?)`)
    .run(randomUUID(), orderId, accountId, `Gói ${productId}`, now, now + 30 * 86_400_000);
}

function insertWaitlist(accountId: number, productId: string) {
  const now = Date.now();
  db.query(`INSERT INTO plan_waitlist
    (id, account_id, product_id, product_name, ram_gb, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, 4, 'waiting', ?, ?)`)
    .run(randomUUID(), accountId, productId, `Gói ${productId}`, now, now);
}

beforeAll(() => {
  accounts.closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'gate2.sqlite');
  db = accounts.database();
  shop.seedCatalog();
  customerId = insertAccount('khach@gate.test');
  customer2Id = insertAccount('khach2@gate.test');
  insertProduct('gate-game-95k', 95_000);
  insertProduct('gate-game-169k', 169_000);
}, 60_000);

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

test('precommit gate: DB trống = 0 cam kết, mốc 60-70% của 2,07tr', () => {
  const gate = pub.precommitGateState();
  expect(gate.nodeMonthlyCostVnd).toBe(2_070_000);
  expect(gate.gateLowVnd).toBe(1_242_000);
  expect(gate.gateHighVnd).toBe(1_449_000);
  expect(gate.committedMonthlyVnd).toBe(0);
  expect(gate.percentOfNodeCost).toBe(0);
  expect(gate.shortfallToGateLowVnd).toBe(1_242_000);
  expect(gate.gateReached).toBe(false);
});

test('precommit gate: cộng service còn hạn + waitlist, không đếm trùng cùng khách/gói', () => {
  insertSoldService(customerId, 'gate-game-95k', 95_000);
  // Cùng khách chờ đúng gói đã mua -> không đếm hai lần.
  insertWaitlist(customerId, 'gate-game-95k');
  // Khách khác chờ gói 169k -> tính nhu cầu.
  insertWaitlist(customer2Id, 'gate-game-169k');
  const gate = pub.precommitGateState();
  expect(gate.soldMonthlyVnd).toBe(95_000);
  expect(gate.soldServiceCount).toBe(1);
  expect(gate.waitlistMonthlyVnd).toBe(169_000);
  expect(gate.waitlistEntryCount).toBe(1);
  expect(gate.waitlistAccountCount).toBe(1);
  expect(gate.committedMonthlyVnd).toBe(264_000);
  expect(gate.percentOfNodeCost).toBeCloseTo(12.75, 1);
  expect(gate.shortfallToGateLowVnd).toBe(1_242_000 - 264_000);
  expect(gate.gateReached).toBe(false);
});
