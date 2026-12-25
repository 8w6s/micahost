import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-wallet-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;

let database: typeof import('../accounts').database;
let closeDatabase: typeof import('../accounts').closeDatabase;
let createWalletTopupInvoice: typeof import('./wallet').createWalletTopupInvoice;
let payInvoiceWithBalance: typeof import('./wallet').payInvoiceWithBalance;
let adminAdjustAccountBalance: typeof import('./wallet').adminAdjustAccountBalance;
let listAccountWalletTransactions: typeof import('./wallet').listAccountWalletTransactions;
let adminRefundInvoiceToWallet: typeof import('../shop').adminRefundInvoiceToWallet;
let reviewPayment: typeof import('../shop').reviewPayment;
let customerId: number;
let adminId: number;

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('../accounts'));
  ({ createWalletTopupInvoice, payInvoiceWithBalance, adminAdjustAccountBalance, listAccountWalletTransactions } = await import('./wallet'));
  ({ adminRefundInvoiceToWallet, reviewPayment } = await import('../shop'));
  const db = database();
  const insert = db.query("INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', ?)");
  customerId = Number(insert.run('wallet-customer@example.test', 'customer').lastInsertRowid);
  adminId = Number(insert.run('wallet-admin@example.test', 'admin').lastInsertRowid);
  db.query("INSERT INTO shop_settings (key, value, updated_at) VALUES ('bank_name', 'Test Bank', 0), ('account_number', '1234567890', 0), ('account_name', 'Test Account', 0)").run();
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('creates a top-up invoice for a valid amount', () => {
  const invoice = createWalletTopupInvoice(customerId, 25_000);
  expect(invoice.amount).toBe(25_000);
  const row = database().query<{ invoice_type: string; status: string }, [string]>(
    'SELECT invoice_type, status FROM invoices WHERE id = ?',
  ).get(invoice.invoiceId);
  expect(row).toEqual({ invoice_type: 'topup', status: 'unpaid' });
});

test('credits the wallet after a top-up payment is approved', () => {
  const invoice = createWalletTopupInvoice(customerId, 25_000);
  const db = database();
  const now = Date.now();
  db.query("INSERT INTO payments (id, invoice_id, account_id, reference, method, status, created_at) VALUES (?, ?, ?, 'TEST-TOPUP', 'bank', 'pending', ?)")
    .run(crypto.randomUUID(), invoice.invoiceId, customerId, now);

  const reviewed = reviewPayment(invoice.invoiceId, adminId, true);

  expect(reviewed).toMatchObject({ approved: true, isTopup: true, amount: 25_000 });
  expect(db.query<{ balance: number }, [number]>('SELECT balance FROM accounts WHERE id = ?').get(customerId)?.balance).toBe(25_000);
  expect(listAccountWalletTransactions(customerId)[0]).toMatchObject({ type: 'topup', amount: 25_000, balance_after: 25_000 });

  expect(() => reviewPayment(invoice.invoiceId, adminId, true)).toThrow();
  expect(db.query<{ balance: number }, [number]>('SELECT balance FROM accounts WHERE id = ?').get(customerId)?.balance).toBe(25_000);
});

test('deducts an invoice payment and rejects spending below zero', () => {
  const db = database();
  db.query('UPDATE accounts SET balance = 20_000 WHERE id = ?').run(customerId);
  db.query("INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at) VALUES ('wallet-test-service', 'hosting', 'web', 'Test service', '-', '-', '-', '-', 15_000, '[]', 0, 0, 0)").run();
  const orderId = crypto.randomUUID();
  const invoiceId = crypto.randomUUID();
  const now = Date.now();
  db.query("INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at) VALUES (?, ?, 'wallet-test-service', 'Test service', 'hosting', 'web', '-', '-', '-', '-', 1, 15_000, 15_000, 'pending_payment', ?)").run(orderId, customerId, now);
  db.query("INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end) VALUES (?, ?, ?, 'TEST-WALLET-1', 15_000, 'unpaid', 'service', 1, ?, ?, ?)").run(invoiceId, orderId, customerId, now + 86_400_000, now, now + 30 * 86_400_000);

  const paid = payInvoiceWithBalance(invoiceId, customerId);
  expect(paid.balanceAfter).toBe(5_000);
  expect(db.query<{ balance: number }, [number]>('SELECT balance FROM accounts WHERE id = ?').get(customerId)?.balance).toBe(5_000);
  expect(listAccountWalletTransactions(customerId)[0]).toMatchObject({ type: 'payment', amount: -15_000, balance_after: 5_000 });

  const invoiceId2 = crypto.randomUUID();
  const orderId2 = crypto.randomUUID();
  db.query("INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at) VALUES (?, ?, 'wallet-test-service', 'Test service', 'hosting', 'web', '-', '-', '-', '-', 1, 10_000, 10_000, 'pending_payment', ?)").run(orderId2, customerId, now);
  db.query("INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end) VALUES (?, ?, ?, 'TEST-WALLET-2', 10_000, 'unpaid', 'service', 1, ?, ?, ?)").run(invoiceId2, orderId2, customerId, now + 86_400_000, now + 1, now + 30 * 86_400_000);
  expect(() => payInvoiceWithBalance(invoiceId2, customerId)).toThrow('insufficient balance');
  expect(db.query<{ balance: number }, [number]>('SELECT balance FROM accounts WHERE id = ?').get(customerId)?.balance).toBe(5_000);

  const finalOrderId = crypto.randomUUID();
  const finalInvoiceId = crypto.randomUUID();
  db.query("INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at) VALUES (?, ?, 'wallet-test-service', 'Test service', 'hosting', 'web', '-', '-', '-', '-', 1, 5_000, 5_000, 'pending_payment', ?)").run(finalOrderId, customerId, now);
  db.query("INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end) VALUES (?, ?, ?, 'TEST-WALLET-3', 5_000, 'unpaid', 'service', 1, ?, ?, ?)").run(finalInvoiceId, finalOrderId, customerId, now + 86_400_000, now + 2, now + 30 * 86_400_000);

  const finalPayment = payInvoiceWithBalance(finalInvoiceId, customerId);
  expect(finalPayment.balanceAfter).toBe(0);
  expect(db.query<{ balance: number }, [number]>('SELECT balance FROM accounts WHERE id = ?').get(customerId)?.balance).toBe(0);
});

test('rejects a balance adjustment that would make the balance negative', () => {
  expect(() => adminAdjustAccountBalance(customerId, -6_000, 'test debit', adminId)).toThrow();
  expect(database().query<{ balance: number }, [number]>('SELECT balance FROM accounts WHERE id = ?').get(customerId)?.balance).toBe(0);
});

test('refunds a paid invoice to the wallet once', () => {
  const db = database();
  const now = Date.now();
  const orderId = crypto.randomUUID();
  const invoiceId = crypto.randomUUID();
  db.query("INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at) VALUES (?, ?, 'wallet-test-service', 'Test service', 'hosting', 'web', '-', '-', '-', '-', 1, 12_000, 12_000, 'paid', ?)").run(orderId, customerId, now);
  db.query("INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, paid_at, period_start, period_end) VALUES (?, ?, ?, 'TEST-WALLET-REFUND', 12_000, 'paid', 'service', 1, ?, ?, ?, ?)").run(invoiceId, orderId, customerId, now + 86_400_000, now, now, now + 30 * 86_400_000);

  const refund = adminRefundInvoiceToWallet(invoiceId, adminId, 'test refund');
  expect(refund.balanceAfter).toBe(12_000);
  expect(listAccountWalletTransactions(customerId)[0]).toMatchObject({ type: 'refund', amount: 12_000, balance_after: 12_000 });
  expect(() => adminRefundInvoiceToWallet(invoiceId, adminId, 'duplicate refund')).toThrow();
  expect(db.query<{ balance: number }, [number]>('SELECT balance FROM accounts WHERE id = ?').get(customerId)?.balance).toBe(12_000);
});
