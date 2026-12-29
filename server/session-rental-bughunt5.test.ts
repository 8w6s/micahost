import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { readFileSync } from 'node:fs';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-session-bh5-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let rental: typeof import('./session-rental');
let shop: typeof import('./shop');
let idem: typeof import('./idempotency');
let shared: typeof import('../src/pages/api/sessions/_shared');

const PRODUCT_ID = 'bh5-test-game';
const powerCalls: Array<{ serviceId: string; mode: string }> = [];
let powerHandler: ((serviceId: string, mode: string) => void) | null = null;
const sentEmails: Array<{ accountId: number; subject: string; body: string }> = [];
let accountSeq = 0;

function makeAccount(balance = 200_000): number {
  accountSeq += 1;
  const id = Number(database().query(
    "INSERT INTO accounts (email, password_hash, role, full_name, balance) VALUES (?, 'test', 'customer', ?, ?)",
  ).run(`bh5-${accountSeq}@example.test`, `BH5 User ${accountSeq}`, balance).lastInsertRowid);
  return id;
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
    invoiceId, provider: 'sepay', externalId, reference: invoice.number,
    amountVnd: amount, currency: 'VND', amountDisplay: `${amount} ₫`,
  });
}
function paymentRow(paymentId: string) {
  return database().query<{ status: string; amount: number }, [string]>(
    'SELECT status, amount FROM rental_session_payments WHERE id = ?',
  ).get(paymentId)!;
}
function holdsFor(sessionId: string) {
  return rental.listGuestRefundHolds('pending_refund').filter((h) => h.session_id === sessionId);
}
/** Active provisioned session, host paid share, service active. */
function activeSession(hostId: number, splitCount = 2, durationHours = 5) {
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours, splitCount,
  });
  rental.payShareWithWallet(session.id, hostId);
  const view = rental.getRentalSessionView(session.id, hostId)!;
  database().query('UPDATE rental_sessions SET provisioned_at = starts_at WHERE id = ?').run(session.id);
  database().query("UPDATE services SET status = 'active' WHERE id = ?").run(view.session.service_id!);
  return rental.getRentalSessionView(session.id, hostId)!;
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  rental = await import('./session-rental');
  shop = await import('./shop');
  idem = await import('./idempotency');
  shared = await import('../src/pages/api/sessions/_shared');
  const db = database();
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', 'game', 'Minecraft BH5', '2 vCPU', '4 GB', '20 GB', 'Chơi nhóm', 240000, '["Singapore"]', 1, 0,
     '{"eggId":"minecraft-paper","dockerImage":"itzg/minecraft-server:2026.1.0"}', 0)`)
    .run(PRODUCT_ID);
  db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES
    ('bank_name', 'Test Bank', 0), ('bank_bin', '970422', 0),
    ('account_number', '1234567890', 0), ('account_name', 'Test Account', 0)`).run();
  rental.setSessionProvisionForTests(async () => ({ triggered: false, status: 'pending' }));
  rental.setSessionPowerSyncForTests(async (serviceId, mode) => {
    powerCalls.push({ serviceId, mode });
    powerHandler?.(serviceId, mode);
    return { attempted: ['docker'], failures: [] };
  });
  rental.setSessionMailerForTests(async (accountId, subject, body) => {
    sentEmails.push({ accountId, subject, body });
    return true;
  });
});

afterAll(() => {
  rental.setSessionProvisionForTests(null);
  rental.setSessionPowerSyncForTests(null);
  rental.setSessionMailerForTests(null);
  rental.setSessionDeleteForTests(null);
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('A1: guest QR paid but unsynced is held in full on revoke/cancel, never expired away', () => {
  const hostId = makeAccount();
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 2,
  });
  const { token } = rental.createGuestLink(session.id, hostId);
  const payment = rental.createGuestQrPayment(token, {
    displayName: 'Khách A1', guestKey: 'bh5-guest-a1-revoke',
  });
  settleInvoice(payment.invoiceId!, payment.amount, 'bh5-a1-revoke');
  const before = balanceOf(hostId);
  rental.revokeGuestLink(session.id, hostId);
  expect(paymentRow(payment.paymentId).status).toBe('refunded');
  expect(holdsFor(session.id)).toHaveLength(1);
  expect(holdsFor(session.id)[0].amount).toBe(payment.amount);
  expect(balanceOf(hostId)).toBe(before);
  // Sync afterwards must not credit or double-hold.
  expect(rental.syncSessionPayments(session.id)).toBe(0);
  expect(holdsFor(session.id)).toHaveLength(1);

  // Same on cancel while collecting.
  const s2 = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 2,
  });
  const link2 = rental.createGuestLink(s2.id, hostId);
  const p2 = rental.createGuestQrPayment(link2.token, {
    displayName: 'Khách A1b', guestKey: 'bh5-guest-a1-cancel',
  });
  settleInvoice(p2.invoiceId!, p2.amount, 'bh5-a1-cancel');
  rental.cancelRentalSession(s2.id, hostId);
  expect(paymentRow(p2.paymentId).status).toBe('refunded');
  expect(holdsFor(s2.id)[0]?.amount).toBe(p2.amount);
});

test('A1+A8: extend QR paid unsynced refunds to host wallet on provision failure; container stopped', async () => {
  const hostId = makeAccount();
  const view = activeSession(hostId, 1, 3);
  const sessionId = view.session.id;
  const serviceId = view.session.service_id!;
  database().query(
    "UPDATE services SET docker_container_id = 'bh5-container', infra_node_id = 'node-test' WHERE id = ?",
  ).run(serviceId);
  const qr = rental.createExtendQrInvoice(sessionId, hostId, 1);
  settleInvoice(qr.invoiceId, qr.amount, 'bh5-a1-extend');
  const before = balanceOf(hostId);
  powerCalls.length = 0;
  database().query("UPDATE services SET status = 'failed' WHERE id = ?").run(serviceId);
  database().query('UPDATE rental_sessions SET provisioned_at = NULL WHERE id = ?').run(sessionId);
  expect(rental.settleSessionProvisioning(serviceId)).toBe('refunded');
  expect(paymentRow(qr.paymentId).status).toBe('wallet_credited');
  // Share refund (session total) + extend refund both back.
  expect(balanceOf(hostId)).toBe(before + view.session.total_amount + qr.amount);
  expect(rental.syncSessionPayments(sessionId)).toBe(0);
  expect(balanceOf(hostId)).toBe(before + view.session.total_amount + qr.amount);
  await new Promise((r) => setTimeout(r, 20));
  expect(powerCalls).toContainEqual({ serviceId, mode: 'suspend' });
  const row = database().query<{ status: string; power_synced_at: number | null }, [string]>(
    'SELECT status, power_synced_at FROM rental_sessions WHERE id = ?',
  ).get(sessionId)!;
  expect(row.status).toBe('cancelled');
  expect(row.power_synced_at).not.toBeNull();
});

test('A2: extend sync after ends_at wakes from now; guest/member money is not burned into the past', () => {
  const hostId = makeAccount();
  const friendId = makeAccount();
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 4,
  });
  rental.joinRentalSession(session.invite_code, friendId);
  rental.payShareWithWallet(session.id, hostId);
  const view = rental.getRentalSessionView(session.id, hostId)!;
  const serviceId = view.session.service_id!;
  database().query('UPDATE rental_sessions SET provisioned_at = starts_at WHERE id = ?').run(session.id);
  database().query("UPDATE services SET status = 'active' WHERE id = ?").run(serviceId);

  const { token } = rental.createGuestLink(session.id, hostId);
  const guest = rental.createGuestQrPayment(token, {
    displayName: 'Khách A2', guestKey: 'bh5-guest-a2-12345',
  });
  const shareQr = rental.createShareQrInvoice(session.id, friendId);
  database().query("UPDATE invoices SET status = 'paid', paid_at = ? WHERE id = ?")
    .run(Date.now(), shareQr.invoiceId);
  database().query('UPDATE accounts SET balance = balance + ? WHERE id = ?')
    .run(shareQr.amount, friendId);
  const friendBefore = balanceOf(friendId);
  const extendQr = rental.createExtendQrInvoice(session.id, hostId, 1);
  settleInvoice(guest.invoiceId!, guest.amount, 'bh5-a2-guest');
  settleInvoice(extendQr.invoiceId, extendQr.amount, 'bh5-a2-extend');

  // Clock runs past ends_at with no sweep in between.
  const now = Date.now();
  const pastEnd = now - 10 * 60_000;
  database().query('UPDATE rental_sessions SET ends_at = ? WHERE id = ?').run(pastEnd, session.id);
  powerCalls.length = 0;
  rental.syncSessionSharePayments(session.id, now);
  // Member share not debited; guest held; extend wakes from now.
  expect(balanceOf(friendId)).toBe(friendBefore);
  expect(database().query<{ status: string }, [string, number]>(
    'SELECT status FROM rental_session_members WHERE session_id = ? AND account_id = ?',
  ).get(session.id, friendId)?.status).toBe('unpaid');
  expect(paymentRow(guest.paymentId).status).toBe('refunded');
  expect(holdsFor(session.id)[0]?.amount).toBe(guest.amount);
  expect(paymentRow(extendQr.paymentId).status).toBe('credited');
  const after = database().query<{ status: string; ends_at: number }, [string]>(
    'SELECT status, ends_at FROM rental_sessions WHERE id = ?',
  ).get(session.id)!;
  expect(after.status).toBe('active');
  expect(after.ends_at).toBe(now + 3_600_000);
});

test('A3: failed service takes no share/guest/extend money; sync falls back to hold/wallet', () => {
  const hostId = makeAccount();
  const friendId = makeAccount();
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 4,
  });
  rental.joinRentalSession(session.invite_code, friendId);
  rental.payShareWithWallet(session.id, hostId);
  const view = rental.getRentalSessionView(session.id, hostId)!;
  const serviceId = view.session.service_id!;
  database().query('UPDATE rental_sessions SET provisioned_at = starts_at WHERE id = ?').run(session.id);
  database().query("UPDATE services SET status = 'active' WHERE id = ?").run(serviceId);
  const { token } = rental.createGuestLink(session.id, hostId);
  const guest = rental.createGuestQrPayment(token, {
    displayName: 'Khách A3', guestKey: 'bh5-guest-a3-12345',
  });
  const extendQr = rental.createExtendQrInvoice(session.id, hostId, 1);
  settleInvoice(guest.invoiceId!, guest.amount, 'bh5-a3-guest');
  settleInvoice(extendQr.invoiceId, extendQr.amount, 'bh5-a3-extend');

  database().query("UPDATE services SET status = 'failed' WHERE id = ?").run(serviceId);
  const friendBefore = balanceOf(friendId);
  const hostBefore = balanceOf(hostId);
  expect(() => rental.payShareWithWallet(session.id, friendId)).toThrow('session not collecting');
  expect(balanceOf(friendId)).toBe(friendBefore);
  expect(() => rental.extendRentalSession(session.id, hostId, 1)).toThrow('session not active');
  expect(() => rental.createExtendQrInvoice(session.id, hostId, 1)).toThrow();
  expect(() => rental.createGuestQrPayment(token, {
    displayName: 'Khách A3b', guestKey: 'bh5-guest-a3b-1234',
  })).toThrow('session not collecting');
  rental.syncSessionPayments(session.id);
  expect(paymentRow(guest.paymentId).status).toBe('refunded');
  expect(holdsFor(session.id)[0]?.amount).toBe(guest.amount);
  expect(paymentRow(extendQr.paymentId).status).toBe('wallet_credited');
  expect(balanceOf(hostId)).toBe(hostBefore + extendQr.amount);
});

test('A4: pending guest QRs reserve the remaining amount (paid+pending capped at total)', () => {
  const hostId = makeAccount();
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 10,
  });
  const { token } = rental.createGuestLink(session.id, hostId);
  // Total 12.000, guest minimum 2.000: six pending QRs reserve it all.
  for (let i = 0; i < 6; i += 1) {
    const p = rental.createGuestQrPayment(token, {
      displayName: `Khách A4 ${i}`, guestKey: `bh5-guest-a4-${i}-12345`,
    });
    expect(p.amount).toBe(2_000);
  }
  expect(() => rental.createGuestQrPayment(token, {
    displayName: 'Khách A4 thừa', guestKey: 'bh5-guest-a4-x-12345',
  })).toThrow('session fully paid');
  expect(rental.getGuestSessionView(token)?.guest_amount).toBe(0);
});

test('A5: friends+guest paid 100% with host unpaid — cover activates without debiting host', () => {
  const hostId = makeAccount();
  const friendId = makeAccount();
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 2,
  });
  rental.joinRentalSession(session.invite_code, friendId);
  rental.payShareWithWallet(session.id, friendId); // 6.000
  const { token } = rental.createGuestLink(session.id, hostId);
  const guest = rental.createGuestQrPayment(token, {
    displayName: 'Khách A5', guestKey: 'bh5-guest-a5-12345',
  });
  expect(guest.amount).toBe(6_000);
  settleInvoice(guest.invoiceId!, guest.amount, 'bh5-a5-guest');
  rental.syncSessionPayments(session.id);
  expect(rental.getRentalSessionView(session.id, hostId)!.session.status).toBe('collecting');
  const hostBefore = balanceOf(hostId);
  const outcome = rental.coverRemainingWithWallet(session.id, hostId);
  expect(outcome.covered).toBe(0);
  expect(outcome.activatedServiceId).toBeTruthy();
  expect(balanceOf(hostId)).toBe(hostBefore);
  const view = rental.getRentalSessionView(session.id, hostId)!;
  expect(view.session.status).toBe('active');
  expect(view.my_member?.status).toBe('paid');
  expect(view.my_member?.paid_amount).toBe(0);
});

test('A6: extend-QR syncs the paid invoice first; share-QR reuse returns shareAmount', () => {
  const hostId = makeAccount();
  const friendId = makeAccount();
  const view = activeSession(hostId, 2, 5);
  const sessionId = view.session.id;
  rental.joinRentalSession(view.session.invite_code, friendId);
  const shareQr = rental.createShareQrInvoice(sessionId, friendId);
  const reused = rental.createShareQrInvoice(sessionId, friendId);
  expect(reused.reused).toBe(true);
  expect(reused.shareAmount).toBe(shareQr.shareAmount);

  const endsBefore = view.session.ends_at!;
  const qr = rental.createExtendQrInvoice(sessionId, hostId, 1);
  settleInvoice(qr.invoiceId, qr.amount, 'bh5-a6-extend');
  // Asking again must first apply the paid extension, then issue a new QR.
  const second = rental.createExtendQrInvoice(sessionId, hostId, 1);
  expect(paymentRow(qr.paymentId).status).toBe('credited');
  expect(second.reused).toBe(false);
  expect(second.invoiceId).not.toBe(qr.invoiceId);
  const endsAfter = database().query<{ ends_at: number }, [string]>(
    'SELECT ends_at FROM rental_sessions WHERE id = ?',
  ).get(sessionId)!.ends_at;
  expect(endsAfter).toBe(endsBefore + 3_600_000);
});

test('A7: bundle credit on provision failure — refunded/expired/exhausted-past-expiry pay wallet, no revive', () => {
  const scenarios = ['refunded', 'expired', 'exhausted', 'active'] as const;
  for (const scenario of scenarios) {
    const hostId = makeAccount();
    const bundle = rental.buySessionBundle({
      accountId: hostId, productId: PRODUCT_ID, sessionHours: 3, sessions: 5,
    });
    const session = rental.redeemSessionBundle({
      bundleId: bundle.id, accountId: hostId, splitCount: 2,
    });
    const serviceId = session.service_id!;
    if (scenario === 'refunded') rental.refundSessionBundle(bundle.id, hostId);
    if (scenario === 'expired') {
      database().query("UPDATE session_bundles SET status = 'expired', expires_at = ? WHERE id = ?")
        .run(Date.now() - 1000, bundle.id);
    }
    if (scenario === 'exhausted') {
      database().query(
        "UPDATE session_bundles SET status = 'exhausted', sessions_used = sessions_total, expires_at = ? WHERE id = ?",
      ).run(Date.now() - 1000, bundle.id);
    }
    const before = balanceOf(hostId);
    database().query("UPDATE services SET status = 'failed' WHERE id = ?").run(serviceId);
    expect(rental.settleSessionProvisioning(serviceId)).toBe('refunded');
    const after = rental.listMyBundles(hostId).find((b) => b.id === bundle.id)!;
    if (scenario === 'active') {
      expect(after.status).toBe('active');
      expect(after.sessions_used).toBe(0);
      expect(balanceOf(hostId)).toBe(before);
    } else {
      // Exactly one credit back in money; the rest is not revived.
      expect(balanceOf(hostId)).toBe(before + bundle.price_per_session);
      expect(after.status).toBe(scenario);
      expect(() => rental.redeemSessionBundle({ bundleId: bundle.id, accountId: hostId }))
        .toThrow('bundle not active');
    }
  }
});

test('A8: late provision after refund is suspended+stopped; cancelled session enters retention', async () => {
  const hostId = makeAccount();
  const view = activeSession(hostId, 1, 3);
  const sessionId = view.session.id;
  const serviceId = view.session.service_id!;
  database().query(
    "UPDATE services SET docker_container_id = 'bh5-late', infra_node_id = 'node-test' WHERE id = ?",
  ).run(serviceId);
  database().query('UPDATE rental_sessions SET provisioned_at = NULL WHERE id = ?').run(sessionId);
  database().query("UPDATE services SET status = 'failed' WHERE id = ?").run(serviceId);
  expect(rental.settleSessionProvisioning(serviceId)).toBe('refunded');
  await new Promise((r) => setTimeout(r, 20));
  // Provisioning actually succeeded late: container running again.
  database().query("UPDATE services SET status = 'active' WHERE id = ?").run(serviceId);
  powerCalls.length = 0;
  expect(rental.settleSessionProvisioning(serviceId)).toBe('refunded');
  await new Promise((r) => setTimeout(r, 20));
  expect(powerCalls).toContainEqual({ serviceId, mode: 'suspend' });
  expect(database().query<{ status: string }, [string]>(
    'SELECT status FROM services WHERE id = ?',
  ).get(serviceId)?.status).toBe('suspended');

  const deleted: string[] = [];
  rental.setSessionDeleteForTests(async (id) => { deleted.push(id); });
  database().query('UPDATE rental_sessions SET updated_at = ? WHERE id = ?')
    .run(Date.now() - rental.SESSION_RETENTION_MS - 86_400_000, sessionId);
  try {
    expect(await rental.terminateRetainedSessions(Date.now())).toBeGreaterThanOrEqual(1);
  } finally {
    rental.setSessionDeleteForTests(null);
  }
  expect(deleted).toContain(serviceId);
  expect(database().query<{ status: string }, [string]>(
    'SELECT status FROM services WHERE id = ?',
  ).get(serviceId)?.status).toBe('terminated');
});

test('B1: guestClientIp honours MICAHOST_TRUST_PROXY via clientIpOf', () => {
  const request = new Request('http://localhost/api/sessions/guest/x', {
    headers: { 'x-real-ip': '203.0.113.99' },
  });
  const prev = process.env.MICAHOST_TRUST_PROXY;
  try {
    process.env.MICAHOST_TRUST_PROXY = '1';
    expect(shared.guestClientIp({ clientAddress: '127.0.0.1' }, request)).toBe('203.0.113.99');
    delete process.env.MICAHOST_TRUST_PROXY;
    expect(shared.guestClientIp({ clientAddress: '127.0.0.1' }, request)).toBe('127.0.0.1');
  } finally {
    if (prev === undefined) delete process.env.MICAHOST_TRUST_PROXY;
    else process.env.MICAHOST_TRUST_PROXY = prev;
  }
});

test('B2: status rate limit has a pure-IP bucket that token rotation cannot bypass', () => {
  const ip = '203.0.113.200';
  let allowed = 0;
  for (let i = 0; i < 20_005; i += 1) {
    if (shared.guestRateLimited(ip, 'status', `rotating-token-${i}`)) break;
    allowed += 1;
  }
  expect(allowed).toBe(20_000);
});

test('B2/B3: guest view/status verify first, sync scoped, payment bound to link jti', () => {
  const hostId = makeAccount();
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 2,
  });
  const first = rental.createGuestLink(session.id, hostId);
  const payment = rental.createGuestQrPayment(first.token, {
    displayName: 'Khách B3', guestKey: 'bh5-guest-b3-12345',
  });
  settleInvoice(payment.invoiceId!, payment.amount, 'bh5-b3-guest');
  // Invalid token must not sync anything.
  expect(rental.getGuestSessionView('not-a-token')).toBeNull();
  expect(rental.getGuestPaymentStatus('not-a-token', payment.paymentId)).toBeNull();
  expect(paymentRow(payment.paymentId).status).toBe('pending');
  // Valid token syncs its own session and credits.
  expect(rental.getGuestPaymentStatus(first.token, payment.paymentId)?.status).toBe('credited');
  // Rotated link's token cannot read the old link's payment; old token can.
  const second = rental.createGuestLink(session.id, hostId);
  expect(rental.getGuestPaymentStatus(second.token, payment.paymentId)).toBeNull();
  expect(rental.getGuestPaymentStatus(first.token, payment.paymentId)?.status).toBe('credited');
});

test('B4: invite code absent from notices, emails, wallet notes and order names', async () => {
  const hostId = makeAccount();
  const friendId = makeAccount();
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 2,
  });
  rental.joinRentalSession(session.invite_code, friendId);
  const shareQr = rental.createShareQrInvoice(session.id, friendId);
  const order = database().query<{ product_name: string }, [string]>(
    'SELECT product_name FROM orders WHERE id = (SELECT order_id FROM invoices WHERE id = ?)',
  ).get(shareQr.invoiceId)!;
  expect(order.product_name).not.toContain(session.invite_code);
  rental.payShareWithWallet(session.id, friendId);
  rental.payShareWithWallet(session.id, hostId);
  const notes = database().query<{ note: string }, [string]>(
    'SELECT note FROM wallet_transactions WHERE reference_id = ?',
  ).all(session.id);
  for (const row of notes) expect(row.note).not.toContain(session.invite_code);
  const view = rental.getRentalSessionView(session.id, hostId)!;
  database().query('UPDATE rental_sessions SET provisioned_at = starts_at, ends_at = ?, warned_15m_at = NULL WHERE id = ?')
    .run(Date.now() + 10 * 60_000, session.id);
  database().query("UPDATE services SET status = 'active' WHERE id = ?").run(view.session.service_id!);
  sentEmails.length = 0;
  await rental.sweepRentalSessionsAsync(Date.now());
  const notices = rental.listSessionNotices(friendId).filter((n) => n.session_id === session.id);
  expect(notices.length).toBeGreaterThanOrEqual(1);
  for (const notice of notices) {
    expect(notice.title + notice.body).not.toContain(session.invite_code);
  }
  for (const email of sentEmails) {
    expect(email.subject + email.body).not.toContain(session.invite_code);
  }
});

test('B5/B10: kick rotates invite code; self-leave can rejoin; free bundle seat can leave/be kicked', () => {
  const hostId = makeAccount();
  const friendId = makeAccount();
  const friend2Id = makeAccount();
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: PRODUCT_ID, durationHours: 5, splitCount: 4,
  });
  rental.joinRentalSession(session.invite_code, friendId);
  const memberId = rental.getRentalSessionView(session.id, hostId)!
    .members.find((m) => m.account_id === friendId)!.id;
  const outcome = rental.leaveRentalSession(session.id, hostId, memberId);
  expect(outcome.inviteRotated).toBe(true);
  expect(() => rental.joinRentalSession(session.invite_code, friendId)).toThrow('invite not found');
  const newCode = rental.getRentalSessionView(session.id, hostId)!.session.invite_code;
  expect(newCode).not.toBe(session.invite_code);
  rental.joinRentalSession(newCode, friendId);
  const notice = rental.listSessionNotices(hostId).find((n) => n.kind === 'invite_rotated');
  expect(notice).toBeTruthy();
  expect(notice!.body).not.toContain(newCode);
  // Self-leave keeps the code: rejoin works.
  rental.leaveRentalSession(session.id, friendId);
  rental.joinRentalSession(newCode, friendId);

  // Bundle free seats: leave and kick both allowed despite status paid.
  const bundle = rental.buySessionBundle({
    accountId: hostId, productId: PRODUCT_ID, sessionHours: 3, sessions: 5,
  });
  const bundleSession = rental.redeemSessionBundle({
    bundleId: bundle.id, accountId: hostId, splitCount: 4,
  });
  rental.joinRentalSession(bundleSession.invite_code, friendId);
  expect(rental.getRentalSessionView(bundleSession.id, friendId)!.my_member?.status).toBe('paid');
  rental.leaveRentalSession(bundleSession.id, friendId);
  rental.joinRentalSession(bundleSession.invite_code, friend2Id);
  const freeMemberId = rental.getRentalSessionView(bundleSession.id, hostId)!
    .members.find((m) => m.account_id === friend2Id)!.id;
  rental.leaveRentalSession(bundleSession.id, hostId, freeMemberId);
  expect(rental.getRentalSessionView(bundleSession.id, friend2Id)).toBeNull();
  expect(() => rental.leaveRentalSession(bundleSession.id, hostId)).toThrow('host cannot leave');
});

test('B6: body validation helpers reject null/array/boolean/string numbers', () => {
  expect(shared.sessionBodyObject(null)).toBeNull();
  expect(shared.sessionBodyObject([1, 2])).toBeNull();
  expect(shared.sessionBodyObject('x')).toBeNull();
  expect(shared.sessionBodyObject({ a: 1 })).toEqual({ a: 1 });
  expect(shared.sessionBodyInt(true)).toBeNull();
  expect(shared.sessionBodyInt('3')).toBeNull();
  expect(shared.sessionBodyInt(3.5)).toBeNull();
  expect(shared.sessionBodyInt(null)).toBeNull();
  expect(shared.sessionBodyInt(3)).toBe(3);
  const action = readFileSync(join(import.meta.dir, '..', 'src/pages/api/sessions/[id]/[action].ts'), 'utf8');
  expect(action).toContain("typeof body.member_id !== 'string'");
});

test('B7: listMyBundles sweep is throttled', () => {
  const hostId = makeAccount();
  const base = Date.now() + 3_600_000;
  const bundle = rental.buySessionBundle({
    accountId: hostId, productId: PRODUCT_ID, sessionHours: 3, sessions: 5, now: base,
  });
  expect(rental.listMyBundles(hostId, base).find((b) => b.id === bundle.id)?.status).toBe('active');
  database().query('UPDATE session_bundles SET expires_at = ? WHERE id = ?').run(base - 1000, bundle.id);
  // Within the throttle window no sweep runs yet.
  expect(rental.listMyBundles(hostId, base + 1000).find((b) => b.id === bundle.id)?.status).toBe('active');
  expect(rental.listMyBundles(hostId, base + 11_000).find((b) => b.id === bundle.id)?.status).toBe('expired');
});

test('B8: Caddyfiles redact guest/invite/wake/reset tokens from access logs', () => {
  for (const rel of ['deploy/oracle/Caddyfile', 'deploy/docker/Caddyfile']) {
    const text = readFileSync(join(import.meta.dir, '..', rel), 'utf8');
    expect(text).toContain('format filter');
    expect(text).toContain('request>uri regexp');
    expect(text).toContain('/sessions/guest/');
    expect(text).toContain('/customer/sessions/join/');
    expect(text).toContain('REDACTED');
  }
});

test('B9: cap/stock idempotency failures are transient, same key can retry', () => {
  const hostId = makeAccount();
  for (const message of ['too many active sessions', 'too many bundles', 'location out of stock: Singapore']) {
    let attempts = 0;
    const key = `bh5-fixed-${message.replace(/[^a-z]/g, '')}`;
    const fixed = () => idem.runIdempotentSync(
      { accountId: hostId, action: 'bh5-test', key, fingerprint: 'x' },
      () => { attempts += 1; if (attempts === 1) throw new Error(message); return 'ok'; },
    );
    expect(fixed).toThrow(message);
    expect(fixed()).toBe('ok');
  }
});

test('C: wake racing a container stop restores power instead of leaving it stopped', async () => {
  const hostId = makeAccount();
  const view = activeSession(hostId, 1, 3);
  const sessionId = view.session.id;
  const serviceId = view.session.service_id!;
  database().query(
    "UPDATE services SET docker_container_id = 'bh5-race', infra_node_id = 'node-test' WHERE id = ?",
  ).run(serviceId);
  const endsAt = view.session.ends_at!;
  powerCalls.length = 0;
  powerHandler = (id, mode) => {
    if (id === serviceId && mode === 'suspend') {
      // Host wakes the session while the stop is in flight.
      database().query("UPDATE rental_sessions SET status = 'active', ends_at = ? WHERE id = ?")
        .run(Date.now() + 3_600_000, sessionId);
      database().query("UPDATE services SET status = 'active' WHERE id = ?").run(serviceId);
    }
  };
  try {
    await rental.sweepRentalSessionsAsync(endsAt + 1000);
  } finally {
    powerHandler = null;
  }
  const modes = powerCalls.filter((c) => c.serviceId === serviceId).map((c) => c.mode);
  expect(modes).toEqual(['suspend', 'restore']);
});
