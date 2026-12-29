import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* External payments review 2026-12-29: P1/P2/C1/C2/S5/S1.
   Webhook routes already verify before process (sepay/crypto/paypal). */

const dbPath = join(tmpdir(), `micahost-payrev-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let payments: typeof import('./payments');
let reconciliation: typeof import('./payment-reconciliation');
let customerId: number;
let seq = 0;

function seedInvoice(amount = 49_000) {
  seq += 1;
  const orderId = crypto.randomUUID();
  const invoiceId = crypto.randomUUID();
  const now = Date.now();
  database().query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'payrev-product', 'Minecraft 2GB', 'hosting', 'game', 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', 1, 49000, ?, 'active', ?)`)
    .run(orderId, customerId, amount, now);
  database().query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end)
    VALUES (?, ?, ?, ?, ?, 'unpaid', 'service', 1, ?, ?, ?)`)
    .run(invoiceId, orderId, customerId, `MICA-20261229-${String(seq).padStart(6, '0')}`, amount, now + 86_400_000, now, now + 30 * 86_400_000);
  return invoiceId;
}
function seedAttempt(invoiceId: string, ref: string, amountVnd: number, price: number) {
  database().query(`INSERT INTO payments (id, invoice_id, account_id, reference, method, metadata, status, created_at)
    VALUES (?, ?, ?, ?, 'crypto', ?, 'pending', ?)`)
    .run(crypto.randomUUID(), invoiceId, customerId, `NOWPAY-${ref}`, JSON.stringify({
      gateway: 'nowpayments', providerInvoiceId: ref, attemptReference: `RES-${ref}`,
      priceAmount: price, priceCurrency: 'usd', amountVnd,
    }), Date.now());
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  await import('./shop');
  payments = await import('./payments');
  reconciliation = await import('./payment-reconciliation');
  customerId = Number(database().query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES ('payrev@example.test', 'test', 'customer', 0)",
  ).run().lastInsertRowid);
  database().query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('payrev-product', 'hosting', 'game', 'Minecraft 2GB', '1 vCPU', '2 GB', '10 GB', '-', 49000, '["Singapore, SG"]', 1, 0, 0)`).run();
});
afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

describe('payments review fixes', () => {
  test('S1 weak SePay token cannot be saved or verify', () => {
    expect(() => payments.saveSepaySettings({ enabled: false, webhook_token: 'short-token-12' }))
      .toThrow('invalid sepay token');
    expect(payments.verifySepayAuthorization('Apikey short-token-12')).toBe(false);
  });

  test('S5 external id stable across id/referenceCode shapes', () => {
    expect(payments.sepayExternalId({ id: '', referenceCode: 'REF1' })).toBe('ref:REF1');
    expect(payments.sepayExternalIds({ id: 42, referenceCode: 'REF1' })).toEqual(['42', 'ref:REF1']);
    expect(payments.sepayExternalId({ id: ' 42 ' })).toBe('42');
  });

  test('C1 bound attempt settles its own quote; C2 replay is duplicate, no hold', () => {
    const invoiceId = seedInvoice(49_000);
    seedAttempt(invoiceId, 'A', 49_000, 2);
    seedAttempt(invoiceId, 'B', 20_000, 1);
    const payload = {
      payment_id: 9101, payment_status: 'finished', invoice_id: 'B',
      order_id: `${invoiceId}:RES-B`,
      price_amount: 1, price_currency: 'usd', pay_amount: 1, actually_paid: 1, pay_currency: 'usdttrc20',
    };
    const first = payments.processNowPaymentsWebhook(payload);
    // 20k of 49k = tracked partial, not settled against attempt A's quote.
    expect(first.reason).toBe('underpaid');
    const holdsBefore = reconciliation.listPaymentReconciliationHolds('pending', 500).length;
    const replay = payments.processNowPaymentsWebhook(payload);
    expect(replay.ignored).toBe('duplicate');
    expect(replay.reconciliationHoldId).toBeUndefined();
    expect(reconciliation.listPaymentReconciliationHolds('pending', 500).length).toBe(holdsBefore);
  });

  test('C1 provider invoice mismatch does not settle another attempt', () => {
    const invoiceId = seedInvoice(49_000);
    seedAttempt(invoiceId, 'C', 49_000, 2);
    const result = payments.processNowPaymentsWebhook({
      payment_id: 9102, payment_status: 'finished', invoice_id: 'OTHER',
      order_id: `${invoiceId}:RES-C`,
      price_amount: 2, price_currency: 'usd', pay_amount: 2, actually_paid: 2, pay_currency: 'usdttrc20',
    });
    expect(result.ignored).toBe('checkout_attempt_not_found');
  });

  test('P2 captured sandbox order cannot settle in production via return', async () => {
    const invoiceId = seedInvoice(49_000);
    database().query(`INSERT INTO paypal_checkout_orders
      (paypal_order_id, invoice_id, account_id, invoice_amount, currency, amount_value, mode, status, capture_id, capture_value, capture_payload, created_at, captured_at)
      VALUES ('PP-SBX-1', ?, ?, 49000, 'USD', '2.00', 'sandbox', 'captured', 'PP-CAP-SBX', '2.00', '{}', ?, ?)`)
      .run(invoiceId, customerId, Date.now(), Date.now());
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await expect(payments.capturePaypalCheckoutOrder('PP-SBX-1', invoiceId)).rejects.toThrow('paypal disabled');
    } finally {
      if (prev === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prev;
    }
  });
});
