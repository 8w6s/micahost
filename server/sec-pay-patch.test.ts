import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { createHmac } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Sec-pay patch cluster: gateway kill-switches on webhook verify/process,
   cleared credentials must not resurrect from env (NOWPayments/PayPal/
   SePay), session/guest QR from the invoice payment snapshot, and SePay
   account rotation re-snapshotting unpaid invoices. */

const dbPath = join(tmpdir(), `micahost-secpay-${crypto.randomUUID()}.sqlite`);
const ENV_KEYS = [
  'MICAHOST_DB', 'NOWPAYMENTS_API_KEY', 'NOWPAYMENTS_IPN_SECRET',
  'PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET', 'PAYPAL_WEBHOOK_ID',
  'SEPAY_WEBHOOK_TOKEN', 'SEPAY_BANK_CODE', 'SEPAY_ACCOUNT_NUMBER',
  'SEPAY_ACCOUNT_NAME', 'MICAHOST_CARD_ENABLED', 'MICAHOST_CARD_CALLBACK_SECRET',
] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let payments: typeof import('./payments');
let shop: typeof import('./shop');
let card: typeof import('./card-topup');
let customerId: number;
let adminId: number;
let seq = 0;

const SEPAY_TOKEN = 'sepay-token-0123456789-abcdefghijklm';

function seedInvoice(opts: {
  amount?: number; status?: string; productId?: string; productName?: string;
} = {}) {
  seq += 1;
  const orderId = crypto.randomUUID();
  const invoiceId = crypto.randomUUID();
  const now = Date.now();
  const number = `MICA-20261230-${String(seq).padStart(6, '0')}`;
  database().query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, ?, 'hosting', 'game', 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', 1, 49000, ?, 'active', ?)`)
    .run(orderId, customerId, opts.productId ?? 'secpay-product',
      opts.productName ?? 'Minecraft 2GB', opts.amount ?? 49_000, now);
  database().query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end)
    VALUES (?, ?, ?, ?, ?, ?, 'service', 1, ?, ?, ?)`)
    .run(invoiceId, orderId, customerId, number, opts.amount ?? 49_000,
      opts.status ?? 'unpaid', now + 86_400_000, now, now + 30 * 86_400_000);
  return { invoiceId, number };
}

function seedSnapshot(invoiceId: string, snap: {
  manualBankName?: string; manualBankBin?: string; manualAccount?: string;
  sepayEnabled?: boolean; sepayBankCode?: string; sepayBankName?: string;
  sepayAccount?: string; sepayPrefix?: string;
}) {
  database().query(`INSERT INTO invoice_payment_details
    (invoice_id, bank_name, bank_bin, account_number, account_name, note,
     sepay_snapshot_version, sepay_enabled, sepay_bank_code, sepay_bank_name,
     sepay_account_number, sepay_account_name, sepay_memo_prefix)
    VALUES (?, ?, ?, ?, 'MICA HOST', '', 1, ?, ?, ?, ?, 'MICA HOST', ?)`)
    .run(invoiceId, snap.manualBankName ?? '', snap.manualBankBin ?? '',
      snap.manualAccount ?? '', snap.sepayEnabled ? 1 : 0,
      snap.sepayBankCode ?? '', snap.sepayBankName ?? '',
      snap.sepayAccount ?? '', snap.sepayPrefix ?? 'MH');
}

function snapshotOf(invoiceId: string) {
  return database().query<Record<string, unknown>, [string]>(
    'SELECT * FROM invoice_payment_details WHERE invoice_id = ?').get(invoiceId)!;
}

function storedSetting(key: string) {
  const row = database().query<{ value: string }, [string]>(
    'SELECT value FROM shop_settings WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) as Record<string, unknown> : null;
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  shop = await import('./shop');
  payments = await import('./payments');
  card = await import('./card-topup');
  const db = database();
  customerId = Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES ('secpay@example.test', 'test', 'customer', 0)",
  ).run().lastInsertRowid);
  adminId = Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES ('secpay-admin@example.test', 'test', 'admin', 0)",
  ).run().lastInsertRowid);
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('secpay-product', 'hosting', 'game', 'Minecraft 2GB', '1 vCPU', '2 GB', '10 GB', '-', 49000, '["Singapore, SG"]', 1, 0, 0)`).run();
  db.query(`INSERT OR IGNORE INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES (?, 'hosting', 'vps', 'DEMO VPS', '1 vCPU', '2 GB', '10 GB', '-', 49000, '["Singapore, SG"]', 0, 0, 0)`).run(shop.demoProductId);
  card.ensureCardTopupSchema(db);
});
afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  for (const key of ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

describe('sec-pay patch cluster', () => {
  test('(1) NOWPayments verify/process honor disabled + direct; cleared credentials do not resurrect env', () => {
    process.env.NOWPAYMENTS_API_KEY = 'env-nowpay-api-key';
    process.env.NOWPAYMENTS_IPN_SECRET = 'env-nowpay-ipn-secret';
    payments.saveCryptoSettings({
      enabled: true, mode: 'both', nowpayments_api_key: '', nowpayments_ipn_secret: '',
    });
    expect(payments.getCryptoSettings().nowpayments_api_key).toBe('');
    expect(payments.getCryptoSettings().nowpayments_ipn_secret).toBe('');
    expect(storedSetting('crypto_settings')?.nowpayments_api_key).toBeNull();
    expect(storedSetting('crypto_settings')?.nowpayments_ipn_secret).toBeNull();
    // Later saves that omit or mask the fields keep the clear.
    payments.saveCryptoSettings({ enabled: true, mode: 'both' });
    expect(payments.getCryptoSettings().nowpayments_ipn_secret).toBe('');
    payments.saveCryptoSettings({
      enabled: true, mode: 'both',
      nowpayments_api_key: '••••••••', nowpayments_ipn_secret: '••••••••',
    });
    expect(payments.getCryptoSettings().nowpayments_api_key).toBe('');

    payments.saveCryptoSettings({
      enabled: true, mode: 'both',
      nowpayments_api_key: 'real-api-key', nowpayments_ipn_secret: 'real-ipn-secret',
    });
    const body = JSON.stringify({ payment_id: 1, payment_status: 'finished' });
    const sig = createHmac('sha512', 'real-ipn-secret')
      .update(JSON.stringify({ payment_id: 1, payment_status: 'finished' })).digest('hex');
    expect(payments.verifyNowPaymentsSignature(body, sig)).toBe(true);

    const { invoiceId } = seedInvoice();
    const payload = {
      payment_id: 424242, payment_status: 'finished', order_id: invoiceId,
      price_amount: 2, price_currency: 'usd', pay_amount: 1, actually_paid: 1,
    };
    payments.saveCryptoSettings({ enabled: false, mode: 'both' });
    expect(payments.verifyNowPaymentsSignature(body, sig)).toBe(false);
    expect(payments.processNowPaymentsWebhook(payload))
      .toMatchObject({ ok: false, status: 503, ignored: 'nowpayments_disabled' });

    payments.saveCryptoSettings({ enabled: true, mode: 'direct' });
    expect(payments.verifyNowPaymentsSignature(body, sig)).toBe(false);
    expect(payments.processNowPaymentsWebhook(payload).status).toBe(503);
    expect(shop.getAdminInvoiceById(invoiceId)?.status).toBe('unpaid');

    payments.saveCryptoSettings({ enabled: true, mode: 'both' });
    expect(payments.verifyNowPaymentsSignature(body, sig)).toBe(true);
    delete process.env.NOWPAYMENTS_API_KEY;
    delete process.env.NOWPAYMENTS_IPN_SECRET;
  });

  test('(2) card callback honors kill-switch/disabled and rejects weak secret', () => {
    const secret = 'card-callback-secret-0123456789';
    const settings = {
      enabled: true, mode: 'http' as const, base_url: 'https://gw.example.test',
      partner_id: 'p', api_key: 'k', callback_secret: secret,
    };
    const body = JSON.stringify({ request_id: 'x', status: 1 });
    const sig = createHmac('sha256', secret).update(body).digest('hex');
    expect(card.verifyCardCallbackSignature(body, sig, {}, settings)).toBe(true);
    // Kill-switch env and disabled settings both refuse a valid signature.
    expect(card.verifyCardCallbackSignature(body, sig,
      { MICAHOST_CARD_ENABLED: '0' }, settings)).toBe(false);
    expect(card.verifyCardCallbackSignature(body, sig, {},
      { ...settings, enabled: false })).toBe(false);
    // Weak secret (settings or env override) never verifies, even signed right.
    const weakSig = createHmac('sha256', 'short').update(body).digest('hex');
    expect(card.verifyCardCallbackSignature(body, weakSig, {},
      { ...settings, callback_secret: 'short' })).toBe(false);
    expect(card.verifyCardCallbackSignature(body, weakSig,
      { MICAHOST_CARD_CALLBACK_SECRET: 'short' }, settings)).toBe(false);

    const topupId = crypto.randomUUID();
    database().query(`INSERT INTO card_topups
      (id, account_id, card_type, denomination_vnd, credit_bps, credit_vnd,
       serial_hash, pin_hash, status, created_at, updated_at)
      VALUES (?, ?, 'viettel', 100000, 8200, 82000, 'sh1', 'ph1', 'pending', ?, ?)`)
      .run(topupId, customerId, Date.now(), Date.now());
    const killed = card.processCardCallback(
      { request_id: topupId, status: 1, amount: 100_000, trans_id: 'tx-kill' },
      { MICAHOST_CARD_ENABLED: '0' }, settings);
    expect(killed).toMatchObject({ ok: false, status: 503 });
    expect(card.getCardTopup(topupId)?.status).toBe('pending');
    const disabled = card.processCardCallback(
      { request_id: topupId, status: 1, amount: 100_000, trans_id: 'tx-kill' },
      {}, { ...settings, enabled: false, mode: 'mock' });
    expect(disabled.status).toBe(503);
    expect(card.getCardTopup(topupId)?.status).toBe('pending');
    // Re-enabled: the same callback credits exactly once.
    const applied = card.processCardCallback(
      { request_id: topupId, status: 1, amount: 100_000, trans_id: 'tx-kill' },
      {}, settings);
    expect(applied).toMatchObject({ ok: true, applied: true, topupStatus: 'credited' });
  });

  test('(3) PayPal + SePay cleared credentials do not resurrect env', () => {
    process.env.PAYPAL_CLIENT_ID = 'env-paypal-client';
    process.env.PAYPAL_CLIENT_SECRET = 'env-paypal-secret';
    process.env.PAYPAL_WEBHOOK_ID = 'env-paypal-webhook';
    payments.savePaypalSettings({
      enabled: false, client_id: '', client_secret: '', webhook_id: '',
    });
    expect(payments.getPaypalSettings()).toMatchObject({
      client_id: '', client_secret: '', webhook_id: '',
    });
    expect(storedSetting('paypal_settings')?.client_id).toBeNull();
    expect(storedSetting('paypal_settings')?.client_secret).toBeNull();
    expect(storedSetting('paypal_settings')?.webhook_id).toBeNull();
    payments.savePaypalSettings({ enabled: false });
    expect(payments.getPaypalSettings().client_secret).toBe('');
    payments.savePaypalSettings({ enabled: false, client_secret: '••••••••' });
    expect(payments.getPaypalSettings().client_id).toBe('');
    // Checkout availability must not resurrect cleared gateway credentials.
    payments.saveCryptoSettings({
      enabled: true, mode: 'both', nowpayments_api_key: '', nowpayments_ipn_secret: '',
    });
    process.env.NOWPAYMENTS_API_KEY = 'env-nowpay-api-key';
    process.env.NOWPAYMENTS_IPN_SECRET = 'env-nowpay-ipn-secret';
    process.env.SEPAY_WEBHOOK_TOKEN = SEPAY_TOKEN;
    expect(shop.isCheckoutAvailable()).toBe(false);

    // SePay: explicit clear, then ordinary keep saves must preserve it.
    payments.saveSepaySettings({
      enabled: false, bank_code: '', account_number: '', account_name: '',
      memo_prefix: 'MH', webhook_token: '', keepExistingToken: false,
    });
    expect(payments.getSepaySettings().webhook_token).toBe('');
    expect(storedSetting('sepay_settings')?.webhook_token).toBeNull();
    payments.saveSepaySettings({
      enabled: false, bank_code: '', account_number: '', account_name: '',
      memo_prefix: 'MH', webhook_token: '',
    });
    expect(payments.getSepaySettings().webhook_token).toBe('');
    payments.saveSepaySettings({
      enabled: false, bank_code: '', account_number: '', account_name: '',
      memo_prefix: 'MH', webhook_token: '••••••••',
    });
    expect(payments.getSepaySettings().webhook_token).toBe('');
    expect(() => payments.saveSepaySettings({
      enabled: true, bank_code: shop.listPaymentBanks()[0].code,
      account_number: '0123456789', account_name: 'MICA HOST',
      memo_prefix: 'MH', webhook_token: '', keepExistingToken: false,
    })).toThrow('invalid sepay token');
    // Legacy enabled row with cleared token snapshots as SePay-disabled,
    // even though the env token exists.
    database().query(`INSERT INTO shop_settings (key, value, updated_at) VALUES ('sepay_settings', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(JSON.stringify({
        enabled: true, bank_code: shop.listPaymentBanks()[0].code,
        account_number: '0123456789', account_name: 'MICA HOST',
        webhook_token: null, memo_prefix: 'MH',
      }), Date.now());
    const { invoiceId } = seedInvoice();
    shop.snapshotInvoicePaymentDetails(database(), invoiceId);
    expect(snapshotOf(invoiceId).sepay_enabled).toBe(0);
    expect(payments.getSepaySettings().enabled).toBe(false);
    delete process.env.PAYPAL_CLIENT_ID;
    delete process.env.PAYPAL_CLIENT_SECRET;
    delete process.env.PAYPAL_WEBHOOK_ID;
    delete process.env.NOWPAYMENTS_API_KEY;
    delete process.env.NOWPAYMENTS_IPN_SECRET;
  });

  test('(4) invoice QR comes from the payment snapshot, not live bank settings', async () => {
    const [bankA, bankB] = shop.listPaymentBanks();
    // Live manual bank = B/222..., SePay disabled.
    shop.savePaymentSettings({
      bank_name: bankB.name, bank_bin: bankB.bin,
      account_number: '2222222222', account_name: 'MICA HOST', note: '',
    });
    payments.saveSepaySettings({
      enabled: false, bank_code: '', account_number: '', account_name: '',
      memo_prefix: 'MH', webhook_token: '', keepExistingToken: false,
    });
    delete process.env.SEPAY_WEBHOOK_TOKEN;
    const manual = seedInvoice();
    seedSnapshot(manual.invoiceId, {
      manualBankName: bankA.name, manualBankBin: bankA.bin, manualAccount: '1111111111',
    });
    const manualQr = await payments.createInvoicePaymentQr(
      shop.getAdminInvoiceById(manual.invoiceId)!);
    expect(manualQr.method).toBe('manual');
    expect(manualQr.account_number).toBe('1111111111');
    expect(manualQr.bank_name).toBe(bankA.name);
    expect(manualQr.memo).toBe(shop.paymentMemo(manual.number));
    expect(manualQr.qr).toBeTruthy();

    // Live SePay = B/222..., invoice snapshot = A/111... with its prefix.
    payments.saveSepaySettings({
      enabled: true, bank_code: bankB.code, account_number: '2222222222',
      account_name: 'MICA HOST', memo_prefix: 'MH', webhook_token: SEPAY_TOKEN,
    });
    const sepay = seedInvoice();
    seedSnapshot(sepay.invoiceId, {
      manualBankName: bankB.name, manualBankBin: bankB.bin, manualAccount: '2222222222',
      sepayEnabled: true, sepayBankCode: bankA.code, sepayBankName: bankA.name,
      sepayAccount: '1111111111', sepayPrefix: 'SEVQR',
    });
    const sepayQr = await payments.createInvoicePaymentQr(
      shop.getAdminInvoiceById(sepay.invoiceId)!);
    expect(sepayQr.method).toBe('sepay');
    expect(sepayQr.account_number).toBe('1111111111');
    expect(sepayQr.bank_name).toBe(bankA.name);
    expect(sepayQr.memo).toBe(payments.sepayPaymentCode(sepay.number, 'SEVQR'));
    expect(sepayQr.qr).toBeTruthy();

    // Session/guest routes are wired to the snapshot helper.
    for (const rel of [
      'src/pages/api/sessions/[id]/[action].ts',
      'src/pages/api/sessions/guest/[token]/pay.ts',
    ]) {
      const src = read(rel);
      expect(src).toContain('createInvoicePaymentQr');
      expect(src).not.toContain('getPaymentSettings');
    }
  });

  test('(5) SePay rotation re-snapshots unpaid SePay invoices only; count surfaced', () => {
    const [bankA, bankB] = shop.listPaymentBanks();
    payments.saveSepaySettings({
      enabled: true, bank_code: bankA.code, account_number: '1111111111',
      account_name: 'MICA HOST', memo_prefix: 'MH', webhook_token: SEPAY_TOKEN,
    });
    const unpaid = seedInvoice();
    seedSnapshot(unpaid.invoiceId, {
      sepayEnabled: true, sepayBankCode: bankA.code, sepayBankName: bankA.name,
      sepayAccount: '1111111111',
    });
    const manualOnly = seedInvoice();
    seedSnapshot(manualOnly.invoiceId, {
      manualBankName: bankA.name, manualBankBin: bankA.bin, manualAccount: '1111111111',
    });
    const paid = seedInvoice({ status: 'paid' });
    seedSnapshot(paid.invoiceId, {
      sepayEnabled: true, sepayBankCode: bankA.code, sepayBankName: bankA.name,
      sepayAccount: '1111111111',
    });
    const cancelled = seedInvoice({ status: 'cancelled' });
    seedSnapshot(cancelled.invoiceId, {
      sepayEnabled: true, sepayBankCode: bankA.code, sepayBankName: bankA.name,
      sepayAccount: '1111111111',
    });
    const demo = seedInvoice({ productId: shop.demoProductId, productName: 'DEMO VPS' });
    seedSnapshot(demo.invoiceId, {
      sepayEnabled: true, sepayBankCode: bankA.code, sepayBankName: bankA.name,
      sepayAccount: '1111111111',
    });
    const alreadyNew = seedInvoice();
    seedSnapshot(alreadyNew.invoiceId, {
      sepayEnabled: true, sepayBankCode: bankB.code, sepayBankName: bankB.name,
      sepayAccount: '2222222222',
    });

    const rotated = payments.saveSepaySettings({
      enabled: true, bank_code: bankB.code, account_number: '2222222222',
      account_name: 'MICA HOST', memo_prefix: 'MH', webhook_token: '••••••••',
    });
    // unpaid + the still-unpaid SePay-snapshot invoice from test (4).
    expect(rotated.resnapshottedUnpaidInvoices).toBe(2);
    expect(snapshotOf(unpaid.invoiceId)).toMatchObject({
      sepay_bank_code: bankB.code, sepay_account_number: '2222222222',
    });
    expect(snapshotOf(manualOnly.invoiceId).sepay_enabled).toBe(0);
    expect(snapshotOf(paid.invoiceId).sepay_account_number).toBe('1111111111');
    expect(snapshotOf(cancelled.invoiceId).sepay_account_number).toBe('1111111111');
    expect(snapshotOf(demo.invoiceId).sepay_account_number).toBe('1111111111');

    // Idempotent, and a disabled save does not rotate; re-enabling does.
    expect(payments.saveSepaySettings({
      enabled: true, bank_code: bankB.code, account_number: '2222222222',
      account_name: 'MICA HOST', memo_prefix: 'MH', webhook_token: '••••••••',
    }).resnapshottedUnpaidInvoices).toBe(0);
    expect(payments.saveSepaySettings({
      enabled: false, bank_code: bankA.code, account_number: '1111111111',
      account_name: 'MICA HOST', memo_prefix: 'MH', webhook_token: '••••••••',
    }).resnapshottedUnpaidInvoices).toBe(0);
    expect(snapshotOf(unpaid.invoiceId).sepay_account_number).toBe('2222222222');
    expect(payments.saveSepaySettings({
      enabled: true, bank_code: bankA.code, account_number: '1111111111',
      account_name: 'MICA HOST', memo_prefix: 'MH', webhook_token: '••••••••',
    }).resnapshottedUnpaidInvoices).toBe(3);

    // Old-account money holds for reconciliation; new-account settles.
    const code = payments.sepayPaymentCode(unpaid.number, 'MH');
    const oldAccount = payments.processSepayWebhook({
      id: 990001, referenceCode: 'REF-ROT-OLD', accountNumber: '2222222222',
      transferType: 'in', transferAmount: 49_000, content: code,
    });
    expect(oldAccount.ignored).toBe('account_mismatch');
    expect(oldAccount.reconciliationHoldId).toBeTruthy();
    const newAccount = payments.processSepayWebhook({
      id: 990002, referenceCode: 'REF-ROT-NEW', accountNumber: '1111111111',
      transferType: 'in', transferAmount: 49_000, content: code,
    });
    expect((newAccount as { settled?: boolean }).settled).toBe(true);

    // Admin surface: clear-token checkbox + resnapshot count wiring.
    const adminRoute = read('src/pages/admin/[...section].astro');
    expect(adminRoute).toContain("form.get('sepay_clear_token')");
    expect(adminRoute).toContain('sepay_resnapshotted=');
    const commerce = read('src/components/AdminCommerce.astro');
    expect(commerce).toContain('name="sepay_clear_token"');
    expect(commerce).toContain('sepay_resnapshotted');
    void adminId;
  });
});
