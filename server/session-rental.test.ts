import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-session-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let rental: typeof import('./session-rental');
let hostId: number;
let friendId: number;
let friend2Id: number;
let outsiderId: number;

const PRODUCT_ID = 'session-test-game';

function setBalance(accountId: number, balance: number) {
  database().query('UPDATE accounts SET balance = ? WHERE id = ?').run(balance, accountId);
}
function balanceOf(accountId: number): number {
  return database().query<{ balance: number }, [number]>(
    'SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?',
  ).get(accountId)?.balance ?? 0;
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  rental = await import('./session-rental');
  const db = database();
  const insert = db.query(
    "INSERT INTO accounts (email, password_hash, role, full_name) VALUES (?, 'test', 'customer', ?)",
  );
  hostId = Number(insert.run('host@example.test', 'Chủ Buổi').lastInsertRowid);
  friendId = Number(insert.run('friend@example.test', 'Bạn Một').lastInsertRowid);
  friend2Id = Number(insert.run('friend2@example.test', 'Bạn Hai').lastInsertRowid);
  outsiderId = Number(insert.run('outsider@example.test', 'Người Ngoài').lastInsertRowid);
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', 'game', 'Minecraft Nhóm', '2 vCPU', '4 GB', '20 GB', 'Chơi nhóm', 240000, '["Singapore"]', 1, 0,
     '{"eggId":"minecraft-paper","dockerImage":"itzg/minecraft-server:2026.1.0"}', 0)`)
    .run(PRODUCT_ID);
  db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES
    ('bank_name', 'Test Bank', 0), ('bank_bin', '970422', 0),
    ('account_number', '1234567890', 0), ('account_name', 'Test Account', 0)`).run();
  rental.setSessionProvisionForTests(async () => ({ triggered: false, status: 'pending' }));
});

beforeEach(() => {
  // M9 active-session cap: don't let earlier tests' sessions accumulate.
  try {
    database().query("UPDATE rental_sessions SET status = 'ended', ends_at = ? WHERE status = 'active'")
      .run(Date.now() - 3_600_000);
  } catch { /* tables not created yet */ }
});

afterAll(() => {
  rental.setSessionProvisionForTests(null);
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('session price by RAM tiers: 3h floor 8k, 5h = 1.5x, extend per-hour', () => {
  expect(rental.sessionPriceVnd('4 GB', 3)).toBe(8_000); // sàn tier ≤4GB
  expect(rental.sessionPriceVnd('2 GB', 3)).toBe(8_000);
  expect(rental.sessionPriceVnd('6 GB', 3)).toBe(14_000);
  expect(rental.sessionPriceVnd('8 GB', 3)).toBe(14_000);
  expect(rental.sessionPriceVnd('12 GB', 3)).toBe(20_000);
  expect(rental.sessionPriceVnd('16 GB', 3)).toBe(26_000);
  expect(rental.sessionPriceVnd('4 GB', 5)).toBe(12_000); // 5h = 1,5×
  expect(rental.sessionPriceVnd('8 GB', 5)).toBe(21_000);
  expect(rental.sessionPriceVnd('12 GB', 5)).toBe(30_000);
  expect(rental.sessionPriceVnd('16 GB', 5)).toBe(39_000);
  // Override admin theo sản phẩm thắng mặc định.
  expect(rental.sessionPriceVnd('4 GB', 3, 15_000)).toBe(15_000);
  // Gia hạn +1h theo RAM, KHÔNG chạm sàn buổi 8.000.
  expect(rental.sessionExtendVnd('4 GB', 1)).toBe(2_000);
  expect(rental.sessionExtendVnd('8 GB', 2)).toBe(7_000);
  expect(rental.sessionExtendVnd('12 GB', 1)).toBe(5_000);
  expect(rental.sessionExtendVnd('16 GB', 1)).toBe(6_500);
  expect(() => rental.sessionPriceVnd('4 GB', 0)).toThrow();
  expect(() => rental.sessionPriceVnd('4 GB', 13)).toThrow();
  expect(() => rental.sessionPriceVnd('không rõ', 3)).toThrow();
});

test('split math: friends pay floor share, host absorbs rounding remainder', () => {
  expect(rental.splitShares(10_000, 3)).toEqual({ friendShare: 3_333, hostShare: 3_334 });
  expect(rental.splitShares(9_000, 3)).toEqual({ friendShare: 3_000, hostShare: 3_000 });
  expect(rental.splitShares(5_000, 1)).toEqual({ friendShare: 5_000, hostShare: 5_000 });
  for (const [total, count] of [[7_777, 4], [3_000, 10], [123_456, 7]] as const) {
    const { friendShare, hostShare } = rental.splitShares(total, count);
    expect(hostShare + friendShare * (count - 1)).toBe(total);
    expect(hostShare).toBeGreaterThanOrEqual(friendShare);
  }
  expect(() => rental.splitShares(10_000, 0)).toThrow();
  expect(() => rental.splitShares(10_000, 11)).toThrow();
});

test('create + join + wallet pay activates session with a real pending service', () => {
  setBalance(hostId, 50_000);
  setBalance(friendId, 50_000);
  setBalance(friend2Id, 50_000);
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 3,
    title: 'Tối nay leo rank',
  });
  expect(session.total_amount).toBe(12_000); // buổi 5h gói 4GB = 1,5× sàn 8.000
  expect(session.status).toBe('collecting');
  expect(session.invite_code).toHaveLength(8);

  const preview = rental.getInvitePreview(session.invite_code.toLowerCase(), friendId);
  expect(preview?.friend_share).toBe(4_000);
  expect(preview?.member_count).toBe(1);

  rental.joinRentalSession(session.invite_code, friendId);
  rental.joinRentalSession(session.invite_code, friend2Id);
  // Join lại không nhân đôi member; buổi đầy thì người thứ 4 bị chặn.
  rental.joinRentalSession(session.invite_code, friendId);
  expect(() => rental.joinRentalSession(session.invite_code, outsiderId)).toThrow('session full');

  rental.payShareWithWallet(session.id, friendId);
  rental.payShareWithWallet(session.id, friend2Id);
  let view = rental.getRentalSessionView(session.id, hostId)!;
  expect(view.session.status).toBe('collecting');
  expect(view.paid_total).toBe(8_000);
  expect(view.remaining_amount).toBe(4_000);

  const outcome = rental.payShareWithWallet(session.id, hostId);
  expect(outcome.activatedServiceId).toBeTruthy();
  view = rental.getRentalSessionView(session.id, hostId)!;
  expect(view.session.status).toBe('active');
  expect(view.session.service_id).toBe(outcome.activatedServiceId);
  expect(view.session.ends_at! - view.session.starts_at!).toBe(5 * 3_600_000);
  // Chưa có node/cấu hình cấp phát -> service pending, không lỗi.
  expect(view.service_status).toBe('pending');
  expect(balanceOf(hostId)).toBe(50_000 - 4_000);
  expect(balanceOf(friendId)).toBe(50_000 - 4_000);

  // Trả lại không trừ tiền lần hai (idempotent kể cả khi buổi đang chạy).
  expect(rental.payShareWithWallet(session.id, friendId).alreadyPaid).toBe(true);
  expect(balanceOf(friendId)).toBe(50_000 - 4_000);

  // Ledger ghi đủ 3 khoản payment.
  const ledger = database().query<{ n: number }, [string]>(
    "SELECT COUNT(*) AS n FROM wallet_transactions WHERE reference_type = 'rental_session' AND reference_id = ? AND type = 'payment'",
  ).get(session.id)?.n;
  expect(ledger).toBe(3);
});

test('authorization: outsider cannot view, pay, cancel or extend', () => {
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 3, splitCount: 2,
  });
  expect(rental.getRentalSessionView(session.id, outsiderId)).toBeNull();
  expect(() => rental.payShareWithWallet(session.id, outsiderId)).toThrow('session not found');
  expect(() => rental.cancelRentalSession(session.id, outsiderId)).toThrow('session not found');
  rental.joinRentalSession(session.invite_code, friendId);
  // Member thường không huỷ/gia hạn/trả nốt được.
  expect(() => rental.cancelRentalSession(session.id, friendId)).toThrow('host only');
  expect(() => rental.coverRemainingWithWallet(session.id, friendId)).toThrow('host only');
  expect(() => rental.extendRentalSession(session.id, friendId, 1)).toThrow('host only');
  expect(() => rental.leaveRentalSession(session.id, friendId, rental.getRentalSessionView(session.id, hostId)!.members[0].id)).toThrow();
  rental.cancelRentalSession(session.id, hostId);
});

test('VietQR share: exact-amount topup invoice, sync debits wallet once paid', () => {
  setBalance(friendId, 0);
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 4,
  });
  rental.joinRentalSession(session.invite_code, friendId);
  const qr = rental.createShareQrInvoice(session.id, friendId);
  // QR nạp tối thiểu 10.000 ₫ dù phần chia chỉ 3.000 ₫; dư ở lại ví.
  expect(qr.amount).toBe(10_000);
  expect(qr.shareAmount).toBe(3_000);
  // Tạo lại dùng lại hoá đơn cũ, không sinh hoá đơn trùng.
  expect(rental.createShareQrInvoice(session.id, friendId).invoiceId).toBe(qr.invoiceId);
  const invoice = database().query<{ invoice_type: string; status: string }, [string]>(
    'SELECT invoice_type, status FROM invoices WHERE id = ?',
  ).get(qr.invoiceId);
  expect(invoice).toEqual({ invoice_type: 'topup', status: 'unpaid' });

  // Mô phỏng SePay xác nhận: hoá đơn paid + ví được cộng (applyInvoicePaidTransition).
  const db = database();
  db.query("UPDATE invoices SET status = 'paid', paid_at = ? WHERE id = ?").run(Date.now(), qr.invoiceId);
  db.query('UPDATE accounts SET balance = COALESCE(balance, 0) + ? WHERE id = ?').run(qr.amount, friendId);

  expect(rental.syncSessionSharePayments(session.id)).toBe(1);
  expect(balanceOf(friendId)).toBe(7_000);
  const view = rental.getRentalSessionView(session.id, friendId)!;
  expect(view.my_member?.status).toBe('paid');
  // Sync lại không trừ lần hai.
  expect(rental.syncSessionSharePayments(session.id)).toBe(0);
  expect(balanceOf(friendId)).toBe(7_000);
  rental.cancelRentalSession(session.id, hostId);
  // Huỷ buổi hoàn phần đã trả về ví bạn (7.000 dư nạp + 3.000 hoàn).
  expect(balanceOf(friendId)).toBe(10_000);
});

test('cancel refunds paid members to wallet and closes the session', () => {
  setBalance(hostId, 20_000);
  setBalance(friendId, 20_000);
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 2,
  });
  rental.joinRentalSession(session.invite_code, friendId);
  rental.payShareWithWallet(session.id, friendId);
  expect(balanceOf(friendId)).toBe(14_000); // phần chia 6.000 (buổi 5h 12.000/2)
  rental.cancelRentalSession(session.id, hostId);
  expect(balanceOf(friendId)).toBe(20_000);
  const view = rental.getRentalSessionView(session.id, hostId)!;
  expect(view.session.status).toBe('cancelled');
  expect(view.members.find((m) => m.account_id === friendId)?.status).toBe('refunded');
  expect(() => rental.joinRentalSession(session.invite_code, friend2Id)).toThrow('session not collecting');
});

test('collect deadline expiry refunds paid shares; late QR money stays in wallet', () => {
  setBalance(friendId, 20_000);
  const past = Date.now() - rental.SESSION_COLLECT_WINDOW_MS - 1000;
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 2, now: past,
  });
  // Tham gia/trả trước hạn chót (dùng now giả lập trong cửa sổ gom tiền).
  rental.joinRentalSession(session.invite_code, friendId, past + 1000);
  rental.payShareWithWallet(session.id, friendId, past + 2000);
  expect(balanceOf(friendId)).toBe(14_000);
  const swept = rental.sweepRentalSessions(Date.now());
  expect(swept.expired).toBeGreaterThanOrEqual(1);
  expect(balanceOf(friendId)).toBe(20_000);
  expect(rental.getRentalSessionView(session.id, hostId)?.session.status).toBe('expired');
  // Sweep lại idempotent, không hoàn hai lần.
  rental.sweepRentalSessions(Date.now());
  expect(balanceOf(friendId)).toBe(20_000);
});

test('host covers remaining when friends are short, session activates', () => {
  setBalance(hostId, 50_000);
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 4,
  });
  const outcome = rental.coverRemainingWithWallet(session.id, hostId);
  expect(outcome.covered).toBe(12_000);
  expect(outcome.activatedServiceId).toBeTruthy();
  expect(balanceOf(hostId)).toBe(38_000);
  expect(rental.getRentalSessionView(session.id, hostId)?.session.status).toBe('active');
});

test('extend active session charges host wallet and pushes service expiry; end suspends service', () => {
  setBalance(hostId, 100_000);
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 3, splitCount: 1,
  });
  rental.payShareWithWallet(session.id, hostId);
  // Simulate provisioning having succeeded at activation (H6 clock start).
  database().query('UPDATE rental_sessions SET provisioned_at = starts_at WHERE id = ?').run(session.id);
  let view = rental.getRentalSessionView(session.id, hostId)!;
  expect(view.session.status).toBe('active');
  const endsBefore = view.session.ends_at!;
  const extended = rental.extendRentalSession(session.id, hostId, 2);
  expect(extended.price).toBe(4_000); // gia hạn 2h × 2.000 (4GB), không chạm sàn buổi
  expect(extended.endsAt).toBe(endsBefore + 2 * 3_600_000);
  const service = database().query<{ expires_at: number; status: string }, [string]>(
    'SELECT expires_at, status FROM services WHERE id = ?',
  ).get(view.session.service_id!);
  expect(service?.expires_at).toBe(extended.endsAt);

  const swept = rental.sweepRentalSessions(extended.endsAt + 1000);
  expect(swept.ended).toBeGreaterThanOrEqual(1);
  view = rental.getRentalSessionView(session.id, hostId)!;
  expect(view.session.status).toBe('ended');
  expect(view.service_status).toBe('suspended');
  // Round 2: gia hạn trong 24h sau khi hết buổi đánh thức lại buổi + service.
  const woke = rental.extendRentalSession(session.id, hostId, 1, extended.endsAt + 2000);
  expect(woke.woke).toBe(true);
  view = rental.getRentalSessionView(session.id, hostId)!;
  expect(view.session.status).toBe('active');
  expect(view.service_status).toBe('active');
});

test('insufficient wallet balance rejects payment without side effects', () => {
  setBalance(friendId, 100);
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 2,
  });
  rental.joinRentalSession(session.invite_code, friendId);
  expect(() => rental.payShareWithWallet(session.id, friendId)).toThrow('insufficient balance');
  expect(balanceOf(friendId)).toBe(100);
  expect(rental.getRentalSessionView(session.id, friendId)?.my_member?.status).toBe('unpaid');
  rental.cancelRentalSession(session.id, hostId);
});

test('unpaid member can leave and rejoin; paid member cannot leave', () => {
  setBalance(friendId, 20_000);
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 3,
  });
  rental.joinRentalSession(session.invite_code, friendId);
  rental.leaveRentalSession(session.id, friendId);
  expect(rental.getRentalSessionView(session.id, friendId)).toBeNull();
  rental.joinRentalSession(session.invite_code, friendId);
  rental.payShareWithWallet(session.id, friendId);
  expect(() => rental.leaveRentalSession(session.id, friendId)).toThrow('paid member cannot leave');
  rental.cancelRentalSession(session.id, hostId);
  expect(balanceOf(friendId)).toBe(20_000);
});

test('create validation: unavailable product, bad duration/split, collecting cap', () => {
  expect(() => rental.createRentalSession({
    hostAccountId: hostId, productId: 'khong-ton-tai', durationHours: 3, splitCount: 2,
  })).toThrow('product unavailable');
  expect(() => rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 99, splitCount: 2,
  })).toThrow();
  expect(() => rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 3, splitCount: 0,
  })).toThrow();
  const created: string[] = [];
  for (let i = 0; i < rental.SESSION_MAX_COLLECTING_PER_HOST; i += 1) {
    created.push(rental.createRentalSession({
      hostAccountId: outsiderId, productId: PRODUCT_ID, durationHours: 3, splitCount: 2,
    }).id);
  }
  expect(() => rental.createRentalSession({
    hostAccountId: outsiderId, productId: PRODUCT_ID, durationHours: 3, splitCount: 2,
  })).toThrow('too many collecting sessions');
  for (const id of created) rental.cancelRentalSession(id, outsiderId);
});

test('host paying starts the session immediately; friend shares add time', () => {
  setBalance(hostId, 20_000);
  setBalance(friendId, 20_000);
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 2,
  });
  rental.joinRentalSession(session.invite_code, friendId);
  // Bạn chưa trả, host trả phần mình (10.000/20.000) -> bật ngay với nửa thời gian.
  const outcome = rental.payShareWithWallet(session.id, hostId);
  expect(outcome.activatedServiceId).toBeTruthy();
  let view = rental.getRentalSessionView(session.id, hostId)!;
  expect(view.session.status).toBe('active');
  expect(view.session.ends_at! - view.session.starts_at!).toBe(2.5 * 3_600_000);
  // Host không huỷ được nữa khi đã bật.
  expect(() => rental.cancelRentalSession(session.id, hostId)).toThrow('session not collecting');
  // Bạn trả phần của mình -> cộng thêm nửa thời gian còn lại.
  rental.payShareWithWallet(session.id, friendId);
  view = rental.getRentalSessionView(session.id, hostId)!;
  expect(view.session.ends_at! - view.session.starts_at!).toBe(5 * 3_600_000);
  const service = database().query<{ expires_at: number }, [string]>(
    'SELECT expires_at FROM services WHERE id = ?',
  ).get(view.session.service_id!);
  expect(service?.expires_at).toBe(view.session.ends_at!);
});

test('M4: invite preview hidden for non-members after session ends', () => {
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 3, splitCount: 2,
  });
  expect(rental.getInvitePreview(session.invite_code, outsiderId)).not.toBeNull();
  rental.cancelRentalSession(session.id, hostId);
  expect(rental.getInvitePreview(session.invite_code, outsiderId)).toBeNull();
  expect(rental.getInvitePreview(session.invite_code, hostId)).not.toBeNull();
});
