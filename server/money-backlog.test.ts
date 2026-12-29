import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Money backlog đợt 21: A1-A5 + B1-B5 regression tests. */
const dir = mkdtempSync(join(tmpdir(), 'micahost-money-backlog-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const payments = await import('./payments');
const card = await import('./card-topup');
const locationStock = await import('./location-stock');
const envValidation = await import('./env-validation');
const db = accounts.database();
const location = shop.listLocations()[0];
const DAY = 86_400_000;
let adminId = 0;
let customerId = 0;
let seq = 0;

const balance = () => db.query<{ balance: number }, [number]>(
  'SELECT balance FROM accounts WHERE id = ?').get(customerId)!.balance;
const setBalance = (amount: number) => {
  db.query('UPDATE accounts SET balance = ? WHERE id = ?').run(amount, customerId);
};

beforeAll(() => {
  for (const [id, price] of [['mb-plan', 200_000], ['mb-old', 100_000], ['mb-c', 400_000]] as const) {
    db.query(`INSERT OR IGNORE INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
      VALUES (?, 'hosting', 'web', ?, '2 vCPU', '4 GB', '40 GB', 'money backlog', ?, ?, 1, 0, ?)`)
      .run(id, id, price, JSON.stringify([location]), Date.now());
  }
  adminId = Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES ('admin-mb@test.local', 'test', 'admin', 0)",
  ).run().lastInsertRowid);
  customerId = Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES ('cust-mb@test.local', 'test', 'customer', 0)",
  ).run().lastInsertRowid);
  // Webhook/callback gates require enabled gateways (kill-switch fix).
  payments.saveCryptoSettings({ enabled: true, mode: 'both' });
  card.saveCardTopupSettings({ enabled: true, mode: 'mock', base_url: '', partner_id: '' }, adminId);
});
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

function seedOrderService(opts: {
  monthlyPrice?: number; productId?: string; expiresInDays?: number;
  couponCode?: string; orderStatus?: string;
} = {}) {
  seq += 1;
  const orderId = randomUUID();
  const serviceId = randomUUID();
  const now = Date.now();
  const monthlyPrice = opts.monthlyPrice ?? 200_000;
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, coupon_code, created_at)
    VALUES (?, ?, ?, 'MB svc', 'hosting', 'web', ?, '2 vCPU', '4 GB', '40 GB', 1, ?, ?, ?, ?, ?)`)
    .run(orderId, customerId, opts.productId ?? 'mb-plan', location, monthlyPrice,
      monthlyPrice, opts.orderStatus ?? 'active', opts.couponCode ?? null, now);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at)
    VALUES (?, ?, ?, 'MB svc', 'hosting', 'web', ?, '2 vCPU', '4 GB', '40 GB', 'active', ?, ?)`)
    .run(serviceId, orderId, customerId, location, now,
      now + (opts.expiresInDays ?? 30) * DAY);
  return { orderId, serviceId, now };
}

function seedInvoice(orderId: string, opts: {
  type?: string; amount: number; status?: string; paidAt?: number | null;
  periodStart?: number; periodEnd?: number; dueAt?: number;
  upgradeFromMonthly?: number; upgradeTargetMonthly?: number;
  upgradeFromProductId?: string; upgradeTargetProductId?: string;
}) {
  seq += 1;
  const id = randomUUID();
  const now = Date.now();
  const periodStart = opts.periodStart ?? now + seq * 1000;
  db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type,
      paid_at, due_at, period_start, period_end, term_months,
      upgrade_from_product_id, upgrade_from_product_name, upgrade_from_cpu, upgrade_from_ram,
      upgrade_from_disk, upgrade_from_monthly_price, upgrade_target_product_id,
      upgrade_target_monthly_price)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'MB old', '2 vCPU', '4 GB', '40 GB', ?, ?, ?)`)
    .run(id, orderId, customerId, `MB-${id.slice(0, 8)}`, opts.amount,
      opts.status ?? 'paid', opts.type ?? 'service',
      opts.paidAt === undefined ? now - DAY : opts.paidAt,
      opts.dueAt ?? now + DAY, periodStart,
      opts.periodEnd ?? periodStart + 30 * DAY,
      opts.upgradeFromProductId ?? 'mb-old', opts.upgradeFromMonthly ?? null,
      opts.upgradeTargetProductId ?? null, opts.upgradeTargetMonthly ?? null);
  return id;
}

function seedPartial(invoiceId: string, amount: number, provider = 'sepay') {
  db.query(`INSERT INTO gateway_payment_ledger
    (id, provider, external_id, invoice_id, account_id, amount_vnd, disposition, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'partial', ?)`)
    .run(randomUUID(), provider, `mb-partial-${randomUUID()}`, invoiceId,
      customerId, amount, Date.now());
}

const invoiceRow = (id: string) => db.query<{
  status: string; amount: number; diff_credited_amount: number;
}, [string]>('SELECT status, amount, diff_credited_amount FROM invoices WHERE id = ?').get(id)!;
const serviceExpiry = (serviceId: string) => db.query<{ expires_at: number }, [string]>(
  'SELECT expires_at FROM services WHERE id = ?').get(serviceId)!.expires_at;

/* ---------------- A1 diffCredit ---------------- */

test('A1: refund upgrade then refund renewal never exceeds what was paid', () => {
  setBalance(0);
  const { orderId, now } = seedOrderService();
  seedInvoice(orderId, { amount: 100_000, paidAt: now - 11 * DAY, periodStart: now - 11 * DAY });
  const upgradeId = seedInvoice(orderId, {
    type: 'upgrade', amount: 52_000, paidAt: now - 10 * DAY,
    periodStart: now - 10 * DAY, upgradeFromMonthly: 100_000,
    upgradeTargetMonthly: 200_000, upgradeTargetProductId: 'mb-plan',
  });
  const renewalId = seedInvoice(orderId, {
    amount: 200_000, paidAt: now - 9 * DAY,
    periodStart: now, periodEnd: now + 30 * DAY,
  });
  const first = shop.adminRefundInvoiceToWallet(upgradeId, adminId, 'hoàn nâng cấp A1', false);
  expect(first.diffCredit).toBeGreaterThan(99_000);
  expect(first.diffCredit).toBeLessThanOrEqual(100_000);
  expect(invoiceRow(renewalId).diff_credited_amount).toBe(first.diffCredit);
  const second = shop.adminRefundInvoiceToWallet(renewalId, adminId, 'hoàn gia hạn A1', false);
  expect(second.amount).toBe(200_000 - first.diffCredit);
  // 52k upgrade + 200k renewal paid; total returned is exactly that.
  expect(balance()).toBe(252_000);
});

test('A1: two upgrades A->B->C refunded in reverse diff-credit 75% of renewal', () => {
  setBalance(0);
  const { orderId, now } = seedOrderService({ monthlyPrice: 400_000, productId: 'mb-c' });
  const upgradeAB = seedInvoice(orderId, {
    type: 'upgrade', amount: 40_000, paidAt: now - 10 * DAY,
    periodStart: now - 10 * DAY, upgradeFromMonthly: 100_000,
    upgradeTargetMonthly: 200_000, upgradeFromProductId: 'mb-old',
    upgradeTargetProductId: 'mb-plan',
  });
  const upgradeBC = seedInvoice(orderId, {
    type: 'upgrade', amount: 80_000, paidAt: now - 9 * DAY,
    periodStart: now - 9 * DAY, upgradeFromMonthly: 200_000,
    upgradeTargetMonthly: 400_000, upgradeFromProductId: 'mb-plan',
    upgradeTargetProductId: 'mb-c',
  });
  const renewalId = seedInvoice(orderId, {
    amount: 400_000, paidAt: now - 8 * DAY,
    periodStart: now, periodEnd: now + 30 * DAY,
  });
  const first = shop.adminRefundInvoiceToWallet(upgradeBC, adminId, 'hoàn B lên C', false);
  const second = shop.adminRefundInvoiceToWallet(upgradeAB, adminId, 'hoàn A lên B', false);
  const totalDiff = first.diffCredit + second.diffCredit;
  expect(totalDiff).toBeGreaterThan(295_000);
  expect(totalDiff).toBeLessThanOrEqual(300_000); // 75% of the 400k renewal
  expect(invoiceRow(renewalId).diff_credited_amount).toBe(totalDiff);
});

/* ---------------- A2 partial covered ---------------- */

test('A2: downgrade-reprice below a partial settles, overpay to wallet, term extends', () => {
  setBalance(0);
  const { orderId, serviceId, now } = seedOrderService();
  const expiryBefore = serviceExpiry(serviceId);
  const upgradeId = seedInvoice(orderId, {
    type: 'upgrade', amount: 52_000, paidAt: now - 10 * DAY,
    periodStart: now - 10 * DAY, upgradeFromMonthly: 100_000,
    upgradeTargetMonthly: 200_000, upgradeTargetProductId: 'mb-plan',
  });
  const renewalId = seedInvoice(orderId, {
    amount: 200_000, status: 'unpaid', paidAt: null,
    periodStart: now + 30 * DAY, periodEnd: now + 60 * DAY,
  });
  seedPartial(renewalId, 150_000);
  shop.adminRefundInvoiceToWallet(upgradeId, adminId, 'hoàn nâng cấp A2', false);
  expect(invoiceRow(renewalId)).toMatchObject({ status: 'paid', amount: 100_000 });
  expect(balance()).toBe(52_000 + 50_000); // refund + overpay
  expect(serviceExpiry(serviceId)).toBeGreaterThan(expiryBefore + 25 * DAY);
});

test('A2: reopened renewal covered by an old partial settles in place', () => {
  setBalance(0);
  db.query("UPDATE services SET status = 'terminated'").run();
  const { orderId, serviceId, now } = seedOrderService({
    monthlyPrice: 100_000, productId: 'mb-old', expiresInDays: 5,
  });
  const expiryBefore = serviceExpiry(serviceId);
  const invoiceId = seedInvoice(orderId, {
    amount: 200_000, status: 'cancelled', paidAt: null,
    periodStart: expiryBefore, periodEnd: expiryBefore + 30 * DAY,
  });
  seedPartial(invoiceId, 150_000);
  shop.issueRenewalInvoices(now, 7);
  expect(invoiceRow(invoiceId)).toMatchObject({ status: 'paid', amount: 100_000 });
  expect(balance()).toBe(50_000);
  expect(serviceExpiry(serviceId)).toBeGreaterThan(expiryBefore + 25 * DAY);
});

test('A2: sweep settles an unpaid invoice whose partials cover it', () => {
  setBalance(0);
  const { orderId, serviceId, now } = seedOrderService({ monthlyPrice: 100_000, productId: 'mb-old' });
  const expiryBefore = serviceExpiry(serviceId);
  const invoiceId = seedInvoice(orderId, {
    amount: 100_000, status: 'unpaid', paidAt: null,
    periodStart: now + 30 * DAY, periodEnd: now + 60 * DAY,
  });
  seedPartial(invoiceId, 150_000);
  shop.sweepStrandedPartialPayments(now);
  expect(invoiceRow(invoiceId).status).toBe('paid');
  expect(balance()).toBe(50_000);
  expect(serviceExpiry(serviceId)).toBeGreaterThan(expiryBefore + 25 * DAY);
});

/* ---------------- A3 coupon slot ---------------- */

test('A3: slot returns once when last open invoice is cancelled after refund', () => {
  setBalance(0);
  db.query(`INSERT INTO coupons (code, discount_type, discount_value, max_uses, used_count, created_at)
    VALUES ('MBONE', 'percent', 10, 1, 1, ?)`).run(Date.now());
  const { orderId, now } = seedOrderService({ couponCode: 'MBONE' });
  const paidId = seedInvoice(orderId, {
    amount: 100_000, paidAt: now - DAY, periodStart: now - DAY,
  });
  const openId = seedInvoice(orderId, {
    amount: 100_000, status: 'unpaid', paidAt: null,
    dueAt: now - 10 * DAY, periodStart: now + DAY, periodEnd: now + 31 * DAY,
  });
  const used = () => db.query<{ used_count: number }, []>(
    "SELECT used_count FROM coupons WHERE code = 'MBONE'").get()!.used_count;
  shop.adminRefundInvoiceToWallet(paidId, adminId, 'hoàn coupon A3', false);
  expect(used()).toBe(1); // open invoice still holds the slot
  shop.cancelStaleInvoices(now, 3);
  expect(invoiceRow(openId).status).toBe('cancelled');
  expect(used()).toBe(0); // last open invoice gone: slot returned
  // Reopen + refund again must not return the slot a second time.
  db.query("UPDATE invoices SET status = 'paid', paid_at = ?, refunded_at = NULL WHERE id = ?")
    .run(now, openId);
  shop.adminRefundInvoiceToWallet(openId, adminId, 'hoàn lại A3', false);
  expect(used()).toBe(0);
  const flag = db.query<{ coupon_slot_returned: number }, [string]>(
    'SELECT coupon_slot_returned FROM orders WHERE id = ?').get(orderId)!;
  expect(flag.coupon_slot_returned).toBe(1);
});

/* ---------------- A4 NOWPayments partial ---------------- */

function seedCryptoAttempt(invoiceId: string, ref: string, amountVnd = 100_000) {
  db.query(`INSERT INTO payments (id, invoice_id, account_id, reference, method, metadata, status, created_at)
    VALUES (?, ?, ?, ?, 'crypto', ?, 'pending', ?)`)
    .run(randomUUID(), invoiceId, customerId, `NOWPAY-${ref}`, JSON.stringify({
      gateway: 'nowpayments', providerInvoiceId: `P-${ref}`, attemptReference: ref,
      priceAmount: 4, priceCurrency: 'usd', amountVnd,
    }), Date.now());
}
const cryptoPayload = (invoiceId: string, ref: string, paymentId: number, status: string, actuallyPaid: number) => ({
  payment_id: paymentId, payment_status: status, invoice_id: `P-${ref}`,
  order_id: `${invoiceId}:${ref}`, price_amount: 4, price_currency: 'usd',
  pay_amount: 4, actually_paid: actuallyPaid, pay_currency: 'usdttrc20',
});

test('A4: partial 40% drops remaining to 60%, replay does not double, expired+cancel+sweep credits wallet', () => {
  setBalance(0);
  const { orderId, now } = seedOrderService({ monthlyPrice: 100_000, productId: 'mb-old' });
  const invoiceId = seedInvoice(orderId, {
    amount: 100_000, status: 'unpaid', paidAt: null,
    periodStart: now + 30 * DAY, periodEnd: now + 60 * DAY,
  });
  seedCryptoAttempt(invoiceId, 'A4A');
  const partial = payments.processNowPaymentsWebhook(
    cryptoPayload(invoiceId, 'A4A', 44001, 'partially_paid', 1.6));
  expect(partial.remainingAmount).toBe(60_000);
  expect(partial.receivedAmount).toBe(40_000);
  const replay = payments.processNowPaymentsWebhook(
    cryptoPayload(invoiceId, 'A4A', 44001, 'partially_paid', 1.6));
  expect(replay.remainingAmount).toBe(60_000);
  const ledger = db.query<{ n: number; total: number }, []>(
    "SELECT COUNT(*) AS n, COALESCE(SUM(amount_vnd),0) AS total FROM gateway_payment_ledger WHERE external_id = 'crypto-partial:44001'").get()!;
  expect(ledger).toEqual({ n: 1, total: 40_000 });
  // Invoice page remainder follows the ledger.
  expect(payments.invoiceRemainingVnd(shop.getAdminInvoiceById(invoiceId)!)).toBe(60_000);

  payments.processNowPaymentsWebhook(cryptoPayload(invoiceId, 'A4A', 44001, 'expired', 1.6));
  db.query("UPDATE invoices SET status = 'cancelled' WHERE id = ?").run(invoiceId);
  db.query("UPDATE payments SET status = 'rejected' WHERE invoice_id = ? AND status = 'pending'").run(invoiceId);
  shop.sweepStrandedPartialPayments(now);
  expect(balance()).toBe(40_000);
  const row = db.query<{ disposition: string }, []>(
    "SELECT disposition FROM gateway_payment_ledger WHERE external_id = 'crypto-partial:44001'").get()!;
  expect(row.disposition).toBe('credited_wallet');
  const pendingHolds = db.query<{ n: number }, []>(
    "SELECT COUNT(*) AS n FROM payment_reconciliation_holds WHERE status = 'pending' AND external_id IN ('crypto-partial:44001', 'crypto:44001')").get()!;
  expect(pendingHolds.n).toBe(0);
});

test('A4: partial then finished settles once with no overpay double-credit', () => {
  setBalance(0);
  const { orderId, now } = seedOrderService({ monthlyPrice: 100_000, productId: 'mb-old' });
  const invoiceId = seedInvoice(orderId, {
    amount: 100_000, status: 'unpaid', paidAt: null,
    periodStart: now + 30 * DAY, periodEnd: now + 60 * DAY,
  });
  seedCryptoAttempt(invoiceId, 'A4B');
  payments.processNowPaymentsWebhook(cryptoPayload(invoiceId, 'A4B', 44002, 'partially_paid', 1.6));
  const finished = payments.processNowPaymentsWebhook(
    cryptoPayload(invoiceId, 'A4B', 44002, 'finished', 4));
  expect(finished.settled).toBe(true);
  expect(invoiceRow(invoiceId).status).toBe('paid');
  expect(balance()).toBe(0); // partial not credited again as overpay
  const rows = db.query<{ external_id: string; amount_vnd: number; disposition: string }, [string]>(
    "SELECT external_id, amount_vnd, disposition FROM gateway_payment_ledger WHERE invoice_id = ? ORDER BY external_id").all(invoiceId);
  expect(rows).toEqual([
    { external_id: '44002', amount_vnd: 60_000, disposition: 'settled' },
    { external_id: 'crypto-partial:44002', amount_vnd: 40_000, disposition: 'settled' },
  ]);
  const replay = payments.processNowPaymentsWebhook(
    cryptoPayload(invoiceId, 'A4B', 44002, 'finished', 4));
  expect(replay.ignored).toBe('duplicate');
  expect(balance()).toBe(0);
});

test('A4: refunded reverses the partial so sweep cannot credit it', () => {
  setBalance(0);
  const { orderId, now } = seedOrderService({ monthlyPrice: 100_000, productId: 'mb-old' });
  const invoiceId = seedInvoice(orderId, {
    amount: 100_000, status: 'unpaid', paidAt: null,
    periodStart: now + 30 * DAY, periodEnd: now + 60 * DAY,
  });
  seedCryptoAttempt(invoiceId, 'A4C');
  payments.processNowPaymentsWebhook(cryptoPayload(invoiceId, 'A4C', 44003, 'partially_paid', 1.6));
  const refunded = payments.processNowPaymentsWebhook(
    cryptoPayload(invoiceId, 'A4C', 44003, 'refunded', 1.6));
  expect(refunded.reconciliationHoldId).toBeUndefined();
  expect(db.query<{ n: number }, []>(
    "SELECT COUNT(*) AS n FROM gateway_payment_ledger WHERE external_id = 'crypto-partial:44003'").get()!.n).toBe(0);
  db.query("UPDATE invoices SET status = 'cancelled' WHERE id = ?").run(invoiceId);
  shop.sweepStrandedPartialPayments(now);
  expect(balance()).toBe(0);
});

/* ---------------- A5 location stock ---------------- */

test('A5: corrupt location stock fails closed, absent entry stays unlimited', () => {
  const parse = locationStock.parseLocationStock;
  expect(parse('{"Loc": 5}')).toEqual({ Loc: 5 });
  expect(parse('{}')).toEqual({});
  expect(parse(null, ['Loc'])).toEqual({});
  expect(parse('{not json', ['Loc'])).toEqual({ Loc: 0 });
  expect(parse('[1,2]', ['Loc'])).toEqual({ Loc: 0 });
  expect(parse('"x"', ['Loc'])).toEqual({ Loc: 0 });
  for (const bad of [-1, 1.5, 'x', 100_001, true, null, {}, []]) {
    expect(parse({ Loc: bad })).toEqual({ Loc: 0 });
  }
  expect(parse({ Loc: '7' })).toEqual({ Loc: 7 });

  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, location_stock, updated_at)
    VALUES ('mb-corrupt-stock', 'hosting', 'web', 'Corrupt', '1 vCPU', '1 GB', '10 GB', '-', 10000, ?, 1, 0, ?, ?)`)
    .run(JSON.stringify([location]), JSON.stringify({ [location]: 'x' }), Date.now());
  expect(locationStock.locationRemaining(db, 'mb-corrupt-stock', [location], '{"bad json'))
    .toEqual({ [location]: 0 });
  expect(() => locationStock.assertLocationStock(db, 'mb-corrupt-stock', location))
    .toThrow('out of stock');
  expect(() => shop.saveCatalogProduct({
    id: 'mb-bad-stock', kind: 'hosting', panelType: 'web', name: 'Bad Stock',
    cpu: '1 vCPU', ram: '1 GB', disk: '10 GB', useCase: 'bad stock test',
    price: 10_000, enabled: false, selectedLocations: [location],
    locationStock: { [location]: 100_001 },
  })).toThrow('invalid location stock');
  expect(() => shop.saveCatalogProduct({
    id: 'mb-bad-stock', kind: 'hosting', panelType: 'web', name: 'Bad Stock',
    cpu: '1 vCPU', ram: '1 GB', disk: '10 GB', useCase: 'bad stock test',
    price: 10_000, enabled: false, selectedLocations: [location],
    locationStock: { [location]: 1.5 },
  })).toThrow('invalid location stock');
});

/* ---------------- B1 PayPal ---------------- */

test('B1: webhook verifies after disable/mode-switch/rotate; dispute holds; forged fails', async () => {
  setBalance(0);
  const { orderId, now } = seedOrderService({ monthlyPrice: 49_000, productId: 'mb-old' });
  const invoiceId = seedInvoice(orderId, {
    amount: 49_000, status: 'unpaid', paidAt: null,
    periodStart: now + 30 * DAY, periodEnd: now + 60 * DAY,
  });
  db.query(`INSERT INTO paypal_checkout_orders
    (paypal_order_id, invoice_id, account_id, invoice_amount, currency, amount_value, mode, status, created_at)
    VALUES ('PP-MB-1', ?, ?, 49000, 'USD', '2.00', 'sandbox', 'created', ?)`)
    .run(invoiceId, customerId, now);

  const save = (patch: Partial<ReturnType<typeof payments.getPaypalSettings>>) => payments.savePaypalSettings({
    enabled: true, mode: 'sandbox', client_id: 'client-1',
    client_secret: 'secret-1-value', webhook_id: 'webhook-1',
    currency: 'USD', fee_percent: 0, ...patch,
  });
  save({});
  save({ enabled: false }); // disable retains previous
  let previous = payments.getPreviousPaypalSettings();
  expect(previous).toMatchObject({ mode: 'sandbox', webhook_id: 'webhook-1' });
  const rawPrevious = db.query<{ value: string }, []>(
    "SELECT value FROM shop_settings WHERE key = 'paypal_settings_previous'").get()!.value;
  expect(rawPrevious).not.toContain('secret-1-value');

  const captureEvent = {
    event_type: 'PAYMENT.CAPTURE.COMPLETED',
    resource: {
      id: 'PP-MB-CAP-1', status: 'COMPLETED', custom_id: invoiceId,
      amount: { currency_code: 'USD', value: '2.00' },
      supplementary_data: { related_ids: { order_id: 'PP-MB-1' } },
    },
  };
  const headers = new Headers({
    'paypal-auth-algo': 'SHA256withRSA', 'paypal-cert-url': 'https://api.paypal.com/cert',
    'paypal-transmission-id': 'tx-1', 'paypal-transmission-sig': 'sig',
    'paypal-transmission-time': '2026-12-29T00:00:00Z',
  });
  const originalFetch = globalThis.fetch;
  let forged = false;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    if (String(url).includes('/v1/oauth2/token')) {
      return Response.json({ access_token: 'token' });
    }
    const body = JSON.parse(String(init.body)) as { webhook_id: string };
    const ok = !forged && ['webhook-1', 'webhook-2'].includes(body.webhook_id);
    return Response.json({ verification_status: ok ? 'SUCCESS' : 'FAILURE' });
  }) as typeof fetch;
  try {
    // Disabled: verification still succeeds under the retained config.
    expect(await payments.verifyPaypalWebhookSignature(
      headers, JSON.stringify(captureEvent))).toBe(true);
    // Rotate to live + new webhook: old sandbox capture still settles.
    save({
      enabled: true, mode: 'live', client_id: 'client-2',
      client_secret: 'secret-2-value', webhook_id: 'webhook-2',
    });
    previous = payments.getPreviousPaypalSettings();
    expect(previous).toMatchObject({ mode: 'sandbox', webhook_id: 'webhook-1' });
    expect(await payments.verifyPaypalWebhookSignature(
      headers, JSON.stringify(captureEvent))).toBe(true);
    const settled = payments.processPaypalWebhook(captureEvent);
    expect(settled.settled).toBe(true);
    expect(invoiceRow(invoiceId).status).toBe('paid');

    // Disable again; a dispute for that capture still verifies + holds.
    save({
      enabled: false, mode: 'live', client_id: 'client-2',
      client_secret: 'secret-2-value', webhook_id: 'webhook-2',
    });
    const dispute = {
      event_type: 'CUSTOMER.DISPUTE.CREATED',
      resource: {
        dispute_id: 'PP-MB-D-1', status: 'OPEN',
        disputed_transactions: [{
          seller_transaction_id: 'PP-MB-CAP-1',
          amount: { currency_code: 'USD', value: '2.00' },
        }],
      },
    };
    expect(await payments.verifyPaypalWebhookSignature(
      headers, JSON.stringify(dispute))).toBe(true);
    const held = payments.processPaypalWebhook(dispute);
    expect(held.reconciliationHoldId).toBeTruthy();

    // Forged signature: no candidate verifies, no new hold.
    forged = true;
    const holdsBefore = db.query<{ n: number }, []>(
      "SELECT COUNT(*) AS n FROM payment_reconciliation_holds WHERE provider = 'paypal'").get()!.n;
    expect(await payments.verifyPaypalWebhookSignature(
      headers, JSON.stringify(captureEvent))).toBe(false);
    expect(db.query<{ n: number }, []>(
      "SELECT COUNT(*) AS n FROM payment_reconciliation_holds WHERE provider = 'paypal'").get()!.n)
      .toBe(holdsBefore);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/* ---------------- B2 card unknown callback ---------------- */

test('B2: unknown credited/wrong_amount callbacks hold once, even malformed', () => {
  const holdsFor = (externalId: string) => db.query<{
    amount: number; payload: string;
  }, [string]>(
    "SELECT amount, payload FROM payment_reconciliation_holds WHERE provider = 'card' AND external_id = ? AND status = 'pending'",
  ).all(externalId);

  const unknownId = randomUUID();
  const first = card.processCardCallback({ request_id: unknownId, status: 1 });
  expect(first.status).toBe(404);
  expect(first.reconciliationHoldId).toBeTruthy();
  const replay = card.processCardCallback({ request_id: unknownId, status: 1 });
  expect(replay.reconciliationHoldId).toBe(first.reconciliationHoldId);
  const holds = holdsFor(`card-unknown:${unknownId}`);
  expect(holds.length).toBe(1);
  expect(holds[0].amount).toBe(1);
  expect(JSON.parse(holds[0].payload).amount).toBeNull();

  const wrongAmountId = randomUUID();
  const wrong = card.processCardCallback(
    { request_id: wrongAmountId, status: 2, amount: 'not-a-number' as never });
  expect(wrong.reconciliationHoldId).toBeTruthy();
  expect(holdsFor(`card-unknown:${wrongAmountId}`)[0].amount).toBe(1);

  const malformed = card.processCardCallback(
    { request_id: 'not-a-uuid!!', status: 1, amount: 50_000 });
  expect(malformed.status).toBe(400);
  expect(malformed.reconciliationHoldId).toBeTruthy();
  const malformedReplay = card.processCardCallback(
    { request_id: 'not-a-uuid!!', status: 1, amount: 50_000 });
  expect(malformedReplay.reconciliationHoldId).toBe(malformed.reconciliationHoldId);
  const malformedHolds = db.query<{ n: number }, []>(
    "SELECT COUNT(*) AS n FROM payment_reconciliation_holds WHERE provider = 'card' AND external_id LIKE 'card-unknown:hash:%' AND status = 'pending'").get()!;
  expect(malformedHolds.n).toBe(1);
});

/* ---------------- B3 card secret ---------------- */

test('B3: weak card callback secret fails closed at save/resolve/verify/env', () => {
  const strong = 'strong-callback-secret-9f2c7a';
  const settings = {
    enabled: true, mode: 'http' as const, base_url: 'https://gw.example.test',
    partner_id: 'p', api_key: 'k', callback_secret: strong,
  };
  const body = JSON.stringify({ request_id: 'x', status: 1 });
  const sign = (secret: string) => createHmac('sha256', secret).update(body).digest('hex');
  // Weak env overriding strong settings.
  expect(card.verifyCardCallbackSignature(
    body, sign('abc'), { MICAHOST_CARD_CALLBACK_SECRET: 'abc' }, settings)).toBe(false);
  expect(card.verifyCardCallbackSignature(
    body, sign('a'.repeat(16)), {}, { ...settings, callback_secret: 'a'.repeat(16) })).toBe(false);
  expect(card.verifyCardCallbackSignature(body, sign(strong), {}, settings)).toBe(true);
  expect(card.resolveCardProviderConfig(
    { MICAHOST_CARD_CALLBACK_SECRET: 'abc' }, settings)).toBeNull();
  expect(card.resolveCardProviderConfig({}, settings)?.kind).toBe('http');

  const prevEnvSecret = process.env.MICAHOST_CARD_CALLBACK_SECRET;
  delete process.env.MICAHOST_CARD_CALLBACK_SECRET;
  try {
    expect(() => card.saveCardTopupSettings({
      enabled: true, mode: 'http', base_url: 'https://gw.example.test',
      partner_id: 'partner-1', api_key: 'super-secret-api-key',
      callback_secret: 'a'.repeat(16),
    }, adminId)).toThrow(/callback secret/i);
  } finally {
    if (prevEnvSecret === undefined) delete process.env.MICAHOST_CARD_CALLBACK_SECRET;
    else process.env.MICAHOST_CARD_CALLBACK_SECRET = prevEnvSecret;
    card.saveCardTopupSettings({ enabled: false, mode: 'mock', base_url: '', partner_id: '' }, adminId);
  }

  const prodBase = {
    NODE_ENV: 'production', MICAHOST_ORIGIN: 'https://example.com',
    MICAHOST_CONFIG_ENCRYPTION_KEY: '9f2c7a41b8e05d63a1f94c72e08b5d369a41f07c2e85b693d14a7f05c8e2b961',
  };
  for (const weak of ['abc', 'a'.repeat(16)]) {
    const result = envValidation.validateProductionEnv({
      ...prodBase, MICAHOST_CARD_CALLBACK_SECRET: weak,
    });
    expect(result.errors.some((e) => e.includes('MICAHOST_CARD_CALLBACK_SECRET'))).toBe(true);
  }
  const ok = envValidation.validateProductionEnv({
    ...prodBase, MICAHOST_CARD_CALLBACK_SECRET: strong,
  });
  expect(ok.errors.some((e) => e.includes('MICAHOST_CARD_CALLBACK_SECRET'))).toBe(false);
});

/* ---------------- B4 pepper ---------------- */

test('B4: env pepper change/removal and missing DB pepper row fail closed', async () => {
  card.resetCardTopupRateLimits();
  const mock = new card.MockCardProvider();
  const pepperA = 'env-pepper-alpha-0123456789abcdef0123';
  const pepperB = 'env-pepper-beta-0123456789abcdef01234';
  let keySeq = 0;
  const key = () => `mb-pepper-key-${++keySeq}-abcdef`;
  const submit = (serial: string, env?: Record<string, string>) => card.submitCardTopup(
    customerId,
    { cardType: 'viettel', denominationVnd: 10_000, serial, pin: '121212121234' },
    { idempotencyKey: key(), provider: mock, env },
  );
  try {
    const first = await submit('SERMBPEP01', { MICAHOST_CARD_HASH_PEPPER: pepperA });
    expect(first.status).toBe('credited');
    await expect(submit('SERMBPEP02', { MICAHOST_CARD_HASH_PEPPER: pepperB }))
      .rejects.toThrow('pepper changed');
    await expect(submit('SERMBPEP03', {}))
      .rejects.toThrow('pepper changed');
    await expect(submit('SERMBPEP04', { MICAHOST_CARD_HASH_PEPPER: 'short' }))
      .rejects.toThrow('pepper changed');
    // Original pepper still works.
    const again = await submit('SERMBPEP05', { MICAHOST_CARD_HASH_PEPPER: pepperA });
    expect(again.status).toBe('credited');
  } finally {
    // Operator restores state for the remaining tests.
    db.query("DELETE FROM shop_settings WHERE key = 'card_hash_pepper_env_fingerprint_v1'").run();
  }

  // Missing DB pepper row with existing card data: no auto-regenerate.
  const pepperRow = db.query<{ value: string }, []>(
    "SELECT value FROM shop_settings WHERE key = 'card_hash_pepper_v1'").get();
  expect(pepperRow).toBeTruthy();
  db.query("DELETE FROM shop_settings WHERE key = 'card_hash_pepper_v1'").run();
  try {
    await expect(submit('SERMBPEP06', {}))
      .rejects.toThrow('pepper unavailable');
  } finally {
    db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES ('card_hash_pepper_v1', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(pepperRow!.value, Date.now());
  }
  const restored = await submit('SERMBPEP07', {});
  expect(restored.status).toBe('credited');
});

/* ---------------- B5 money guard triggers ---------------- */

test('B5: money guard triggers reject violating inserts/updates, allow valid rows', () => {
  const { orderId, now } = seedOrderService();
  const invoiceId = seedInvoice(orderId, { amount: 10_000, periodStart: now + 90 * DAY });
  const throws = (fn: () => unknown) => expect(fn).toThrow(/money guard|CHECK/);

  throws(() => db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES ('neg-mb@test.local', 't', 'customer', -1)").run());
  throws(() => db.query('UPDATE accounts SET balance = -5 WHERE id = ?').run(customerId));
  throws(() => seedInvoice(orderId, { amount: -1, periodStart: now + 91 * DAY }));
  throws(() => db.query('UPDATE invoices SET amount = -1 WHERE id = ?').run(invoiceId));
  expect(invoiceRow(invoiceId).amount).toBe(10_000);

  throws(() => db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'mb-plan', 'x', 'hosting', 'web', ?, '1', '1', '1', 1, -1, 100, 'active', ?)`)
    .run(randomUUID(), customerId, location, now));
  throws(() => db.query('UPDATE orders SET amount = -1 WHERE id = ?').run(orderId));
  throws(() => db.query('UPDATE orders SET monthly_price = -1 WHERE id = ?').run(orderId));

  const walletTx = (amount: number, balanceAfter: number) => db.query(`INSERT INTO wallet_transactions
    (id, account_id, type, amount, balance_after, reference_type, reference_id, note, created_at)
    VALUES (?, ?, 'topup', ?, ?, 'invoice', ?, 'mb', ?)`)
    .run(randomUUID(), customerId, amount, balanceAfter, invoiceId, now);
  throws(() => walletTx(0, 100));
  throws(() => walletTx(100, -1));
  walletTx(100, 100); // valid

  const ledger = (amount: number, disposition: string) => db.query(`INSERT INTO gateway_payment_ledger
    (id, provider, external_id, invoice_id, account_id, amount_vnd, disposition, created_at)
    VALUES (?, 'sepay', ?, ?, ?, ?, ?, ?)`)
    .run(randomUUID(), `mb-guard-${randomUUID()}`, invoiceId, customerId, amount, disposition, now);
  throws(() => ledger(0, 'partial'));
  throws(() => ledger(-100, 'partial'));
  throws(() => ledger(100, 'bogus'));
  ledger(100, 'partial'); // valid
  throws(() => db.query(
    "UPDATE gateway_payment_ledger SET disposition = 'bogus' WHERE invoice_id = ? AND disposition = 'partial'").run(invoiceId));

  throws(() => db.query(`INSERT INTO coupons (code, discount_type, discount_value, created_at)
    VALUES ('MBP101', 'percent', 101, ?)`).run(now));
  db.query(`INSERT INTO coupons (code, discount_type, discount_value, created_at)
    VALUES ('MBP100', 'percent', 100, ?)`).run(now);
  db.query(`INSERT INTO coupons (code, discount_type, discount_value, created_at)
    VALUES ('MBF101', 'fixed', 101000, ?)`).run(now);
  throws(() => db.query("UPDATE coupons SET discount_value = 101 WHERE code = 'MBP100'").run());
});
