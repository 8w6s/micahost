/// <reference path="../../src/env.d.ts" />
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** External review of shop/orders.ts regressions. */
const dir = mkdtempSync(join(tmpdir(), 'micahost-orders-review-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('../accounts');
const shop = await import('../shop');
let db = accounts.database();
const location = shop.listLocations()[0];

function insertAccount(email: string, balance = 5_000_000) {
  return Number(db.query(
    'INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, ?, ?, ?)',
  ).run(email, 'test', 'customer', balance).lastInsertRowid);
}

beforeAll(() => {
  accounts.closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'orders.sqlite');
  db = accounts.database();
  shop.seedCatalog();
  shop.seedPromoCoupons(db);
  shop.savePaymentSettings({
    bank_name: 'Test Bank', bank_bin: '', account_number: '1234567890',
    account_name: 'Test', note: '',
  });
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at, provision_config)
    VALUES ('ordrev-game', 'hosting', 'game', 'ordrev-game', '2 vCPU', '4 GB', '20 GB', '-', 100000, ?, 1, 0, 0, ?)
    ON CONFLICT(id) DO UPDATE SET monthly_price = excluded.monthly_price,
      provision_config = excluded.provision_config, locations = excluded.locations, enabled = 1`)
    .run(JSON.stringify([location]), JSON.stringify({ dockerImage: 'example/mc:1' }));
});
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

test('invoice number carries 10 hex chars and memo fits 25', () => {
  const acct = insertAccount('num@ordrev.local');
  const order = shop.createOrder(acct, 'ordrev-game', location, 1);
  expect(order.number).toMatch(/^MICA-\d{8}-[0-9A-F]{10}$/);
  expect(shop.paymentMemo(order.number).length).toBeLessThanOrEqual(25);
  expect(shop.paymentMemo(order.number)).toContain(order.number.replaceAll('-', ''));
});

test('wallet checkout two-step: createOrder then payInvoiceWithBalance deducts once', () => {
  const acct = insertAccount('wallet@ordrev.local', 150_000);
  const order = shop.createOrder(acct, 'ordrev-game', location, 1, '', '', '', '', true);
  // Step 1 alone does not deduct; step 2 deducts atomically.
  expect(db.query<{ balance: number }, [number]>('SELECT balance FROM accounts WHERE id = ?').get(acct)!.balance).toBe(150_000);
  const paid = shop.payInvoiceWithBalance(order.invoiceId, acct);
  expect(paid.alreadyPaid).toBe(false);
  expect(db.query<{ balance: number }, [number]>('SELECT balance FROM accounts WHERE id = ?').get(acct)!.balance).toBe(50_000);
  const again = shop.payInvoiceWithBalance(order.invoiceId, acct);
  expect(again.alreadyPaid).toBe(true);
  expect(db.query<{ balance: number }, [number]>('SELECT balance FROM accounts WHERE id = ?').get(acct)!.balance).toBe(50_000);
});

test('corrupt coupon row cannot mint a negative or over-discounted invoice', () => {
  const acct = insertAccount('coupon@ordrev.local');
  // CHECK (discount_value > 0) blocks a negative row at the DB layer;
  // a >100% row is clamped by evaluateCoupon and re-guarded in
  // createOrder, so the invoice floors at 0 instead of going negative.
  shop.saveAdminCoupon({ code: 'ORDREVNEG', discountType: 'percent', discountValue: 100 });
  db.query("UPDATE coupons SET discount_value = 150 WHERE code = 'ORDREVNEG'").run();
  const order = shop.createOrder(acct, 'ordrev-game', location, 1, '', '', 'ORDREVNEG');
  expect(order.amount).toBe(0);
  expect(db.query<{ n: number }, [number]>(
    'SELECT COUNT(*) AS n FROM invoices WHERE account_id = ? AND amount < 0').get(acct)!.n).toBe(0);
});

test('listCustomerOrders is bounded and demo flag is parameterized', () => {
  const acct = insertAccount('list@ordrev.local');
  for (let i = 0; i < 3; i++) shop.createOrder(acct, 'ordrev-game', location, 1);
  expect(shop.listCustomerOrders(acct)).toHaveLength(3);
  expect(shop.listCustomerOrders(acct, 2)).toHaveLength(2);
  expect(shop.listCustomerOrders(acct, 0)).toHaveLength(1);
  expect(shop.listCustomerOrders(acct)[0].is_demo).toBe(0);
  expect(shop.listAdminOrders(2)).toHaveLength(2);
});
