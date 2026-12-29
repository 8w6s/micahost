import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Security round: payments / wallet / coupons / session-rental /
 * split-bill cross-flow attacks. Each test reproduces a break found
 * by attacking the seams between subsystems, not single functions. */

const dbPath = join(tmpdir(), `micahost-moneysec-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let shop: typeof import('./shop');
let payments: typeof import('./payments');
let rental: typeof import('./session-rental');
let reconciliation: typeof import('./payment-reconciliation');
let hostId: number;
let memberId: number;
let customerId: number;
const LOCATION = 'Singapore, SG';
const GAME_ID = 'moneysec-game';

function insertAccount(email: string, balance = 0) {
  return Number(database().query(
    "INSERT INTO accounts (email, password_hash, role, full_name, balance) VALUES (?, 'test', 'customer', ?, ?)",
  ).run(email, email.split('@')[0], balance).lastInsertRowid);
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  shop = await import('./shop');
  payments = await import('./payments');
  rental = await import('./session-rental');
  reconciliation = await import('./payment-reconciliation');
  const db = database();
  hostId = insertAccount('host@moneysec.test', 1_000_000);
  memberId = insertAccount('member@moneysec.test', 1_000_000);
  customerId = insertAccount('customer@moneysec.test', 0);
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', 'game', 'MoneySec Game', '4 vCPU', '16 GB', '40 GB', 'Chơi nhóm', 300000, ?, 1, 0,
     '{"eggId":"minecraft-paper","dockerImage":"itzg/minecraft-server:2026.1.0"}', 0)`)
    .run(GAME_ID, JSON.stringify([LOCATION]));
  db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES
    ('bank_name', 'Test Bank', 0), ('bank_bin', '970422', 0),
    ('account_number', '1234567890', 0), ('account_name', 'Test Account', 0)`).run();
  rental.setSessionProvisionForTests(async () => ({ triggered: false, status: 'pending' }));
  payments.saveCryptoSettings({
    enabled: true, mode: 'nowpayments',
    nowpayments_api_key: 'test-key',
    nowpayments_ipn_secret: 'test-ipn-secret-0123456789abcdef',
  });
});

afterAll(() => {
  rental.setSessionProvisionForTests(null);
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('guest QR invoice cancelled outside session flow does not strand the pending payment', () => {
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: GAME_ID, durationHours: 12, splitCount: 10,
    title: 'cancel guest invoice',
  });
  const link = rental.createGuestLink(session.id, hostId);
  const guest = rental.createGuestQrPayment(link.token, {
    displayName: 'Khách Hủy', guestKey: 'moneysec-guest-cancel-1',
  });
  expect(guest.invoiceId).toBeTruthy();
  // Host cancels the guest invoice from the generic invoice list
  // (it is an unpaid pending_payment order on the host account).
  shop.cancelUnpaidOrder(guest.invoiceId!, hostId);
  rental.sweepRentalSessions(Date.now());
  const row = database().query<{ status: string }, [string]>(
    'SELECT status FROM rental_session_payments WHERE id = ?',
  ).get(guest.paymentId);
  // A stuck 'pending' row keeps counting toward guestPendingTotal and
  // the per-session pending cap forever.
  expect(row?.status).toBe('expired');
  const next = rental.createGuestQrPayment(link.token, {
    displayName: 'Khách Mới', guestKey: 'moneysec-guest-cancel-2',
  });
  expect(next.amount).toBe(guest.amount);
});

test('guest QR orders cannot block the host shop checkout caps', () => {
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: GAME_ID, durationHours: 12, splitCount: 10,
    title: 'guest cap dos',
  });
  const link = rental.createGuestLink(session.id, hostId);
  // Anyone holding the guest link mints pending_payment orders on the
  // HOST account; five of them used to exhaust MAX_UNPAID_PENDING_ORDERS
  // and lock the host out of buying anything for 30 minutes.
  for (let i = 0; i < 5; i++) {
    rental.createGuestQrPayment(link.token, {
      displayName: `Khách ${i}`, guestKey: `moneysec-guest-cap-${i}`,
    });
  }
  database().query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES ('moneysec-small', 'hosting', 'game', 'MoneySec Small', '1 vCPU', '2 GB', '10 GB', '-', 49000, ?, 1, 0,
     '{"eggId":"minecraft-paper","dockerImage":"itzg/minecraft-server:2026.1.0"}', 0)
    ON CONFLICT(id) DO NOTHING`).run(JSON.stringify([LOCATION]));
  const order = shop.createOrder(hostId, 'moneysec-small', LOCATION, 1);
  expect(order.invoiceId).toBeTruthy();
});

test('member share QR topups do not exhaust the wallet topup cap', () => {
  for (let i = 0; i < 3; i++) {
    const session = rental.createRentalSession({
      hostAccountId: hostId, productId: GAME_ID, durationHours: 12, splitCount: 4,
      title: `share cap ${i}`,
    });
    rental.joinRentalSession(session.invite_code, memberId);
    rental.createShareQrInvoice(session.id, memberId);
  }
  // Three unpaid share-QR topup invoices used to hit
  // MAX_UNPAID_TOPUP_INVOICES and block a real wallet topup.
  const topup = shop.createWalletTopupInvoice(memberId, 50_000);
  expect(topup.amount).toBe(50_000);
});

test('NOWPayments partial with unbound attempt or no pay_amount books no ledger money', () => {
  const db = database();
  const seed = (amount: number) => {
    const orderId = crypto.randomUUID();
    const invoiceId = crypto.randomUUID();
    const now = Date.now();
    db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
      VALUES (?, ?, ?, 'MoneySec Game', 'hosting', 'game', ?, '-', '-', '-', 1, ?, ?, 'active', ?)`)
      .run(orderId, customerId, GAME_ID, LOCATION, amount, amount, now);
    db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end)
      VALUES (?, ?, ?, ?, ?, 'unpaid', 'service', 1, ?, ?, ?)`)
      .run(invoiceId, orderId, customerId,
        `MICA-20261230-${crypto.randomUUID().slice(0, 6).toUpperCase()}`,
        amount, now + 86_400_000, now, now + 30 * 86_400_000);
    return invoiceId;
  };
  const ledgerTotal = (invoiceId: string) => db.query<{ total: number }, [string]>(
    "SELECT COALESCE(SUM(amount_vnd), 0) AS total FROM gateway_payment_ledger WHERE invoice_id = ? AND disposition = 'partial'",
  ).get(invoiceId)?.total ?? 0;

  // Remainder attempt: quote is 10k of a 100k invoice (90k already in
  // via SePay). A partial notice whose attemptReference/provider id do
  // not match any attempt used to fall back to the FULL invoice amount
  // as the quote, booking 50k of ledger money for 5k of coin.
  const invoiceId = seed(100_000);
  db.query(`INSERT INTO payments (id, invoice_id, account_id, reference, method, metadata, status, created_at)
    VALUES (?, ?, ?, 'NOWPAY-RES-REAL', 'crypto', ?, 'pending', ?)`)
    .run(crypto.randomUUID(), invoiceId, customerId, JSON.stringify({
      gateway: 'nowpayments', providerInvoiceId: 'P-REAL', attemptReference: 'RES-REAL',
      priceAmount: 0.4, priceCurrency: 'usd', amountVnd: 10_000,
    }), Date.now());
  const unbound = payments.processNowPaymentsWebhook({
    payment_id: 88001, payment_status: 'partially_paid', invoice_id: 'P-OTHER',
    order_id: `${invoiceId}:RES-OTHER`,
    price_amount: 0.4, price_currency: 'usd',
    pay_amount: 0.4, actually_paid: 0.2, pay_currency: 'usdttrc20',
  });
  expect(unbound.reconciliationHoldId).toBeTruthy();
  expect(ledgerTotal(invoiceId)).toBe(0);

  // Bound attempt but no pay_amount: proportion is unknowable, so the
  // full quote must not be booked as received coin.
  const invoice2 = seed(100_000);
  db.query(`INSERT INTO payments (id, invoice_id, account_id, reference, method, metadata, status, created_at)
    VALUES (?, ?, ?, 'NOWPAY-RES-TWO', 'crypto', ?, 'pending', ?)`)
    .run(crypto.randomUUID(), invoice2, customerId, JSON.stringify({
      gateway: 'nowpayments', providerInvoiceId: 'P-TWO', attemptReference: 'RES-TWO',
      priceAmount: 4, priceCurrency: 'usd', amountVnd: 100_000,
    }), Date.now());
  const noPayAmount = payments.processNowPaymentsWebhook({
    payment_id: 88002, payment_status: 'failed', invoice_id: 'P-TWO',
    order_id: `${invoice2}:RES-TWO`,
    price_amount: 4, price_currency: 'usd',
    actually_paid: 0.1, pay_currency: 'usdttrc20',
  });
  expect(noPayAmount.reconciliationHoldId).toBeTruthy();
  expect(ledgerTotal(invoice2)).toBe(0);
});

test('SePay redelivery after admin resolved the hold does not requeue the same money', () => {
  const bankCode = shop.listPaymentBanks()[0].code;
  payments.saveSepaySettings({
    enabled: true, bank_code: bankCode, account_number: '0123456789',
    account_name: 'MICA HOST', memo_prefix: 'MH',
    webhook_token: 'sepay-token-0123456789abcdef0123456789',
  });
  // Money that cannot settle (unknown invoice) parks in the queue.
  const payload = {
    id: 990001, referenceCode: 'REF-MONEYSEC-1', accountNumber: '0123456789',
    transferType: 'in', transferAmount: 77_000,
    content: 'MH MICA20261230ABCDEF1234',
  };
  const first = payments.processSepayWebhook(payload);
  expect(first.reconciliationHoldId).toBeTruthy();
  // Admin credits/handles it outside the queue and resolves the hold.
  expect(reconciliation.resolvePaymentReconciliationHold(
    first.reconciliationHoldId!, hostId, 'credited manually')).toBe(true);
  // A gateway redelivery of the same transaction must be a duplicate,
  // not a fresh pending hold an admin could credit a second time.
  const again = payments.processSepayWebhook(payload);
  expect(again.ignored).toBe('duplicate');
  expect(reconciliation.listPaymentReconciliationHolds('pending', 500)
    .some((h) => h.external_id === '990001')).toBe(false);
});

test('wallet topup and guest QR invoice numbers carry 10 hex chars', () => {
  const topup = shop.createWalletTopupInvoice(customerId, 20_000);
  expect(topup.number).toMatch(/^MICA-\d{8}-[0-9A-F]{10}$/);
  const numberHostId = insertAccount('numberhost@moneysec.test', 1_000_000);
  const session = rental.createRentalSession({
    hostAccountId: numberHostId, productId: GAME_ID, durationHours: 12, splitCount: 10,
    title: 'invoice number length',
  });
  const link = rental.createGuestLink(session.id, numberHostId);
  const guest = rental.createGuestQrPayment(link.token, {
    displayName: 'Khách Số', guestKey: 'moneysec-guest-number-1',
  });
  expect(guest.number).toMatch(/^MICA-\d{8}-[0-9A-F]{10}$/);
});

test('SePay memo truncated by SEVQR prefix still settles its 10-hex invoice', () => {
  const db = database();
  const orderId = crypto.randomUUID();
  const invoiceId = crypto.randomUUID();
  const now = Date.now();
  const number = `MICA-20261230-${crypto.randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`;
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, 'MoneySec Game', 'hosting', 'game', ?, '-', '-', '-', 1, 50000, 50000, 'pending_payment', ?)`)
    .run(orderId, customerId, GAME_ID, LOCATION, now);
  db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end)
    VALUES (?, ?, ?, ?, 50000, 'unpaid', 'service', 1, ?, ?, ?)`)
    .run(invoiceId, orderId, customerId, number, now + 86_400_000, now, now + 30 * 86_400_000);
  const bankCode = shop.listPaymentBanks()[0].code;
  payments.saveSepaySettings({
    enabled: true, bank_code: bankCode, account_number: '0123456789',
    account_name: 'MICA HOST', memo_prefix: 'SEVQR',
    webhook_token: 'sepay-token-0123456789abcdef0123456789',
  });
  // SEVQR + MICA + date + 10 hex = 27 chars; the VietQR purpose field
  // truncates the payment code to 25, dropping 2 suffix chars.
  const memo = payments.sepayPaymentCode(number, 'SEVQR');
  expect(memo.length).toBe(25);
  const result = payments.processSepayWebhook({
    id: 990002, referenceCode: 'REF-MONEYSEC-2', accountNumber: '0123456789',
    transferType: 'in', transferAmount: 50_000, content: memo,
  });
  expect((result as { settled?: boolean }).settled).toBe(true);
  expect(db.query<{ status: string }, [string]>(
    'SELECT status FROM invoices WHERE id = ?').get(invoiceId)?.status).toBe('paid');
});
