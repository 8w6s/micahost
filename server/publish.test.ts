import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'micahost-publish-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const pub = await import('./publish');
let db = accounts.database();

let adminId = 0;
let staffNoPermId = 0;
let customerId = 0;
let customer2Id = 0;
const location = shop.listLocations()[0];

function insertAccount(email: string, role: string) {
  return Number(db.query(
    'INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, ?, ?, 0)',
  ).run(email, 'test', role).lastInsertRowid);
}

function insertProduct(id: string, panelType: string, ram: string, price: number | null, enabled = 0) {
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations,
     enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', ?, ?, '2 vCPU', ?, '40 GB NVMe', 'Gói kiểm thử xuất bản', ?, ?, ?, 1, ?, ?)`)
    .run(id, panelType, `Gói ${id}`, ram, price,
      enabled ? JSON.stringify([location]) : '[]', enabled,
      JSON.stringify({ eggId: 'minecraft-paper', codeEggId: 'discord-bot', dockerImage: 'itzg/minecraft-server:latest@sha256:' + 'a'.repeat(64) }),
      Date.now());
}

/** Service tháng game đang chạy (tính RAM đã bán). */
function insertSoldService(accountId: number, productId: string, ram: string, panelType = 'game') {
  const orderId = randomUUID();
  const now = Date.now();
  db.query(`INSERT INTO orders
    (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk,
     term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, ?, 'hosting', ?, ?, '2 vCPU', ?, '40 GB', 1, 149000, 149000, 'active', ?)`)
    .run(orderId, accountId, productId, `Gói ${productId}`, panelType, location, ram, now);
  db.query(`INSERT INTO services
    (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk,
     status, created_at, expires_at)
    VALUES (?, ?, ?, ?, 'hosting', ?, ?, '2 vCPU', ?, '40 GB', 'active', ?, ?)`)
    .run(randomUUID(), orderId, accountId, `Gói ${productId}`, panelType, location, ram,
      now, now + 30 * 86_400_000);
  return orderId;
}

beforeAll(() => {
  // Full-suite: DB singleton có thể còn dữ liệu file test trước — mở DB
  // riêng sạch để quota math xác định (seedCatalog có cờ once nên seed tay).
  accounts.closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'publish.sqlite');
  db = accounts.database();
  shop.seedGameDraftProducts();
  shop.seedCodeCatalogDrafts(db);
  adminId = insertAccount('admin@publish.test', 'admin');
  customerId = insertAccount('khach@publish.test', 'customer');
  customer2Id = insertAccount('khach2@publish.test', 'customer');
  // Staff có role nhưng không có bit 0 (chỉ bit hỗ trợ = 4).
  staffNoPermId = insertAccount('staff@publish.test', 'admin');
  const roleId = randomUUID();
  db.query('INSERT INTO staff_roles (id, name, permissions_mask, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(roleId, 'Hỗ trợ', String(1 << 4), Date.now(), Date.now());
  db.query('UPDATE accounts SET staff_role_id = ? WHERE id = ?').run(roleId, staffNoPermId);
  shop.savePaymentSettings({
    bank_name: 'Example Bank', bank_bin: '', account_number: '12345678',
    account_name: 'Example Account', note: '',
  });
}, 60_000); // seeds full game+code catalogs; slow under CPU load

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

test('quota math: node 32GB, dự phòng 4GB, quota 30% RAM bán được = 8.4GB', () => {
  const state = pub.quotaState();
  expect(state.config.nodeRamGb).toBe(32);
  expect(state.sellableRamGb).toBe(28);
  expect(state.quotaRamGb).toBe(8.4);
  expect(state.soldRamGb).toBe(0);
  expect(state.remainingRamGb).toBe(8.4);
  expect(state.full).toBe(false);
  // Draft game + code đã seed để duyệt hàng loạt.
  const candidates = pub.listPublishCandidates();
  expect(candidates.filter((c) => c.line === 'game').length).toBeGreaterThanOrEqual(50);
  expect(candidates.filter((c) => c.line === 'code').length).toBeGreaterThanOrEqual(30);
  // Preset 32GB bị chặn cứng, kèm cảnh báo node.
  const huge = candidates.filter((c) => (c.ramGb ?? 0) >= 32);
  expect(huge.length).toBeGreaterThan(0);
  for (const c of huge) {
    expect(c.blockReason).toContain('không xuất bản');
    expect(c.suggestedPriceVnd).toBeNull();
  }
});

test('publish authz: khách và staff thiếu bit 0 bị chặn, không audit rác', () => {
  insertProduct('pub-game-4g', 'game', '4 GB', 149_000);
  const auditsBefore = db.query<{ cnt: number }, []>(
    'SELECT COUNT(*) AS cnt FROM admin_audit_logs').get()!.cnt;
  expect(() => pub.bulkPublish(customerId, [{ id: 'pub-game-4g' }],
    { locations: [location], confirm: true })).toThrow(/không có quyền/);
  expect(() => pub.bulkPublish(staffNoPermId, [{ id: 'pub-game-4g' }],
    { locations: [location], confirm: true })).toThrow(/không có quyền/);
  expect(() => pub.bulkUpdatePrices(customerId, [{ id: 'pub-game-4g', priceVnd: 99_000 }]))
    .toThrow(/không có quyền/);
  expect(() => pub.savePublishConfig(staffNoPermId, { quotaPercent: 50 }))
    .toThrow(/không có quyền/);
  const row = db.query<{ enabled: number }, [string]>(
    'SELECT enabled FROM catalog_products WHERE id = ?').get('pub-game-4g');
  expect(row!.enabled).toBe(0);
  expect(db.query<{ cnt: number }, []>(
    'SELECT COUNT(*) AS cnt FROM admin_audit_logs').get()!.cnt).toBe(auditsBefore);
});

test('bulk publish cần xác nhận; sửa giá inline + xuất bản + audit', () => {
  expect(() => pub.bulkPublish(adminId, [{ id: 'pub-game-4g' }],
    { locations: [location], confirm: false })).toThrow(/xác nhận/);
  const result = pub.bulkPublish(adminId, [{ id: 'pub-game-4g', priceVnd: 139_000 }],
    { locations: [location], confirm: true });
  expect(result.published).toEqual(['pub-game-4g']);
  expect(result.overrideUsed).toBe(false);
  const row = db.query<{ enabled: number; is_template: number; monthly_price: number; locations: string }, [string]>(
    'SELECT enabled, is_template, monthly_price, locations FROM catalog_products WHERE id = ?',
  ).get('pub-game-4g');
  expect(row).toMatchObject({ enabled: 1, is_template: 0, monthly_price: 139_000 });
  expect(JSON.parse(row!.locations)).toContain(location);
  const audit = db.query<{ action: string; detail: string }, []>(
    "SELECT action, detail FROM admin_audit_logs WHERE target_id = 'pub-game-4g' ORDER BY id DESC",
  ).get();
  expect(audit!.action).toContain('Xuất bản');
  expect(audit!.detail).toContain('139000');
});

test('bulk atomicity: một gói lỗi (32GB / chưa giá) thì không gói nào đổi', () => {
  insertProduct('pub-game-2g', 'game', '2 GB', 79_000);
  insertProduct('pub-game-32g', 'game', '32 GB', 999_000);
  insertProduct('pub-game-noprice', 'game', '2 GB', null);
  let err: InstanceType<typeof pub.PublishError> | null = null;
  try {
    pub.bulkPublish(adminId,
      [{ id: 'pub-game-2g' }, { id: 'pub-game-32g' }, { id: 'pub-game-noprice' }],
      { locations: [location], confirm: true, overrideReason: 'thử override dài đủ' });
  } catch (e) { err = e as InstanceType<typeof pub.PublishError>; }
  expect(err).not.toBeNull();
  expect(err!.code).toBe('blocked');
  expect(err!.details.join(' ')).toContain('32 GB');
  for (const id of ['pub-game-2g', 'pub-game-32g', 'pub-game-noprice']) {
    const row = db.query<{ enabled: number }, [string]>(
      'SELECT enabled FROM catalog_products WHERE id = ?').get(id);
    expect(row!.enabled).toBe(0);
  }
  // Gỡ hàng loạt cũng atomic khi có id lạ.
  expect(() => pub.bulkUnpublish(adminId, ['pub-game-4g', 'khong-ton-tai'], { confirm: true }))
    .toThrow(/Không tìm thấy/);
  expect(db.query<{ enabled: number }, [string]>(
    'SELECT enabled FROM catalog_products WHERE id = ?').get('pub-game-4g')!.enabled).toBe(1);
});

test('quota guardrail: gói lớn hơn quota còn lại cần override + lý do audit', () => {
  insertProduct('pub-game-16g', 'game', '16 GB', 569_000);
  // 16GB > quota còn lại 8.4GB: chặn khi không có lý do.
  let err: InstanceType<typeof pub.PublishError> | null = null;
  try {
    pub.bulkPublish(adminId, [{ id: 'pub-game-16g' }], { locations: [location], confirm: true });
  } catch (e) { err = e as InstanceType<typeof pub.PublishError>; }
  expect(err!.code).toBe('quota-override-required');
  expect(err!.details.join(' ')).toContain('8,4 GB');
  expect(db.query<{ enabled: number }, [string]>(
    'SELECT enabled FROM catalog_products WHERE id = ?').get('pub-game-16g')!.enabled).toBe(0);
  // Có lý do: xuất bản được, audit ghi OVERRIDE + lý do.
  const result = pub.bulkPublish(adminId, [{ id: 'pub-game-16g' }],
    { locations: [location], confirm: true, overrideReason: 'Khách doanh nghiệp đặt riêng, node 64GB sắp về' });
  expect(result.overrideUsed).toBe(true);
  const audit = db.query<{ detail: string }, []>(
    "SELECT detail FROM admin_audit_logs WHERE target_id = 'pub-game-16g' ORDER BY id DESC").get();
  expect(audit!.detail).toContain('OVERRIDE quota');
  expect(audit!.detail).toContain('node 64GB');
});

test('code filler xuất bản không bị quota tháng chặn', () => {
  insertProduct('pub-code-mini', 'code', '256 MB', 19_000);
  const result = pub.bulkPublish(adminId, [{ id: 'pub-code-mini' }],
    { locations: [location], confirm: true });
  expect(result.published).toEqual(['pub-code-mini']);
});

test('sold RAM + quota đầy: chặn xuất bản thêm và chặn tạo đơn, mở waitlist', async () => {
  // Bán 8GB tháng game (2 service 4GB) -> còn 0.4GB quota.
  insertSoldService(customerId, 'pub-game-4g', '4 GB');
  insertSoldService(customer2Id, 'pub-game-4g', '4 GB');
  // Code đang chạy không tính quota.
  insertSoldService(customerId, 'pub-code-mini', '256 MB', 'code');
  const state = pub.quotaState();
  expect(state.soldRamGb).toBe(8);
  expect(state.codeRamGb).toBe(0.25);
  expect(state.remainingRamGb).toBe(0.4);
  expect(state.usedPercentOfQuota).toBeGreaterThan(95);

  // Xuất bản thêm gói 2GB: vượt quota còn lại -> cần override.
  expect(() => pub.bulkPublish(adminId, [{ id: 'pub-game-2g' }],
    { locations: [location], confirm: true })).toThrow(/override/);

  // Tạo đơn tháng 4GB bị chặn quota (không tạo order/invoice rác).
  const ordersBefore = db.query<{ cnt: number }, []>(
    'SELECT COUNT(*) AS cnt FROM orders').get()!.cnt;
  expect(() => shop.createOrder(customerId, 'pub-game-4g', location, 1))
    .toThrow('monthly quota full');
  expect(db.query<{ cnt: number }, []>('SELECT COUNT(*) AS cnt FROM orders').get()!.cnt)
    .toBe(ordersBefore);

  // Waitlist: vào hàng, idempotent, vị trí đúng.
  const first = pub.joinWaitlist(customerId, 'pub-game-4g');
  expect(first.status).toBe('waiting');
  expect(first.position).toBe(1);
  const again = pub.joinWaitlist(customerId, 'pub-game-4g');
  expect(again.id).toBe(first.id);
  const second = pub.joinWaitlist(customer2Id, 'pub-game-4g');
  expect(second.position).toBe(2);
  expect(pub.listWaitlistQueue().map((e) => e.email))
    .toEqual(['khach@publish.test', 'khach2@publish.test']);
  // Gói chưa xuất bản / còn slot thì không vào waitlist.
  expect(() => pub.joinWaitlist(customerId, 'pub-game-2g')).toThrow(/chưa mở bán/);
});

test('waitlist notify: slot trống báo FIFO, giữ chỗ tính vào quota, đặt được đơn', async () => {
  // Bughunt26: slot claims require a container node (sales open).
  // Scoped to the waitlist tests: the free-tier test below relies on
  // provisioning failing with no node present.
  db.query(`INSERT INTO infra_nodes
    (id, name, driver, endpoint, location, ram_gb, enabled, created_at, updated_at)
    VALUES ('pub-node', 'Publish node', 'mica-agent', 'http://127.0.0.1:9', ?, 32, 1, ?, ?)`)
    .run(location, Date.now(), Date.now());
  // Chưa có slot: notify không báo ai.
  expect(await pub.notifyWaitlistIfSlotFree({ notifier: async () => true })).toEqual([]);
  // Chấm dứt một service 4GB -> trống 4.4GB quota: chỉ người đầu hàng vừa.
  const service = db.query<{ id: string }, []>(
    "SELECT id FROM services WHERE panel_type = 'game' AND status = 'active' LIMIT 1").get()!;
  db.query("UPDATE services SET status = 'terminated' WHERE id = ?").run(service.id);
  const sentTo: string[] = [];
  const notified = await pub.notifyWaitlistIfSlotFree({
    notifier: async (entry) => { sentTo.push(entry.email ?? ''); return true; },
  });
  expect(notified.length).toBe(1);
  expect(sentTo).toEqual(['khach@publish.test']);
  expect(notified[0].status).toBe('notified');
  expect(notified[0].notify_channel).toBe('email');
  expect(notified[0].hold_until!).toBeGreaterThan(Date.now());
  // Phần giữ chỗ 4GB tính vào quota: người thứ hai chưa được báo, khách lạ
  // cũng không chen được slot đã giữ.
  const state = pub.quotaState();
  expect(state.reservedRamGb).toBe(4);
  expect(state.remainingRamGb).toBe(0.4);
  expect(() => shop.createOrder(customer2Id, 'pub-game-4g', location, 1))
    .toThrow('monthly quota full');
  // Người được báo đặt đơn thành công (trừ phần giữ của chính mình).
  // M5: entry chỉ fulfilled khi THANH TOÁN, đơn chưa trả vẫn giữ chỗ.
  const order = shop.createOrder(customerId, 'pub-game-4g', location, 1);
  expect(order.created).toBe(true);
  expect(pub.myWaitlist(customerId).length).toBe(1);
  db.query('UPDATE accounts SET balance = 1000000 WHERE id = ?').run(customerId);
  const paid = shop.payInvoiceWithBalance(order.invoiceId, customerId);
  expect(paid.quotaBlocked).toBe(false);
  // Ổn định trạng thái service cho các assert quota phía sau (provision
  // bất đồng bộ trong test không có node thật).
  db.query("UPDATE services SET status = 'active' WHERE id = ?").run(paid.serviceId!);
  expect(pub.myWaitlist(customerId)).toEqual([]);
  const entry = db.query<{ status: string }, [string]>(
    'SELECT status FROM plan_waitlist WHERE id = ?').get(notified[0].id);
  expect(entry!.status).toBe('fulfilled');
  const audit = db.query<{ detail: string }, []>(
    "SELECT detail FROM admin_audit_logs WHERE action = 'Báo slot waitlist' ORDER BY id DESC").get();
  expect(audit!.detail).toContain('khach@publish.test');
});

test('waitlist hold hết hạn thì expire và báo người kế tiếp; rời hàng được', async () => {
  // Sold hiện 8GB (đơn trên đã trả). Chấm dứt một service -> còn 4GB,
  // quota trống 4.4GB cho người thứ hai đang waiting 4GB.
  const active = db.query<{ id: string }, []>(
    "SELECT id FROM services WHERE panel_type = 'game' AND status = 'active' ORDER BY created_at LIMIT 1").get()!;
  db.query("UPDATE services SET status = 'terminated' WHERE id = ?").run(active.id);
  const notified = await pub.notifyWaitlistIfSlotFree({ notifier: async () => false });
  expect(notified.length).toBe(1);
  expect(notified[0].email).toBe('khach2@publish.test');
  expect(notified[0].notify_channel).toBe('mock'); // notifier fail -> mock ghi nhận
  // Qua hạn giữ slot: entry expire, không còn giữ RAM.
  const future = Date.now() + 49 * 3_600_000;
  await pub.notifyWaitlistIfSlotFree({ now: future, notifier: async () => true });
  const entry = db.query<{ status: string }, [string]>(
    'SELECT status FROM plan_waitlist WHERE id = ?').get(notified[0].id);
  expect(entry!.status).toBe('expired');
  expect(pub.quotaState(future).reservedRamGb).toBe(0);
  db.query("DELETE FROM infra_nodes WHERE id = 'pub-node'").run();
  // Rời hàng: vào lại (quota vẫn đầy vì service đơn mới chưa thanh toán
  // không tính... sold còn 4GB nên còn slot -> join bị từ chối đúng thiết kế).
  expect(() => pub.joinWaitlist(customer2Id, 'pub-game-4g')).toThrow(/còn slot/);
  expect(pub.leaveWaitlist(customer2Id, 'pub-game-4g')).toBe(false);
});

test('cấu hình quota: nâng node/quota đổi quota RAM + audit; config sai bị chặn', () => {
  expect(() => pub.savePublishConfig(adminId, { nodeRamGb: 16, hostReserveRamGb: 16 }))
    .toThrow(/dự phòng/);
  const cfg = pub.savePublishConfig(adminId, { nodeRamGb: 64, quotaPercent: 30 });
  expect(cfg.nodeRamGb).toBe(64);
  const state = pub.quotaState();
  expect(state.sellableRamGb).toBe(60);
  expect(state.quotaRamGb).toBe(18);
  const audit = db.query<{ action: string; detail: string }, []>(
    "SELECT action, detail FROM admin_audit_logs WHERE target_type = 'quota' ORDER BY id DESC").get();
  expect(audit!.detail).toContain('32→64GB');
  // Trả về mặc định cho các test sau (nếu có).
  pub.savePublishConfig(adminId, { nodeRamGb: 32, hostReserveRamGb: 4, quotaPercent: 30 });
});

test('gỡ xuất bản hàng loạt + audit; service đã bán giữ nguyên', () => {
  const result = pub.bulkUnpublish(adminId, ['pub-game-16g', 'pub-code-mini'], { confirm: true });
  expect(result.unpublished.sort()).toEqual(['pub-code-mini', 'pub-game-16g']);
  const audit = db.query<{ detail: string }, []>(
    "SELECT detail FROM admin_audit_logs WHERE action = 'Gỡ xuất bản hàng loạt' ORDER BY id DESC").get();
  expect(audit!.detail).toContain('pub-game-16g');
  expect(pub.quotaState().soldRamGb).toBe(4);
});

test('pin gate: bulkPublish chặn image trôi, candidate hiện trạng thái pin', () => {
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations,
     enabled, is_template, provision_config, updated_at)
    VALUES ('pub-pin-floating', 'hosting', 'game', 'Gói pin trôi', '1 vCPU', '1 GB',
      '10 GB NVMe', 'Pin gate test', 49000, '[]', 0, 1, ?, ?)`)
    .run(JSON.stringify({ eggId: 'terraria', dockerImage: 'ghcr.io/parkervcp/yolks:debian' }), Date.now());
  let gateError: { details?: string[] } | null = null;
  try {
    pub.bulkPublish(adminId, [{ id: 'pub-pin-floating' }],
      { locations: [location], confirm: true });
  } catch (error) { gateError = error as { details?: string[] }; }
  expect(gateError?.details?.join(' ')).toContain('chưa pin');
  const row = db.query<{ enabled: number }, []>(
    "SELECT enabled FROM catalog_products WHERE id = 'pub-pin-floating'").get()!;
  expect(row.enabled).toBe(0);
  const candidates = pub.listPublishCandidates();
  expect(candidates.find((c) => c.id === 'pub-pin-floating')?.imagePin?.kind).toBe('floating');
  expect(candidates.find((c) => c.id === 'pub-game-4g')?.imagePin?.kind).toBe('digest');
  // Nháp seed từ egg đã pin digest (code) hiện kind digest + ngày resolve.
  const codeDraft = candidates.find((c) => c.line === 'code' && c.imagePin?.kind === 'digest');
  expect(codeDraft).toBeDefined();
  expect(codeDraft!.imagePin!.resolvedAt).toBeTruthy();
});

test('free tier: pool 5% node, một gói/tài khoản, đơn 0đ qua createOrder', () => {
  const state = pub.quotaState();
  expect(state.freePoolRamGb).toBe(1.6); // 5% của node 32GB
  expect(pub.freePoolState().slotsLeft).toBe(6); // 6 × 256MB
  // Free không ăn quota tháng game.
  expect(state.usedRamGb).toBeLessThanOrEqual(state.quotaRamGb);

  db.query(`UPDATE catalog_products SET enabled = 1, is_template = 0, locations = ?
    WHERE id = 'code-discord-bot-node-free'`).run(JSON.stringify([location]));
  const order = shop.createOrder(customerId, 'code-discord-bot-node-free', location, 1);
  expect(order.amount).toBe(0);
  // Môi trường test không có node nên cấp phát fail và service không giữ
  // pool; mô phỏng service free đang chạy để kiểm guard một-gói/tài khoản.
  insertSoldService(customerId, 'code-discord-bot-node-free', '256 MB', 'code');
  expect(pub.freePoolState().serviceCount).toBe(1);
  // Một gói free còn hạn mỗi tài khoản.
  expect(() => shop.createOrder(customerId, 'code-discord-bot-node-free', location, 1))
    .toThrow('free tier already active');
  // Kỳ hạn dài / coupon không áp cho free.
  expect(() => shop.createOrder(customer2Id, 'code-discord-bot-node-free', location, 3))
    .toThrow('free tier is one month');

  // Lấp đầy pool bằng service free của tài khoản khác -> hết slot.
  for (let i = 0; i < 5; i++) {
    const other = insertAccount(`free${i}@publish.test`, 'customer');
    insertSoldService(other, 'code-discord-bot-node-free', '256 MB', 'code');
  }
  expect(pub.freePoolState().slotsLeft).toBe(0);
  expect(() => shop.createOrder(customer2Id, 'code-discord-bot-node-free', location, 1))
    .toThrow('free pool full');
});

test('waitlist cùng mili-giây: vị trí FIFO vẫn phân biệt (CI 52284188063)', () => {
  // Hai lượt vào hàng trong cùng 1ms từng cùng nhận position 1 vì
  // waitlistPosition chỉ đếm created_at nhỏ hơn hẳn. Ép cùng created_at
  // để tái hiện xác định, không phụ thuộc tốc độ máy.
  const a = insertAccount('same-ms-a@publish.test', 'customer');
  const b = insertAccount('same-ms-b@publish.test', 'customer');
  const sameMs = Date.now();
  for (const accountId of [a, b]) {
    db.query(`INSERT INTO plan_waitlist
      (id, account_id, product_id, product_name, ram_gb, status, created_at, updated_at)
      VALUES (?, ?, 'pub-game-4g', 'Gói pub-game-4g', 4, 'waiting', ?, ?)`)
      .run(randomUUID(), accountId, sameMs, sameMs);
  }
  expect(pub.myWaitlist(a)[0].position).toBe(1);
  expect(pub.myWaitlist(b)[0].position).toBe(2);
  const queue = pub.listWaitlistQueue()
    .filter((e) => e.email?.startsWith('same-ms-'));
  expect(queue.map((e) => e.email))
    .toEqual(['same-ms-a@publish.test', 'same-ms-b@publish.test']);
  expect(queue.map((e) => e.position)).toEqual([1, 2]);
  db.query("DELETE FROM plan_waitlist WHERE account_id IN (?, ?)").run(a, b);
});
