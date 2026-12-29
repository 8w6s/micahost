import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Hunt75 (2026-12-28): adversarial dispute/reversal pass after comp42.
   Confirmed: PayPal dispute/refund/reversal events were acked and
   dropped (no admin visibility, invoice stayed paid, a later ticket
   refund could pay twice); completed PayPal captures that could not
   settle vanished the same way; NOWPayments partially_paid/failed/
   expired with coin received and finished-but-unmatched payments
   vanished; card callbacks contradicting a terminal state (credited
   then rejected, rejected then credited) and signed callbacks for
   unknown requests vanished. Fix records all of these in the existing
   reconciliation queue for manual handling — no auto-lock, clawback,
   fee, or invoice reversal (policy stays the user's decision) — and
   blocks an admin invoice refund while a PayPal dispute hold for that
   invoice is pending. Wallet negative was already impossible (every
   debit is balance-guarded, admin adjust floors at zero). */

const dbPath = join(tmpdir(), `micahost-hunt75-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
const DAY = 86_400_000;
const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let shop: typeof import('./shop');
let payments: typeof import('./payments');
let cardTopup: typeof import('./card-topup');
let reconciliation: typeof import('./payment-reconciliation');
let customerId: number;
let adminId: number;
let seq = 0;

function seedInvoice(opts: { amount?: number; status?: string } = {}) {
  const db = database();
  const now = Date.now();
  seq += 1;
  const orderId = crypto.randomUUID();
  const invoiceId = crypto.randomUUID();
  const number = `MICA-20261228-${String(seq).padStart(6, '0')}`;
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'hunt75-product', 'Minecraft 2GB', 'hosting', 'game', 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', 1, 49000, ?, 'active', ?)`)
    .run(orderId, customerId, opts.amount ?? 49_000, now);
  db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end)
    VALUES (?, ?, ?, ?, ?, ?, 'service', 1, ?, ?, ?)`)
    .run(invoiceId, orderId, customerId, number, opts.amount ?? 49_000,
      opts.status ?? 'paid', now + DAY, now, now + 30 * DAY);
  return { orderId, invoiceId, number };
}

function seedPaypalOrder(invoiceId: string, opts: { captured?: boolean } = {}) {
  seq += 1;
  const paypalOrderId = `PP-ORDER-${seq}`;
  const captureId = `PP-CAPTURE-${seq}`;
  database().query(`INSERT INTO paypal_checkout_orders
    (paypal_order_id, invoice_id, account_id, invoice_amount, currency, amount_value, mode, status, capture_id, capture_value, created_at, captured_at)
    VALUES (?, ?, ?, 49000, 'USD', '2.00', 'sandbox', ?, ?, ?, ?, ?)`)
    .run(paypalOrderId, invoiceId, customerId,
      opts.captured === false ? 'created' : 'captured',
      opts.captured === false ? null : captureId,
      opts.captured === false ? null : '2.00',
      Date.now(), opts.captured === false ? null : Date.now());
  return { paypalOrderId, captureId };
}

function holds() {
  return reconciliation.listPaymentReconciliationHolds('pending', 500);
}
function holdByReason(reason: string) {
  return holds().find((hold) => hold.reason === reason);
}
function balance() {
  return database().query<{ balance: number }, [number]>(
    'SELECT COALESCE(balance,0) AS balance FROM accounts WHERE id = ?',
  ).get(customerId)?.balance ?? 0;
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  shop = await import('./shop');
  payments = await import('./payments');
  cardTopup = await import('./card-topup');
  reconciliation = await import('./payment-reconciliation');
  const db = database();
  customerId = Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES ('hunt75@example.test', 'test', 'customer', 10000)",
  ).run().lastInsertRowid);
  adminId = Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES ('hunt75-admin@example.test', 'test', 'admin', 0)",
  ).run().lastInsertRowid);
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('hunt75-product', 'hosting', 'game', 'Minecraft 2GB', '1 vCPU', '2 GB', '10 GB', '-', 49000, '["Singapore, SG"]', 1, 0, 0)`).run();
  // Webhook/callback process now require the gateway enabled (kill-switch).
  payments.saveCryptoSettings({
    enabled: true, mode: 'nowpayments',
    nowpayments_api_key: 'hunt75-api-key', nowpayments_ipn_secret: 'hunt75-ipn-secret',
  });
  cardTopup.saveCardTopupSettings({ enabled: true, mode: 'mock' }, adminId);
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

describe('hunt75 dispute/reversal surfaces', () => {
  test('PayPal dispute created/updated/resolved land in the admin queue, deduped, no clawback', () => {
    const { invoiceId, number } = seedInvoice();
    const { captureId } = seedPaypalOrder(invoiceId);
    const event = {
      event_type: 'CUSTOMER.DISPUTE.CREATED',
      create_time: '2026-12-28T00:00:00Z',
      resource: {
        dispute_id: 'PP-D-1', status: 'OPEN', reason: 'MERCHANDISE_OR_SERVICE_NOT_RECEIVED',
        disputed_transactions: [{
          seller_transaction_id: captureId,
          amount: { currency_code: 'USD', value: '2.00' },
        }],
      },
    };
    const first = payments.processPaypalWebhook(event);
    expect(first.reconciliationHoldId).toBeTruthy();
    const replay = payments.processPaypalWebhook(event);
    expect(replay.reconciliationHoldId).toBe(first.reconciliationHoldId);
    const hold = holdByReason('paypal_dispute_created');
    expect(hold?.amount).toBe(49_000);
    expect(JSON.parse(hold?.invoice_numbers ?? '[]')).toContain(number);
    // Invoice/wallet untouched: recording is not a policy consequence.
    const invoice = database().query<{ status: string; refunded_at: number | null }, [string]>(
      'SELECT status, refunded_at FROM invoices WHERE id = ?').get(invoiceId);
    expect(invoice?.status).toBe('paid');
    expect(invoice?.refunded_at).toBeNull();
    expect(balance()).toBe(10_000);

    payments.processPaypalWebhook({
      ...event, event_type: 'CUSTOMER.DISPUTE.RESOLVED',
      resource: { ...event.resource, status: 'RESOLVED', dispute_outcome: { outcome_code: 'RESOLVED_BUYER_FAVOUR' } },
    });
    expect(holdByReason('paypal_dispute_resolved')).toBeTruthy();
  });

  test('admin refund is blocked while a PayPal dispute hold is pending, allowed after resolve', () => {
    const { invoiceId, number } = seedInvoice();
    const { captureId } = seedPaypalOrder(invoiceId);
    payments.processPaypalWebhook({
      event_type: 'PAYMENT.CAPTURE.REVERSED',
      resource: {
        id: captureId, status: 'REVERSED', custom_id: invoiceId,
        amount: { currency_code: 'USD', value: '2.00' },
        supplementary_data: { related_ids: { order_id: '' } },
      },
    });
    const hold = holds().find((row) => row.reason === 'paypal_capture_reversed'
      && JSON.parse(row.invoice_numbers).includes(number));
    expect(hold).toBeTruthy();
    expect(() => shop.adminRefundInvoiceToWallet(invoiceId, adminId, 'hoàn theo ticket'))
      .toThrow(/tranh chấp/);
    expect(balance()).toBe(10_000);
    expect(reconciliation.resolvePaymentReconciliationHold(hold!.id, adminId, 'đã đối soát PayPal')).toBe(true);
    const outcome = shop.adminRefundInvoiceToWallet(invoiceId, adminId, 'hoàn theo ticket');
    expect(outcome.amount).toBe(49_000);
    expect(balance()).toBe(59_000);
    database().query('UPDATE accounts SET balance = 10000 WHERE id = ?').run(customerId);
  });

  test('partial PayPal refund queues the proportional VND amount via capture link', () => {
    const { invoiceId, number } = seedInvoice();
    const { captureId } = seedPaypalOrder(invoiceId);
    payments.processPaypalWebhook({
      event_type: 'PAYMENT.CAPTURE.REFUNDED',
      resource: {
        id: 'PP-REFUND-1', status: 'COMPLETED',
        amount: { currency_code: 'USD', value: '1.00' },
        links: [{ rel: 'up', href: `https://api-m.paypal.com/v2/payments/captures/${captureId}` }],
      },
    });
    const hold = holds().find((row) => row.reason === 'paypal_capture_refunded'
      && JSON.parse(row.invoice_numbers).includes(number));
    expect(hold?.amount).toBe(24_500);
  });

  test('completed PayPal capture that cannot settle queues instead of vanishing', () => {
    const { invoiceId, number } = seedInvoice({ status: 'unpaid' });
    const { paypalOrderId } = seedPaypalOrder(invoiceId, { captured: false });
    const result = payments.processPaypalWebhook({
      event_type: 'PAYMENT.CAPTURE.COMPLETED',
      resource: {
        id: 'PP-CAPTURE-SHORT', status: 'COMPLETED', custom_id: invoiceId,
        amount: { currency_code: 'USD', value: '1.00' },
        supplementary_data: { related_ids: { order_id: paypalOrderId } },
      },
    });
    expect(result.ignored).toBe('amount_or_currency_mismatch');
    expect(result.reconciliationHoldId).toBeTruthy();
    const hold = holds().find((row) => row.reason === 'paypal_capture_amount_mismatch'
      && JSON.parse(row.invoice_numbers).includes(number));
    expect(hold?.amount).toBe(49_000);
  });

  test('crypto partially_paid queues proportionally and finished settle resolves it', () => {
    const { invoiceId, number } = seedInvoice({ status: 'unpaid' });
    database().query(`INSERT INTO payments (id, invoice_id, account_id, reference, method, metadata, status, created_at)
      VALUES (?, ?, ?, 'NOWPAY-pending', 'crypto', ?, 'pending', ?)`)
      .run(crypto.randomUUID(), invoiceId, customerId, JSON.stringify({
        gateway: 'nowpayments', priceAmount: 2, priceCurrency: 'usd', amountVnd: 49_000,
      }), Date.now());
    const partial = payments.processNowPaymentsWebhook({
      payment_id: 9001, payment_status: 'partially_paid', order_id: invoiceId,
      price_amount: 2, price_currency: 'usd', pay_amount: 2, actually_paid: 1, pay_currency: 'usdttrc20',
    });
    expect(partial.reconciliationHoldId).toBeTruthy();
    const hold = holds().find((row) => row.reason === 'crypto_partially_paid'
      && JSON.parse(row.invoice_numbers).includes(number));
    expect(hold?.amount).toBe(24_500);

    const finished = payments.processNowPaymentsWebhook({
      payment_id: 9001, payment_status: 'finished', order_id: invoiceId,
      price_amount: 2, price_currency: 'usd', pay_amount: 2, actually_paid: 2, pay_currency: 'usdttrc20',
    });
    expect(finished.settled).toBe(true);
    expect(holds().some((row) => row.id === hold?.id)).toBe(false);
  });

  test('crypto finished with no pending checkout (paid via another channel) queues', () => {
    const { invoiceId, number } = seedInvoice({ status: 'paid' });
    const result = payments.processNowPaymentsWebhook({
      payment_id: 9002, payment_status: 'finished', order_id: invoiceId,
      price_amount: 2, price_currency: 'usd', pay_amount: 2, actually_paid: 2, pay_currency: 'usdttrc20',
    });
    expect(result.ignored).toBe('checkout_attempt_not_found');
    expect(result.reconciliationHoldId).toBeTruthy();
    expect(holds().some((row) => row.reason === 'crypto_checkout_not_found'
      && JSON.parse(row.invoice_numbers).includes(number))).toBe(true);
    expect(balance()).toBe(10_000);
  });

  test('crypto refunded before settle is quiet; refunded after settle queues', () => {
    const { invoiceId } = seedInvoice({ status: 'unpaid' });
    const quiet = payments.processNowPaymentsWebhook({
      payment_id: 9003, payment_status: 'refunded', order_id: invoiceId,
      pay_amount: 2, actually_paid: 2, pay_currency: 'usdttrc20',
    });
    expect(quiet.reconciliationHoldId).toBeUndefined();

    const settledInvoice = seedInvoice({ status: 'unpaid' });
    database().query(`INSERT INTO payments (id, invoice_id, account_id, reference, method, metadata, status, created_at)
      VALUES (?, ?, ?, 'NOWPAY-pending-2', 'crypto', ?, 'pending', ?)`)
      .run(crypto.randomUUID(), settledInvoice.invoiceId, customerId, JSON.stringify({
        gateway: 'nowpayments', priceAmount: 2, priceCurrency: 'usd', amountVnd: 49_000,
      }), Date.now());
    const finished = payments.processNowPaymentsWebhook({
      payment_id: 9004, payment_status: 'finished', order_id: settledInvoice.invoiceId,
      price_amount: 2, price_currency: 'usd', pay_amount: 2, actually_paid: 2, pay_currency: 'usdttrc20',
    });
    expect(finished.settled).toBe(true);
    const refunded = payments.processNowPaymentsWebhook({
      payment_id: 9004, payment_status: 'refunded', order_id: settledInvoice.invoiceId,
      pay_amount: 2, actually_paid: 2, pay_currency: 'usdttrc20',
    });
    expect(refunded.reconciliationHoldId).toBeTruthy();
    expect(holdByReason('crypto_refunded_after_settle')?.amount).toBe(49_000);
  });

  test('card callbacks contradicting a terminal state and unknown requests queue', () => {
    const db = database();
    cardTopup.ensureCardTopupSchema(db);
    const creditedId = crypto.randomUUID();
    const rejectedId = crypto.randomUUID();
    const insert = db.query(`INSERT INTO card_topups
      (id, account_id, card_type, denomination_vnd, credit_bps, credit_vnd, credited_vnd,
       serial_hash, pin_hash, status, created_at, updated_at)
      VALUES (?, ?, 'viettel', 100000, 8200, 82000, ?, ?, ?, ?, ?, ?)`);
    insert.run(creditedId, customerId, 82_000, 'h1', 'h2', 'credited', Date.now(), Date.now());
    insert.run(rejectedId, customerId, null, 'h3', 'h4', 'rejected', Date.now(), Date.now());

    const clawback = cardTopup.processCardCallback({ request_id: creditedId, status: 3, amount: 100_000, trans_id: 'TX1' });
    expect(clawback.applied).toBe(false);
    expect(clawback.reconciliationHoldId).toBeTruthy();
    expect(holdByReason('card_credited_then_rejected')?.amount).toBe(82_000);
    expect(balance()).toBe(10_000);

    const lateSuccess = cardTopup.processCardCallback({ request_id: rejectedId, status: 1, amount: 100_000, trans_id: 'TX2' });
    expect(lateSuccess.reconciliationHoldId).toBeTruthy();
    expect(holdByReason('card_rejected_then_credited')).toBeTruthy();

    const unknown = cardTopup.processCardCallback({
      request_id: crypto.randomUUID(), status: 1, amount: 50_000, trans_id: 'TX3',
    });
    expect(unknown.status).toBe(404);
    expect(unknown.reconciliationHoldId).toBeTruthy();
    expect(holdByReason('card_unknown_request')?.amount).toBe(50_000);
    // Stored card hold payloads never carry serial/PIN-shaped fields.
    for (const hold of holds().filter((row) => row.provider === 'card')) {
      expect(hold.payload).not.toContain('pin');
      expect(hold.payload).not.toContain('serial');
    }
  });

  test('admin labels and copy truth cover the new holds VI+EN', () => {
    const adminVi = read('src/lib/locales/admin-vi.ts');
    const adminEn = read('src/lib/locales/admin-en.ts');
    for (const reason of ['paypal_dispute_created', 'paypal_capture_reversed',
      'crypto_partially_paid', 'crypto_refunded_after_settle',
      'card_credited_then_rejected', 'card_unknown_request']) {
      expect(adminVi).toContain(`${reason}:`);
      expect(adminEn).toContain(`${reason}:`);
    }
    expect(read('src/lib/locales/vi.ts'))
      .toContain('được ghi vào hàng đối soát để admin xem thủ công');
    expect(read('src/lib/locales/en.ts'))
      .toContain('recorded in the admin reconciliation queue for manual review');
    const queue = read('src/components/AdminActionQueue.astro');
    expect(queue).toContain('NOWPayments (crypto)');
    expect(queue).toContain('Invoice refunds stay blocked');
  });
});
