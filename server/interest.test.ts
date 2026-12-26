import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'micahost-interest-'));
process.env.MICAHOST_DB = join(dir, 'interest.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const pub = await import('./publish');
let db = accounts.database();

let alice = 0;
let bob = 0;
let carol = 0;

function insertAccount(email: string) {
  return Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, 'test', 'customer', 0)",
  ).run(email).lastInsertRowid);
}

function insertProduct(id: string, opts: {
  panelType?: 'game' | 'code'; price?: number | null; ram?: string;
  enabled?: number; provision?: string;
} = {}) {
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations,
     enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', ?, ?, '2 vCPU', ?, '40 GB NVMe', 'Interest test', ?, ?, ?, ?, ?, ?)`)
    .run(id, opts.panelType ?? 'game', `Gói ${id}`, opts.ram ?? '4 GB',
      opts.price === undefined ? 95_000 : opts.price,
      // Bughunt26: sales-open means orderable (location + image).
      JSON.stringify(['Singapore, SG']),
      opts.enabled ?? 0, opts.enabled ? 0 : 1,
      opts.provision ?? JSON.stringify({
        eggId: 'factorio', codeEggId: 'node', dockerImage: 'example/factorio:2.0.0',
      }), Date.now());
}

beforeAll(() => {
  accounts.closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'interest2.sqlite');
  db = accounts.database();
  shop.seedCatalog();
  alice = insertAccount('alice@interest.test');
  bob = insertAccount('bob@interest.test');
  carol = insertAccount('carol@interest.test');
  insertProduct('int-game-4gb'); // draft, 95k
  insertProduct('int-game-8gb', { price: 169_000, ram: '8 GB' });
  insertProduct('int-game-32gb', { price: null, ram: '32 GB' });
  insertProduct('int-code-mini', { panelType: 'code', price: 9_000, ram: '512 MB' });
  insertProduct('int-code-free', {
    panelType: 'code', price: 0, ram: '256 MB',
    provision: JSON.stringify({ codeTier: 'free' }),
  });
}, 60_000);

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

test('interest: đăng ký gói nháp game/code, dedupe một lượt/tài khoản+gói, đổi cách trả', () => {
  const entry = pub.registerInterest(alice, 'int-game-4gb', 'monthly');
  expect(entry.status).toBe('active');
  expect(entry.monthlyEquivVnd).toBe(95_000);
  expect(entry.productEnabled).toBe(false);
  // Dedupe: bấm lại không tạo lượt thứ hai.
  const again = pub.registerInterest(alice, 'int-game-4gb', 'monthly');
  expect(again.id).toBe(entry.id);
  expect(pub.myInterests(alice)).toHaveLength(1);
  // Đổi cách trả cập nhật cùng lượt: buổi = 4 × 8k, giờ = 30 × 360.
  const session = pub.registerInterest(alice, 'int-game-4gb', 'session');
  expect(session.id).toBe(entry.id);
  expect(session.billing_type).toBe('session');
  expect(session.monthlyEquivVnd).toBe(32_000);
  const hourly = pub.registerInterest(alice, 'int-game-4gb', 'hourly');
  expect(hourly.monthlyEquivVnd).toBe(10_800);
  pub.registerInterest(alice, 'int-game-4gb', 'monthly');
  const code = pub.registerInterest(alice, 'int-code-mini', 'monthly');
  expect(code.monthlyEquivVnd).toBe(9_000);
});

test('interest: authz + validate — chưa đăng nhập, gói không tồn tại, code theo buổi, tháng 32GB', () => {
  expect(() => pub.registerInterest(999_999, 'int-game-4gb')).toThrow();
  expect(() => pub.registerInterest(bob, 'khong-co-goi-nay')).toThrow();
  expect(() => pub.registerInterest(bob, 'int-code-mini', 'session')).toThrow();
  expect(() => pub.registerInterest(bob, 'int-game-32gb', 'monthly')).toThrow();
  // 32GB vẫn quan tâm theo buổi được.
  const big = pub.registerInterest(bob, 'int-game-32gb', 'session');
  expect(big.monthlyEquivVnd).toBeGreaterThan(0);
  expect(pub.withdrawInterest(bob, 'int-game-32gb')).toBe(true);
});

test('interest: cap 3 gói/tài khoản, rút rồi đăng ký lại được', () => {
  pub.registerInterest(carol, 'int-game-4gb', 'monthly');
  pub.registerInterest(carol, 'int-game-8gb', 'monthly');
  pub.registerInterest(carol, 'int-code-mini', 'monthly');
  expect(() => pub.registerInterest(carol, 'int-code-free', 'monthly')).toThrow(/tối đa 3/);
  expect(pub.withdrawInterest(carol, 'int-code-mini')).toBe(true);
  const free = pub.registerInterest(carol, 'int-code-free', 'monthly');
  expect(free.monthlyEquivVnd).toBe(0);
  // Rút lượt của người khác không có tác dụng.
  expect(pub.withdrawInterest(bob, 'int-game-4gb')).toBe(false);
  expect(pub.myInterests(carol)).toHaveLength(3);
});

test('gate: interest tách riêng khỏi committed, hai con số %, không đếm trùng waitlist/service', () => {
  // Hiện có: alice 95k monthly + 9k code; carol 95k + 169k + free 0.
  let gate = pub.precommitGateState();
  expect(gate.committedMonthlyVnd).toBe(0);
  expect(gate.percentOfNodeCost).toBe(0);
  expect(gate.interestMonthlyVnd).toBe(95_000 + 9_000 + 95_000 + 169_000);
  expect(gate.interestEntryCount).toBe(5);
  expect(gate.interestAccountCount).toBe(2);
  expect(gate.committedPlusInterestMonthlyVnd).toBe(gate.interestMonthlyVnd);
  expect(gate.percentWithInterestOfNodeCost).toBeCloseTo((368_000 / 2_070_000) * 100, 1);
  expect(gate.shortfallWithInterestToGateLowVnd).toBe(1_242_000 - 368_000);
  expect(gate.interestByPlan[0]).toMatchObject({
    productId: 'int-game-4gb', billingType: 'monthly', count: 2, monthlyVnd: 190_000,
  });
  const game4 = gate.interestByPlan.find((p) => p.productId === 'int-game-4gb');
  expect(game4).toMatchObject({ count: 2, monthlyVnd: 190_000 });

  // Alice vào waitlist cùng gói 4GB (đã xuất bản + quota đầy giả lập bằng
  // insert trực tiếp): interest của alice cho gói đó không đếm trùng nữa.
  const now = Date.now();
  db.query(`INSERT INTO plan_waitlist
    (id, account_id, product_id, product_name, ram_gb, status, created_at, updated_at)
    VALUES (?, ?, 'int-game-4gb', 'Gói int-game-4gb', 4, 'waiting', ?, ?)`)
    .run(randomUUID(), alice, now, now);
  gate = pub.precommitGateState();
  expect(gate.waitlistMonthlyVnd).toBe(95_000);
  expect(gate.committedMonthlyVnd).toBe(95_000);
  expect(gate.interestMonthlyVnd).toBe(368_000 - 95_000);
  expect(gate.committedPlusInterestMonthlyVnd).toBe(368_000);
});

test('notify: chưa có node bật thì không báo; node bật + gói xuất bản thì báo một lần, idempotent', async () => {
  const sent: string[] = [];
  const notifier = async (entry: { id: string }) => { sent.push(entry.id); return true; };
  // Chưa node, gói còn nháp: không báo.
  expect(await pub.notifyInterestIfSalesOpen({ notifier })).toHaveLength(0);
  // Xuất bản gói 4GB nhưng chưa có node: vẫn không báo (chưa mở bán thật),
  // và vẫn đăng ký quan tâm gói đã xuất bản được.
  db.query("UPDATE catalog_products SET enabled = 1, is_template = 0 WHERE id = 'int-game-4gb'").run();
  expect(await pub.notifyInterestIfSalesOpen({ notifier })).toHaveLength(0);
  const bobEntry = pub.registerInterest(bob, 'int-game-4gb', 'session');
  expect(bobEntry.productEnabled).toBe(true);

  // Bật node: báo alice/carol/bob cho gói 4GB, gói nháp khác chưa báo.
  const now = Date.now();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, enabled, created_at, updated_at)
    VALUES ('int-node-1', 'Node test', 'mica-agent', 'http://127.0.0.1:9', 1, ?, ?)`)
    .run(now, now);
  const notified = await pub.notifyInterestIfSalesOpen({ notifier });
  expect(notified).toHaveLength(3);
  expect(notified.every((e) => e.product_id === 'int-game-4gb' && e.notify_channel === 'email')).toBe(true);
  expect(sent).toHaveLength(3);
  // Chạy lại: không báo trùng.
  expect(await pub.notifyInterestIfSalesOpen({ notifier })).toHaveLength(0);
  expect(sent).toHaveLength(3);
  // Đã mở bán thật: không nhận interest mới cho gói đó nữa.
  const dave = insertAccount('dave@interest.test');
  expect(() => pub.registerInterest(dave, 'int-game-4gb', 'monthly')).toThrow(/đã mở bán/);
  // Gói nháp khác vẫn đăng ký được khi đã có node.
  expect(pub.registerInterest(dave, 'int-game-8gb', 'hourly').monthlyEquivVnd).toBe(20_400);
  // Interest đã báo vẫn hiện trong tài khoản (in-app) kèm trạng thái.
  const mine = pub.myInterests(alice).find((e) => e.product_id === 'int-game-4gb');
  expect(mine?.status).toBe('notified');
  expect(mine?.productEnabled).toBe(true);
});

test('interest list admin: có email + quy đổi, chỉ lượt active/notified', () => {
  const queue = pub.listInterestQueue();
  expect(queue.length).toBeGreaterThan(0);
  expect(queue.every((e) => e.email?.includes('@interest.test'))).toBe(true);
  expect(queue.every((e) => e.status === 'active' || e.status === 'notified')).toBe(true);
  // Carol rút gói 8GB thì biến mất khỏi danh sách.
  pub.withdrawInterest(carol, 'int-game-8gb');
  expect(pub.listInterestQueue().some(
    (e) => e.account_id === carol && e.product_id === 'int-game-8gb')).toBe(false);
});
