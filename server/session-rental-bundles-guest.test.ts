import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-session2-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let rental: typeof import('./session-rental');
let shop: typeof import('./shop');
let hostId: number;
let friendId: number;
let outsiderId: number;

const PRODUCT_ID = 'session2-test-game';
const powerCalls: Array<{ serviceId: string; mode: string }> = [];
let powerFailures: string[] = [];
const sentEmails: Array<{ accountId: number; subject: string }> = [];

function setBalance(accountId: number, balance: number) {
  database().query('UPDATE accounts SET balance = ? WHERE id = ?').run(balance, accountId);
}
function balanceOf(accountId: number): number {
  return database().query<{ balance: number }, [number]>(
    'SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?',
  ).get(accountId)?.balance ?? 0;
}
function settleInvoice(invoiceId: string, amount: number, externalId: string) {
  const invoice = database().query<{ number: string }, [string]>(
    'SELECT number FROM invoices WHERE id = ?',
  ).get(invoiceId)!;
  return shop.settleInvoiceAutomatically({
    invoiceId,
    provider: 'sepay',
    externalId,
    reference: invoice.number,
    amountVnd: amount,
    currency: 'VND',
    amountDisplay: `${amount} ₫`,
  });
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  rental = await import('./session-rental');
  shop = await import('./shop');
  const db = database();
  const insert = db.query(
    "INSERT INTO accounts (email, password_hash, role, full_name) VALUES (?, 'test', 'customer', ?)",
  );
  hostId = Number(insert.run('host2@example.test', 'Chủ Buổi Hai').lastInsertRowid);
  friendId = Number(insert.run('friend2@example.test', 'Bạn Hai').lastInsertRowid);
  outsiderId = Number(insert.run('outsider2@example.test', 'Người Ngoài Hai').lastInsertRowid);
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', 'game', 'Minecraft Nhóm', '2 vCPU', '4 GB', '20 GB', 'Chơi nhóm', 240000, '["Singapore"]', 1, 0,
     '{"eggId":"minecraft-paper","dockerImage":"itzg/minecraft-server:2026.1.0"}', 0)`)
    .run(PRODUCT_ID);
  db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES
    ('bank_name', 'Test Bank', 0), ('bank_bin', '970422', 0),
    ('account_number', '1234567890', 0), ('account_name', 'Test Account', 0)`).run();
  rental.setSessionPowerSyncForTests(async (serviceId, mode) => {
    powerCalls.push({ serviceId, mode });
    return { attempted: ['docker'], failures: powerFailures };
  });
  rental.setSessionProvisionForTests(async () => ({ triggered: false, status: 'pending' }));
  rental.setSessionMailerForTests(async (accountId, subject) => {
    sentEmails.push({ accountId, subject });
    return true;
  });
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
  rental.setSessionPowerSyncForTests(null);
  rental.setSessionMailerForTests(null);
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('bundle math: discount per pack, per-session rounds down to 100, total divides evenly', () => {
  // Buổi 3h gói 4GB = sàn 8.000 ₫; bundle giảm -5/-10/-15%.
  expect(rental.bundlePriceVnd('4 GB', 3, 5)).toMatchObject({
    listPerSession: 8_000, pricePerSession: 7_600, total: 38_000, saved: 2_000, validDays: 90,
  });
  expect(rental.bundlePriceVnd('4 GB', 3, 10)).toMatchObject({
    pricePerSession: 7_200, total: 72_000, saved: 8_000, validDays: 180,
  });
  expect(rental.bundlePriceVnd('4 GB', 3, 20)).toMatchObject({
    pricePerSession: 6_800, total: 136_000, saved: 24_000, validDays: 365,
  });
  // Tier 12GB: giá lẻ 20.000, gói 5 giảm 5% -> 19.000/buổi.
  expect(rental.bundlePriceVnd('12 GB', 3, 5).pricePerSession).toBe(19_000);
  for (const sessions of [5, 10, 20]) {
    const price = rental.bundlePriceVnd('8 GB', 4, sessions);
    expect(price.total).toBe(price.pricePerSession * sessions);
    expect(Number.isSafeInteger(price.total)).toBe(true);
  }
  expect(() => rental.bundlePriceVnd('4 GB', 3, 7)).toThrow('invalid bundle pack');
  expect(() => rental.bundlePriceVnd('4 GB', 99, 5)).toThrow();
});

test('bundle buy with wallet, redeem activates covered session, friend joins free', () => {
  setBalance(hostId, 100_000);
  const bundle = rental.buySessionBundle({
    accountId: hostId, productId: PRODUCT_ID, sessionHours: 3, sessions: 5,
  });
  expect(bundle.price_paid).toBe(38_000);
  expect(balanceOf(hostId)).toBe(62_000);
  expect(bundle.status).toBe('active');

  const session = rental.redeemSessionBundle({
    bundleId: bundle.id, accountId: hostId, splitCount: 4, title: 'Buổi từ gói',
  });
  expect(session.status).toBe('active');
  expect(session.bundle_id).toBe(bundle.id);
  expect(session.ends_at! - session.starts_at!).toBe(3 * 3_600_000);
  const view = rental.getRentalSessionView(session.id, hostId)!;
  expect(view.paid_total).toBe(8_000); // giá lẻ buổi 3h 4GB, host bao trọn
  expect(view.remaining_amount).toBe(0);

  // Bạn vào theo ghế miễn phí, không phải trả phần chia.
  rental.joinRentalSession(session.invite_code, friendId);
  const friendView = rental.getRentalSessionView(session.id, friendId)!;
  expect(friendView.my_member?.share_amount).toBe(0);
  expect(friendView.my_member?.status).toBe('paid');
  expect(balanceOf(friendId)).toBe(0);

  const after = rental.listMyBundles(hostId).find((b) => b.id === bundle.id)!;
  expect(after.sessions_used).toBe(1);
  // Người khác không đổi/hoàn gói của host được.
  expect(() => rental.redeemSessionBundle({ bundleId: bundle.id, accountId: outsiderId }))
    .toThrow('bundle not found');
  expect(() => rental.refundSessionBundle(bundle.id, outsiderId)).toThrow('bundle not found');
});

test('bundle refund returns unused sessions at paid per-session price; expiry kills credit', () => {
  setBalance(hostId, 500_000);
  const bundle = rental.buySessionBundle({
    accountId: hostId, productId: PRODUCT_ID, sessionHours: 3, sessions: 10,
  });
  expect(balanceOf(hostId)).toBe(428_000); // 500.000 - gói 10 buổi 72.000
  rental.redeemSessionBundle({ bundleId: bundle.id, accountId: hostId, splitCount: 2 });
  const refund = rental.refundSessionBundle(bundle.id, hostId);
  expect(refund).toMatchObject({ refundedSessions: 9, refundAmount: 9 * 7_200 });
  expect(balanceOf(hostId)).toBe(428_000 + 64_800);
  expect(() => rental.refundSessionBundle(bundle.id, hostId)).toThrow('bundle not active');
  expect(() => rental.redeemSessionBundle({ bundleId: bundle.id, accountId: hostId }))
    .toThrow('bundle not active');

  // Hết hạn gói: không đổi, không hoàn phần còn lại.
  const expiring = rental.buySessionBundle({
    accountId: hostId, productId: PRODUCT_ID, sessionHours: 3, sessions: 5,
    now: Date.now() - 91 * 86_400_000,
  });
  const swept = rental.sweepRentalSessions(Date.now());
  expect(swept.bundlesExpired).toBeGreaterThanOrEqual(1);
  expect(rental.listMyBundles(hostId).find((b) => b.id === expiring.id)?.status).toBe('expired');
  expect(() => rental.redeemSessionBundle({ bundleId: expiring.id, accountId: hostId }))
    .toThrow('bundle not active');
  expect(() => rental.refundSessionBundle(expiring.id, hostId)).toThrow('bundle not active');

  // Ví không đủ thì không tạo gói.
  setBalance(outsiderId, 100);
  expect(() => rental.buySessionBundle({
    accountId: outsiderId, productId: PRODUCT_ID, sessionHours: 3, sessions: 5,
  })).toThrow('insufficient balance');
});

test('bundle redeem cannot exceed purchased sessions', () => {
  setBalance(hostId, 100_000);
  const bundle = rental.buySessionBundle({
    accountId: hostId, productId: PRODUCT_ID, sessionHours: 1, sessions: 5,
  });
  for (let i = 0; i < 5; i += 1) {
    rental.redeemSessionBundle({ bundleId: bundle.id, accountId: hostId, splitCount: 1 });
  }
  expect(rental.listMyBundles(hostId).find((b) => b.id === bundle.id)?.status).toBe('exhausted');
  expect(() => rental.redeemSessionBundle({ bundleId: bundle.id, accountId: hostId }))
    .toThrow('bundle not active');
});

test('guest link: signed token, tamper/revoke rejected, view leaks no private fields', () => {
  setBalance(hostId, 50_000);
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 4,
    title: 'Tối nay sinh tồn',
  });
  expect(() => rental.createGuestLink(session.id, friendId)).toThrow('session not found');
  const { token } = rental.createGuestLink(session.id, hostId);
  const view = rental.getGuestSessionView(token)!;
  expect(view.title).toBe('Tối nay sinh tồn');
  // Round8: host name shortened on the public guest view like payers.
  expect(view.host_display_name).toBe('Chủ Hai');
  expect(view.total_amount).toBe(12_000); // buổi 5h gói 4GB = 1,5× sàn
  // Phần chia 3.000 > QR khách tối thiểu 2.000 nên khách trả đúng phần chia.
  expect(view.guest_amount).toBe(3_000);
  // Sàn buổi 8.000 chia 10 người -> phần chia 800 < tối thiểu khách
  // 2.000 nên khách trả 2.000, phần dư thành giờ chơi thêm.
  expect(rental.guestShareAmountVnd(
    { total_amount: 20_000, split_count: 10 } as unknown as Parameters<typeof rental.guestShareAmountVnd>[0], 0,
  )).toBe(2_000);
  expect(rental.guestShareAmountVnd(
    { total_amount: 5_000, split_count: 4 } as unknown as Parameters<typeof rental.guestShareAmountVnd>[0], 0,
  )).toBe(2_000);
  expect(view.payers).toHaveLength(1);
  // L5: no per-payer amount; L1: tiny remainder still charges the 2.000 minimum.
  expect(view.payers[0]).not.toHaveProperty('amount');
  expect(rental.guestShareAmountVnd(
    { total_amount: 20_000, split_count: 4 } as unknown as Parameters<typeof rental.guestShareAmountVnd>[0], 19_500,
  )).toBe(2_000);
  const serialized = JSON.stringify(view);
  expect(serialized).not.toContain('host2@example.test');
  expect(serialized).not.toContain(session.invite_code);
  expect(serialized).not.toContain(session.id);

  // Sửa payload/chữ ký đều bị từ chối; token rác cũng vậy.
  const [body, sig] = token.split('.');
  const forgedBody = Buffer.from(JSON.stringify({
    v: 1, sid: session.id, jti: 'f'.repeat(32), exp: Date.now() + 3_600_000,
  })).toString('base64url');
  expect(rental.getGuestSessionView(`${forgedBody}.${sig}`)).toBeNull();
  expect(rental.getGuestSessionView(`${body}.${sig.slice(0, -2)}aa`)).toBeNull();
  expect(rental.getGuestSessionView('khong-phai-token')).toBeNull();
  expect(rental.getGuestSessionView('')).toBeNull();

  // Tạo link mới thu hồi link cũ; thu hồi thủ công cũng chặn ngay.
  const second = rental.createGuestLink(session.id, hostId);
  expect(rental.getGuestSessionView(token)).toBeNull();
  expect(rental.getGuestSessionView(second.token)).not.toBeNull();
  rental.revokeGuestLink(session.id, hostId);
  expect(rental.getGuestSessionView(second.token)).toBeNull();
  rental.cancelRentalSession(session.id, hostId);
});

test('guest VietQR: fixed amount, idempotent key, credit adds time like member payment', () => {
  setBalance(hostId, 50_000);
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 4,
  });
  // Host trả phần mình 3.000/12.000 -> bật ngay 1,25 giờ.
  rental.payShareWithWallet(session.id, hostId);
  let view = rental.getRentalSessionView(session.id, hostId)!;
  expect(view.session.ends_at! - view.session.starts_at!).toBe(1.25 * 3_600_000);
  const hostBalanceAfterPay = balanceOf(hostId);

  const { token } = rental.createGuestLink(session.id, hostId);
  expect(() => rental.createGuestQrPayment(token, { displayName: 'A', guestKey: 'guest-key-123456' }))
    .toThrow('invalid guest name');
  expect(() => rental.createGuestQrPayment(token, { displayName: 'Minh Anh', guestKey: 'ngan' }))
    .toThrow('invalid guest key');
  expect(() => rental.createGuestQrPayment('token-sai', { displayName: 'Minh Anh', guestKey: 'guest-key-123456' }))
    .toThrow('guest link invalid');

  const payment = rental.createGuestQrPayment(token, {
    displayName: 'Minh Anh', guestKey: 'guest-key-123456',
  });
  expect(payment.amount).toBe(3_000);
  expect(payment.reused).toBe(false);
  // Bấm lại cùng guest_key: dùng lại QR cũ, không sinh hoá đơn trùng.
  const retry = rental.createGuestQrPayment(token, {
    displayName: 'Minh Anh', guestKey: 'guest-key-123456',
  });
  expect(retry.invoiceId).toBe(payment.invoiceId);
  expect(retry.reused).toBe(true);
  const invoice = database().query<{ invoice_type: string; status: string }, [string]>(
    'SELECT invoice_type, status FROM invoices WHERE id = ?',
  ).get(payment.invoiceId!);
  expect(invoice).toEqual({ invoice_type: 'session_share', status: 'unpaid' });

  // SePay xác nhận đúng số tiền cố định; webhook trùng bị chặn.
  const settled = settleInvoice(payment.invoiceId!, 3_000, 'sepay-guest-1');
  expect(settled.settled).toBe(true);
  expect(settled.isSessionShare).toBe(true);
  expect(settleInvoice(payment.invoiceId!, 3_000, 'sepay-guest-1').reason).toBe('duplicate');
  // Tiền khách không đi qua ví host.
  expect(balanceOf(hostId)).toBe(hostBalanceAfterPay);

  expect(rental.syncSessionPayments(session.id)).toBe(1);
  view = rental.getRentalSessionView(session.id, hostId)!;
  expect(view.guest_paid_total).toBe(3_000);
  expect(view.paid_total).toBe(3_000 + 3_000);
  // +3.000/12.000 của 5 giờ = +1,25 giờ chơi.
  expect(view.session.ends_at! - view.session.starts_at!).toBe(2.5 * 3_600_000);
  expect(view.guest_payments[0]?.display_name).toBe('Minh Anh');
  // Sync lại / tạo QR lại cùng key không cộng giờ hai lần.
  expect(rental.syncSessionPayments(session.id)).toBe(0);
  const again = rental.createGuestQrPayment(token, {
    displayName: 'Minh Anh', guestKey: 'guest-key-123456',
  });
  expect(again.status).toBe('credited');
  view = rental.getRentalSessionView(session.id, hostId)!;
  expect(view.session.ends_at! - view.session.starts_at!).toBe(2.5 * 3_600_000);

  // Trang khách thấy khách đã trả trong danh sách ai đã trả.
  const guestView = rental.getGuestSessionView(token)!;
  expect(guestView.payers.some((p) => p.is_guest && p.display_name === 'Minh Anh' && p.paid)).toBe(true); // họ + tên gọi, không cắt còn một từ
  expect(guestView.paid_total).toBe(6_000);
});

test('guest pays while collecting; host activation counts guest money; cancel escrows guest refund (M2)', () => {
  setBalance(hostId, 50_000);
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 2,
  });
  const { token } = rental.createGuestLink(session.id, hostId);
  const payment = rental.createGuestQrPayment(token, {
    displayName: 'Khách Sớm', guestKey: 'guest-key-early-1',
  });
  expect(payment.amount).toBe(6_000); // phần chia 6.000 (buổi 5h 12.000/chia 2)
  settleInvoice(payment.invoiceId!, 6_000, 'sepay-guest-early');
  expect(rental.syncSessionPayments(session.id)).toBe(1);
  // Host chưa trả: buổi chưa bật dù khách đã trả.
  let view = rental.getRentalSessionView(session.id, hostId)!;
  expect(view.session.status).toBe('collecting');
  expect(view.paid_total).toBe(6_000);
  // Host trả phần mình -> bật đủ 5 giờ (6.000 khách + 6.000 host).
  rental.payShareWithWallet(session.id, hostId);
  view = rental.getRentalSessionView(session.id, hostId)!;
  expect(view.session.status).toBe('active');
  expect(view.session.ends_at! - view.session.starts_at!).toBe(5 * 3_600_000);

  // Huỷ buổi đang gom: khoản khách vào escrow hold, KHÔNG vào ví host.
  const session2 = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 2,
  });
  const link2 = rental.createGuestLink(session2.id, hostId);
  const payment2 = rental.createGuestQrPayment(link2.token, {
    displayName: 'Khách Bị Huỷ', guestKey: 'guest-key-cancel-1',
  });
  settleInvoice(payment2.invoiceId!, payment2.amount, 'sepay-guest-cancel');
  rental.syncSessionPayments(session2.id);
  const before = balanceOf(hostId);
  rental.cancelRentalSession(session2.id, hostId);
  expect(balanceOf(hostId)).toBe(before);
  const holds = rental.listGuestRefundHolds('pending_refund')
    .filter((h) => h.session_id === session2.id);
  expect(holds).toHaveLength(1);
  expect(holds[0].amount).toBe(payment2.amount);
  expect(holds[0].display_name).toBe('Khách Bị Huỷ');
  const row = database().query<{ status: string }, [string]>(
    'SELECT status FROM rental_session_payments WHERE id = ?',
  ).get(payment2.paymentId);
  expect(row?.status).toBe('refunded');
  expect(rental.getGuestSessionView(link2.token)).toBeNull();
});

test('guest QR blocked when session fully paid; pending cap enforced', () => {
  setBalance(hostId, 50_000);
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 3, splitCount: 1,
  });
  rental.coverRemainingWithWallet(session.id, hostId);
  const { token } = rental.createGuestLink(session.id, hostId);
  expect(() => rental.createGuestQrPayment(token, {
    displayName: 'Khách Muộn', guestKey: 'guest-key-late-12',
  })).toThrow('session fully paid');
});

test('extend by QR one-tap: reuse pending QR, sync extends session', () => {
  setBalance(hostId, 50_000);
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 3, splitCount: 1,
  });
  rental.payShareWithWallet(session.id, hostId);
  const before = rental.getRentalSessionView(session.id, hostId)!.session.ends_at!;
  expect(() => rental.createExtendQrInvoice(session.id, friendId, 1)).toThrow('session not found');
  const invoice = rental.createExtendQrInvoice(session.id, hostId, 2);
  expect(invoice.amount).toBe(4_000); // gia hạn 2h × 2.000 (4GB), không chạm sàn buổi
  expect(rental.createExtendQrInvoice(session.id, hostId, 2).invoiceId).toBe(invoice.invoiceId);
  settleInvoice(invoice.invoiceId, invoice.amount, 'sepay-extend-1');
  expect(rental.syncSessionPayments(session.id)).toBe(1);
  expect(rental.syncSessionPayments(session.id)).toBe(0);
  const after = rental.getRentalSessionView(session.id, hostId)!.session.ends_at!;
  expect(after).toBe(before + 2 * 3_600_000);
});

test('15-minute warning: notice + email once, re-warns after extension pushes end out', async () => {
  setBalance(hostId, 50_000);
  setBalance(friendId, 50_000);
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 3, splitCount: 2,
  });
  rental.joinRentalSession(session.invite_code, friendId);
  rental.payShareWithWallet(session.id, friendId);
  rental.payShareWithWallet(session.id, hostId);
  database().query('UPDATE rental_sessions SET provisioned_at = starts_at WHERE id = ?').run(session.id);
  const now = Date.now();
  const serviceId = rental.getRentalSessionView(session.id, hostId)!.session.service_id!;
  // Đưa mốc hết giờ vào vùng cảnh báo (còn 10 phút). Không gọi view sau
  // bước này vì sweep lười trong view sẽ claim cảnh báo trước.
  database().query('UPDATE rental_sessions SET ends_at = ?, warned_15m_at = NULL WHERE id = ?')
    .run(now + 10 * 60_000, session.id);
  database().query('UPDATE services SET expires_at = ? WHERE id = ?')
    .run(now + 10 * 60_000, serviceId);
  sentEmails.length = 0;
  const swept = await rental.sweepRentalSessionsAsync(now);
  expect(swept.warned).toBe(2); // host + bạn đã trả
  expect(swept.emailsSent).toBe(2);
  expect(sentEmails.map((e) => e.accountId).sort()).toEqual([hostId, friendId].sort());
  expect(rental.listSessionNotices(hostId).some((n) => n.session_id === session.id)).toBe(true);
  // Sweep lại không gửi trùng.
  const again = await rental.sweepRentalSessionsAsync(now + 60_000);
  expect(again.warned).toBe(0);
  // Đóng thông báo.
  const notice = rental.listSessionNotices(hostId).find((n) => n.session_id === session.id)!;
  expect(rental.markSessionNoticeRead(notice.id, friendId)).toBe(false);
  expect(rental.markSessionNoticeRead(notice.id, hostId)).toBe(true);

  // Gia hạn đẩy ra khỏi vùng cảnh báo -> mốc hết giờ mới được cảnh báo lại.
  rental.extendRentalSession(session.id, hostId, 1, now);
  const row = database().query<{ warned_15m_at: number | null; ends_at: number }, [string]>(
    'SELECT warned_15m_at, ends_at FROM rental_sessions WHERE id = ?',
  ).get(session.id)!;
  expect(row.warned_15m_at).toBeNull();
  const rewarn = await rental.sweepRentalSessionsAsync(row.ends_at - 5 * 60_000);
  expect(rewarn.warned).toBe(2);
});

test('session end stops container via power path; wake by extend restarts it', async () => {
  // Đủ cho 2 buổi chia 1 (20.000/buổi) + gia hạn 1h 5.000, để
  // lỗi quá hạn đánh thức không bị lỗi thiếu số dư che mất.
  setBalance(hostId, 100_000);
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 3, splitCount: 1,
  });
  rental.payShareWithWallet(session.id, hostId);
  const view = rental.getRentalSessionView(session.id, hostId)!;
  const serviceId = view.session.service_id!;
  // Gắn container/node giả để đường power thật được gọi (DI ghi lại lời gọi).
  database().query(
    "UPDATE services SET status = 'active', docker_container_id = 'mica-test-container', infra_node_id = 'node-test' WHERE id = ?",
  ).run(serviceId);
  database().query('UPDATE rental_sessions SET provisioned_at = starts_at WHERE id = ?').run(session.id);
  powerCalls.length = 0;
  powerFailures = [];
  const endAt = view.session.ends_at!;
  const swept = await rental.sweepRentalSessionsAsync(endAt + 1000);
  expect(swept.ended).toBeGreaterThanOrEqual(1);
  expect(powerCalls).toContainEqual({ serviceId, mode: 'suspend' });
  const ended = rental.getRentalSessionView(session.id, hostId)!;
  expect(ended.session.status).toBe('ended');
  expect(ended.service_status).toBe('suspended');
  expect(ended.session.power_synced_at).not.toBeNull();
  // Sweep lại không stop lần nữa.
  powerCalls.length = 0;
  await rental.sweepRentalSessionsAsync(endAt + 2000);
  expect(powerCalls.filter((c) => c.serviceId === serviceId)).toHaveLength(0);

  // Gia hạn QR trong 24h đánh thức: buổi active lại + power restore.
  const invoice = rental.createExtendQrInvoice(session.id, hostId, 1, endAt + 3000);
  settleInvoice(invoice.invoiceId, invoice.amount, 'sepay-wake-1');
  expect(rental.syncSessionPayments(session.id, endAt + 4000)).toBe(1);
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(powerCalls).toContainEqual({ serviceId, mode: 'restore' });
  const woke = rental.getRentalSessionView(session.id, hostId)!;
  expect(woke.session.status).toBe('active');
  expect(woke.service_status).toBe('active');
  expect(woke.session.ends_at).toBe(endAt + 4000 + 3_600_000);

  // Quá 24h sau khi hết buổi thì không đánh thức được nữa.
  const session2 = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 3, splitCount: 1,
  });
  rental.payShareWithWallet(session2.id, hostId);
  const view2 = rental.getRentalSessionView(session2.id, hostId)!;
  await rental.sweepRentalSessionsAsync(view2.session.ends_at! + 1000);
  expect(() => rental.extendRentalSession(
    session2.id, hostId, 1, view2.session.ends_at! + 25 * 3_600_000,
  )).toThrow('session not active');
});

test('power stop failure is retried by later sweeps, not marked synced', async () => {
  setBalance(hostId, 50_000);
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 3, splitCount: 1,
  });
  rental.payShareWithWallet(session.id, hostId);
  const view = rental.getRentalSessionView(session.id, hostId)!;
  const serviceId = view.session.service_id!;
  database().query(
    "UPDATE services SET status = 'active', docker_container_id = 'mica-test-container-2', infra_node_id = 'node-test' WHERE id = ?",
  ).run(serviceId);
  database().query('UPDATE rental_sessions SET provisioned_at = starts_at WHERE id = ?').run(session.id);
  powerCalls.length = 0;
  powerFailures = ['docker: node unreachable'];
  const endAt = view.session.ends_at!;
  await rental.sweepRentalSessionsAsync(endAt + 1000);
  let row = database().query<{ power_synced_at: number | null; power_attempts: number }, [string]>(
    'SELECT power_synced_at, power_attempts FROM rental_sessions WHERE id = ?',
  ).get(session.id)!;
  expect(row.power_synced_at).toBeNull();
  expect(row.power_attempts).toBeGreaterThanOrEqual(1);
  powerFailures = [];
  await rental.sweepRentalSessionsAsync(endAt + 2000);
  row = database().query<{ power_synced_at: number | null; power_attempts: number }, [string]>(
    'SELECT power_synced_at, power_attempts FROM rental_sessions WHERE id = ?',
  ).get(session.id)!;
  expect(row.power_synced_at).not.toBeNull();
  expect(powerCalls.filter((c) => c.serviceId === serviceId && c.mode === 'suspend').length)
    .toBeGreaterThanOrEqual(2);
});

test('H5: session service gets no renewal invoice, no expiry suspension; activation invoice = collected', () => {
  setBalance(hostId, 100_000);
  setBalance(friendId, 100_000);
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 3, splitCount: 2,
  });
  rental.joinRentalSession(session.invite_code, friendId);
  rental.payShareWithWallet(session.id, hostId); // host share only: 4.000 of 8.000
  const view = rental.getRentalSessionView(session.id, hostId)!;
  expect(view.session.status).toBe('active');
  const invoice = database().query<{ amount: number; invoice_type: string; status: string }, [string]>(
    'SELECT amount, invoice_type, status FROM invoices WHERE order_id = ?',
  ).get(view.session.order_id!)!;
  expect(invoice).toEqual({ amount: 4_000, invoice_type: 'session', status: 'paid' });
  // Make the service look like an ordinary active monthly service near expiry.
  database().query("UPDATE services SET status = 'active' WHERE id = ?").run(view.session.service_id!);
  database().query('UPDATE rental_sessions SET provisioned_at = starts_at WHERE id = ?').run(session.id);
  const issued = shop.issueRenewalInvoices(Date.now(), 7);
  void issued;
  const invoices = database().query<{ invoice_type: string; status: string }, [string]>(
    'SELECT invoice_type, status FROM invoices WHERE order_id = ?',
  ).all(view.session.order_id!);
  expect(invoices).toEqual([{ invoice_type: 'session', status: 'paid' }]); // no monthly renewal
  expect(() => shop.createManualRenewalInvoice(view.session.service_id!, hostId, 1)).toThrow('buổi chơi');
  shop.suspendExpiredServices(view.session.ends_at! + 86_400_000, 0);
  const svc = database().query<{ status: string }, [string]>(
    'SELECT status FROM services WHERE id = ?',
  ).get(view.session.service_id!)!;
  expect(svc.status).toBe('active'); // rental sweep owns ending, not billing scheduler
});

test('H6: unprovisioned session auto-refunds shares after deadline; clock shifts on late provision', () => {
  setBalance(hostId, 100_000);
  setBalance(friendId, 100_000);
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 3, splitCount: 2,
  });
  rental.joinRentalSession(session.invite_code, friendId);
  rental.payShareWithWallet(session.id, friendId);
  rental.payShareWithWallet(session.id, hostId);
  expect(balanceOf(hostId)).toBe(96_000);
  expect(balanceOf(friendId)).toBe(96_000);
  const view = rental.getRentalSessionView(session.id, hostId)!;
  // Service stays pending past the provision deadline -> full refund.
  rental.sweepRentalSessions(view.session.provision_deadline_at! + 1000);
  expect(rental.getRentalSessionView(session.id, hostId)!.session.status).toBe('cancelled');
  expect(balanceOf(hostId)).toBe(100_000);
  expect(balanceOf(friendId)).toBe(100_000);

  // Late provision success: full paid duration preserved from provision time.
  const s2 = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 3, splitCount: 1,
  });
  rental.payShareWithWallet(s2.id, hostId);
  const v2 = rental.getRentalSessionView(s2.id, hostId)!;
  const duration = v2.session.ends_at! - v2.session.starts_at!;
  database().query("UPDATE services SET status = 'active' WHERE id = ?").run(v2.session.service_id!);
  const provisionedAt = v2.session.starts_at! + 20 * 60_000;
  expect(rental.settleSessionProvisioning(v2.session.service_id!, provisionedAt)).toBe('provisioned');
  const after = rental.getRentalSessionView(s2.id, hostId)!.session;
  expect(after.starts_at).toBe(provisionedAt);
  expect(after.ends_at! - after.starts_at!).toBe(duration);
});


test('M2: revoke guest link cancels pending QR; late money held, not host wallet', () => {
  setBalance(hostId, 50_000);
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 2,
  });
  const { token } = rental.createGuestLink(session.id, hostId);
  const payment = rental.createGuestQrPayment(token, {
    displayName: 'Khách Thu Hồi', guestKey: 'guest-key-revoke-1',
  });
  rental.revokeGuestLink(session.id, hostId);
  const invoice = database().query<{ status: string }, [string]>(
    'SELECT status FROM invoices WHERE id = ?',
  ).get(payment.invoiceId!);
  expect(invoice?.status).toBe('cancelled');
  const before = balanceOf(hostId);
  const outcome = settleInvoice(payment.invoiceId!, payment.amount, 'sepay-guest-revoked-late');
  expect(outcome.reason).toBe('guest_refund_hold');
  expect(balanceOf(hostId)).toBe(before);
  const holds = rental.listGuestRefundHolds('pending_refund')
    .filter((h) => h.session_id === session.id);
  expect(holds.some((h) => h.amount === payment.amount)).toBe(true);
  rental.cancelRentalSession(session.id, hostId);
});

test('M2: guest overpay goes to refund hold, not host wallet', () => {
  setBalance(hostId, 50_000);
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 2,
  });
  const { token } = rental.createGuestLink(session.id, hostId);
  const payment = rental.createGuestQrPayment(token, {
    displayName: 'Khách Trả Thừa', guestKey: 'guest-key-overpay-1',
  });
  const before = balanceOf(hostId);
  const outcome = settleInvoice(payment.invoiceId!, payment.amount + 7_000, 'sepay-guest-overpay');
  expect(outcome.settled).toBe(true);
  expect(outcome.overpaidAmount).toBe(7_000);
  expect(balanceOf(hostId)).toBe(before);
  const holds = rental.listGuestRefundHolds('pending_refund')
    .filter((h) => h.session_id === session.id && h.reason === 'guest_overpay');
  expect(holds).toHaveLength(1);
  expect(holds[0].amount).toBe(7_000);
  rental.syncSessionPayments(session.id);
  rental.cancelRentalSession(session.id, hostId);
});

test('M8/M9: idempotent money actions, active cap, retention termination', async () => {
  const host = Number(database().query(
    "INSERT INTO accounts (email, password_hash, role, full_name) VALUES ('m8host@example.test', 'test', 'customer', 'M8 Host')",
  ).run().lastInsertRowid);
  setBalance(host, 1_000_000);
  // Bundle buy duplicate key debits once; different fingerprint conflicts.
  const bundle = rental.buySessionBundle({
    accountId: host, productId: PRODUCT_ID, sessionHours: 3, sessions: 5,
    idempotencyKey: 'm8-bundle-buy-1',
  });
  const afterBuy = balanceOf(host);
  const bundleAgain = rental.buySessionBundle({
    accountId: host, productId: PRODUCT_ID, sessionHours: 3, sessions: 5,
    idempotencyKey: 'm8-bundle-buy-1',
  });
  expect(bundleAgain.id).toBe(bundle.id);
  expect(balanceOf(host)).toBe(afterBuy);
  expect(() => rental.buySessionBundle({
    accountId: host, productId: PRODUCT_ID, sessionHours: 3, sessions: 10,
    idempotencyKey: 'm8-bundle-buy-1',
  })).toThrow('idempotency conflict');
  // Redeem duplicate key consumes one credit.
  const redeemed = rental.redeemSessionBundle({
    bundleId: bundle.id, accountId: host, splitCount: 2, idempotencyKey: 'm8-redeem-1',
  });
  const redeemedAgain = rental.redeemSessionBundle({
    bundleId: bundle.id, accountId: host, splitCount: 2, idempotencyKey: 'm8-redeem-1',
  });
  expect(redeemedAgain.id).toBe(redeemed.id);
  // Extend duplicate key charges once.
  const beforeExtend = balanceOf(host);
  const ext = rental.extendRentalSession(redeemed.id, host, 1, Date.now(), 'm8-extend-1');
  const extAgain = rental.extendRentalSession(redeemed.id, host, 1, Date.now(), 'm8-extend-1');
  expect(extAgain.endsAt).toBe(ext.endsAt);
  expect(balanceOf(host)).toBe(beforeExtend - ext.price);

  // Active cap: redeemed is 1 active; add 4 more, 6th activation refused.
  for (let i = 0; i < rental.SESSION_MAX_ACTIVE_PER_HOST - 1; i += 1) {
    const s = rental.createRentalSession({
      hostAccountId: host, productId: PRODUCT_ID, durationHours: 3, splitCount: 1,
    });
    rental.coverRemainingWithWallet(s.id, host);
  }
  const sixth = rental.createRentalSession({
    hostAccountId: host, productId: PRODUCT_ID, durationHours: 3, splitCount: 1,
  });
  const beforeSixth = balanceOf(host);
  expect(() => rental.coverRemainingWithWallet(sixth.id, host)).toThrow('too many active sessions');
  expect(balanceOf(host)).toBe(beforeSixth);
  rental.cancelRentalSession(sixth.id, host);

  // Retention: end the redeemed session long ago, sweep terminates + deletes.
  const serviceId = rental.getRentalSessionView(redeemed.id, host)!.session.service_id!;
  const longAgo = Date.now() - rental.SESSION_WAKE_GRACE_MS - rental.SESSION_RETENTION_MS - 86_400_000;
  const deleted: string[] = [];
  rental.setSessionDeleteForTests(async (id) => { deleted.push(id); });
  database().query("UPDATE rental_sessions SET status = 'ended', ends_at = ? WHERE id = ?")
    .run(longAgo, redeemed.id);
  database().query("UPDATE services SET status = 'suspended' WHERE id = ?").run(serviceId);
  try {
    const terminated = await rental.terminateRetainedSessions(Date.now());
    expect(terminated).toBeGreaterThanOrEqual(1);
  } finally {
    rental.setSessionDeleteForTests(null);
  }
  expect(deleted).toContain(serviceId);
  const svc = database().query<{ status: string; docker_container_id: string | null }, [string]>(
    'SELECT status, docker_container_id FROM services WHERE id = ?',
  ).get(serviceId);
  expect(svc?.status).toBe('terminated');
  expect(svc?.docker_container_id).toBeNull();
});
