import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Sato review 2026-12-29: payment webhook idempotency must hold under
   duplicate delivery, concurrent delivery, a lost response (gateway
   retries because our ack never arrived), and PayPal capture retry.
   Money must be booked exactly once in every shape. */

const dbPath = join(tmpdir(), `micahost-payidem-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let payments: typeof import('./payments');
let shop: typeof import('./shop');
let customerId: number;
let seq = 0;

function seedInvoice(amount = 49_000) {
  seq += 1;
  const orderId = crypto.randomUUID();
  const invoiceId = crypto.randomUUID();
  const now = Date.now();
  database().query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'payidem-product', 'Minecraft 2GB', 'hosting', 'game', 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', 1, 49000, ?, 'active', ?)`)
    .run(orderId, customerId, amount, now);
  database().query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end)
    VALUES (?, ?, ?, ?, ?, 'unpaid', 'service', 1, ?, ?, ?)`)
    .run(invoiceId, orderId, customerId, `MICA-20261229-${String(seq).padStart(6, '0')}`, amount, now + 86_400_000, now, now + 30 * 86_400_000);
  return invoiceId;
}
function invoiceStatus(invoiceId: string) {
  return database().query<{ status: string }, [string]>(
    'SELECT status FROM invoices WHERE id = ?').get(invoiceId)!.status;
}
function ledgerCount(provider: string, externalId: string) {
  return database().query<{ n: number }, [string, string]>(
    'SELECT COUNT(*) n FROM gateway_payment_ledger WHERE provider = ? AND external_id = ?',
  ).get(provider, externalId)!.n;
}
function balance() {
  return database().query<{ balance: number }, [number]>(
    'SELECT balance FROM accounts WHERE id = ?').get(customerId)!.balance;
}
function sepayPayload(invoiceId: string, id: number, amount = 49_000) {
  const number = database().query<{ number: string }, [string]>(
    'SELECT number FROM invoices WHERE id = ?').get(invoiceId)!.number;
  return {
    id, referenceCode: `REF-IDEM-${id}`, accountNumber: '0123456789',
    transferType: 'in', transferAmount: amount,
    content: `MH${number.replaceAll('-', '')}`,
  };
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  await import('./shop');
  payments = await import('./payments');
  shop = await import('./shop');
  customerId = Number(database().query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES ('payidem@example.test', 'test', 'customer', 0)",
  ).run().lastInsertRowid);
  database().query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('payidem-product', 'hosting', 'game', 'Minecraft 2GB', '1 vCPU', '2 GB', '10 GB', '-', 49000, '["Singapore, SG"]', 1, 0, 0)`).run();
  payments.saveSepaySettings({
    enabled: true, bank_code: shop.listPaymentBanks()[0].code,
    account_number: '0123456789', account_name: 'MICA HOST', memo_prefix: 'MH',
    webhook_token: 'sepay-token-0123456789-abcdefghij',
  });
  payments.saveCryptoSettings({
    enabled: true, mode: 'nowpayments',
    nowpayments_api_key: 'api-key', nowpayments_ipn_secret: 'ipn-secret',
  });
});
afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

describe('payment webhook idempotency (Sato review)', () => {
  test('duplicate: same SePay webhook delivered twice books money once', () => {
    const invoiceId = seedInvoice();
    const payload = sepayPayload(invoiceId, 880001);
    const first = payments.processSepayWebhook(payload);
    expect((first as { settled?: boolean }).settled).toBe(true);
    const balanceAfterFirst = balance();
    const second = payments.processSepayWebhook(payload);
    expect(second.ignored).toBe('duplicate');
    expect(invoiceStatus(invoiceId)).toBe('paid');
    expect(balance()).toBe(balanceAfterFirst);
    expect(ledgerCount('sepay', '880001')).toBe(1);
  });

  test('concurrent: parallel NOWPayments finished deliveries settle once', async () => {
    const invoiceId = seedInvoice();
    database().query(`INSERT INTO payments (id, invoice_id, account_id, reference, method, metadata, status, created_at)
      VALUES (?, ?, ?, 'NOWPAY-IDEM', 'crypto', ?, 'pending', ?)`)
      .run(crypto.randomUUID(), invoiceId, customerId, JSON.stringify({
        gateway: 'nowpayments', providerInvoiceId: 'IDEM', attemptReference: 'RES-IDEM',
        priceAmount: 2, priceCurrency: 'usd', amountVnd: 49_000,
      }), Date.now());
    const payload = {
      payment_id: 880002, payment_status: 'finished', invoice_id: 'IDEM',
      order_id: `${invoiceId}:RES-IDEM`,
      price_amount: 2, price_currency: 'usd', pay_amount: 2, actually_paid: 2,
      pay_currency: 'usdttrc20',
    };
    const balanceBefore = balance();
    const results = await Promise.all(
      Array.from({ length: 10 }, async () => payments.processNowPaymentsWebhook(payload)),
    );
    expect(results.filter((r) => r.settled).length).toBe(1);
    expect(results.filter((r) => r.ignored === 'duplicate').length).toBe(9);
    expect(invoiceStatus(invoiceId)).toBe('paid');
    expect(balance()).toBe(balanceBefore);
    expect(ledgerCount('crypto', '880002')).toBe(1);
  });

  test('lost response: ack never arrives, gateway retry is duplicate', () => {
    const invoiceId = seedInvoice();
    const payload = sepayPayload(invoiceId, 880003);
    // First delivery settles, but the response is lost on the wire, so
    // the gateway never learns it succeeded and redelivers verbatim.
    payments.processSepayWebhook(payload);
    const balanceAfterFirst = balance();
    for (let retry = 0; retry < 3; retry += 1) {
      const again = payments.processSepayWebhook(payload);
      expect(again.ignored).toBe('duplicate');
    }
    expect(invoiceStatus(invoiceId)).toBe('paid');
    expect(balance()).toBe(balanceAfterFirst);
    expect(ledgerCount('sepay', '880003')).toBe(1);
  });

  test('capture retry: PayPal captured order re-capture settles once', async () => {
    const invoiceId = seedInvoice();
    database().query(`INSERT INTO paypal_checkout_orders
      (paypal_order_id, invoice_id, account_id, invoice_amount, currency, amount_value, mode, status, capture_id, capture_value, capture_payload, created_at, captured_at)
      VALUES ('PP-IDEM-1', ?, ?, 49000, 'USD', '2.00', 'live', 'captured', 'PP-CAP-IDEM', '2.00', '{}', ?, ?)`)
      .run(invoiceId, customerId, Date.now(), Date.now());
    const balanceBefore = balance();
    // Return-page retry and a webhook-driven retry racing each other.
    const results = await Promise.all([
      payments.capturePaypalCheckoutOrder('PP-IDEM-1', invoiceId),
      payments.capturePaypalCheckoutOrder('PP-IDEM-1', invoiceId),
      payments.capturePaypalCheckoutOrder('PP-IDEM-1', invoiceId),
    ]);
    expect(results.filter((r) => r.settled).length).toBe(1);
    expect(results.filter((r) => !r.settled && r.reason === 'duplicate').length).toBe(2);
    expect(invoiceStatus(invoiceId)).toBe('paid');
    expect(balance()).toBe(balanceBefore);
    expect(ledgerCount('paypal', 'PP-CAP-IDEM')).toBe(1);
    // A later sequential retry after the lost-response window too.
    const late = await payments.capturePaypalCheckoutOrder('PP-IDEM-1', invoiceId);
    expect(late.settled).toBe(false);
    expect(late.reason).toBe('duplicate');
    expect(ledgerCount('paypal', 'PP-CAP-IDEM')).toBe(1);
  });
});
