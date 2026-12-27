/// <reference path="../src/env.d.ts" />
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Bughunt62: coupon/promo/money adversarial audit regressions. */
const dir = mkdtempSync(join(tmpdir(), 'micahost-bughunt62-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
let db = accounts.database();
const location = shop.listLocations()[0];

function insertAccount(email: string, role = 'customer', balance = 5_000_000) {
  return Number(db.query(
    'INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, ?, ?, ?)',
  ).run(email, 'test', role, balance).lastInsertRowid);
}
const usedCount = (code: string) => db.query<{ used_count: number }, [string]>(
  'SELECT used_count FROM coupons WHERE code = ?').get(code)!.used_count;
const orderStatus = (id: string) => db.query<{ status: string }, [string]>(
  'SELECT status FROM orders WHERE id = ?').get(id)!.status;

function seedProduct(id: string, panel: string, price: number, config: unknown, ram = '4 GB') {
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at, provision_config)
    VALUES (?, 'hosting', ?, ?, '2 vCPU', ?, '20 GB', '-', ?, ?, 1, 0, 0, ?)
    ON CONFLICT(id) DO UPDATE SET monthly_price = excluded.monthly_price,
      provision_config = excluded.provision_config, locations = excluded.locations, enabled = 1`)
    .run(id, panel, id, ram, price, JSON.stringify([location]), JSON.stringify(config));
}

let adminId = 0;
beforeAll(() => {
  accounts.closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'bh62.sqlite');
  db = accounts.database();
  shop.seedCatalog();
  // seedCatalog is seed-once per process; when another test file ran
  // first in this process the fresh DB has no promo coupons yet.
  shop.seedPromoCoupons(db);
  shop.savePaymentSettings({
    bank_name: 'Test Bank', bank_bin: '', account_number: '1234567890',
    account_name: 'Test', note: '',
  });
  adminId = insertAccount('admin62@test.local', 'admin', 0);
  seedProduct('bh62-game', 'game', 100_000, { dockerImage: 'example/mc:1' });
  seedProduct('bh62-pbp', 'game', 100_000,
    { dockerImage: 'example/mc:1', billingType: 'pay_by_play' });
});
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

test('coupon on pay-by-play deposit is refused (promo not burned, no slot taken)', () => {
  const acct = insertAccount('pbp62@test.local');
  const promoBefore = usedCount('THANGDAU25');
  expect(() => shop.createOrder(acct, 'bh62-pbp', location, 1, '', '', 'THANGDAU25'))
    .toThrow(/giờ chơi/);
  shop.saveAdminCoupon({ code: 'BH62GEN', discountType: 'percent', discountValue: 10 });
  expect(() => shop.createOrder(acct, 'bh62-pbp', location, 1, '', '', 'BH62GEN'))
    .toThrow(/giờ chơi/);
  expect(usedCount('THANGDAU25')).toBe(promoBefore);
  expect(usedCount('BH62GEN')).toBe(0);
  expect(db.query<{ n: number }, [number]>(
    'SELECT COUNT(*) AS n FROM orders WHERE account_id = ?',).get(acct)!.n).toBe(0);
  // Promo still usable on a real monthly game order afterwards.
  const ok = shop.createOrder(acct, 'bh62-game', location, 1, '', '', 'THANGDAU25');
  expect(ok.amount).toBe(75_000);
});

test('expired coupon hold (past 2h due) is released lazily at next checkout', () => {
  const a = insertAccount('hold-a62@test.local');
  const b = insertAccount('hold-b62@test.local');
  shop.saveAdminCoupon({ code: 'BH62ONE', discountType: 'percent', discountValue: 10, maxUses: 1 });
  const first = shop.createOrder(a, 'bh62-game', location, 1, '', '', 'BH62ONE');
  expect(usedCount('BH62ONE')).toBe(1);
  // Hold window passes with no billing sweep running.
  db.query('UPDATE invoices SET due_at = ? WHERE id = ?').run(Date.now() - 1_000, first.invoiceId);
  const second = shop.createOrder(b, 'bh62-game', location, 1, '', '', 'BH62ONE');
  expect(second.amount).toBe(90_000);
  expect(orderStatus(first.orderId)).toBe('cancelled');
  expect(usedCount('BH62ONE')).toBe(1);
});

test('expired promo hold frees the same account to reuse the promo', () => {
  const acct = insertAccount('hold-promo62@test.local');
  const first = shop.createOrder(acct, 'bh62-game', location, 1, '', '', 'THANGDAU25');
  db.query('UPDATE invoices SET due_at = ? WHERE id = ?').run(Date.now() - 1_000, first.invoiceId);
  const second = shop.createOrder(acct, 'bh62-game', location, 1, '', '', 'THANGDAU25');
  expect(second.amount).toBe(75_000);
  expect(orderStatus(first.orderId)).toBe('cancelled');
});

test('fully refunded first promo order restores promo eligibility and slot', () => {
  const acct = insertAccount('refund62@test.local');
  const before = usedCount('THANGDAU25');
  const order = shop.createOrder(acct, 'bh62-game', location, 1, '', '', 'THANGDAU25');
  expect(usedCount('THANGDAU25')).toBe(before + 1);
  shop.payInvoiceWithBalance(order.invoiceId, acct);
  shop.adminRefundInvoiceToWallet(order.invoiceId, adminId, 'hoàn tiền test hunt62', true);
  expect(usedCount('THANGDAU25')).toBe(before);
  const again = shop.createOrder(acct, 'bh62-game', location, 1, '', '', 'THANGDAU25');
  expect(again.amount).toBe(75_000);
});

test('licensing-hold wallet credit on initial order releases the coupon slot', () => {
  const acct = insertAccount('license62@test.local');
  shop.saveAdminCoupon({ code: 'BH62LIC', discountType: 'percent', discountValue: 10, maxUses: 1 });
  const order = shop.createOrder(acct, 'bh62-game', location, 1, '', '', 'BH62LIC');
  expect(usedCount('BH62LIC')).toBe(1);
  // Game becomes licensing-held between checkout and payment.
  db.query('UPDATE catalog_products SET provision_config = ? WHERE id = ?')
    .run(JSON.stringify({ dockerImage: 'example/mc:1', eggId: 'valheim' }), 'bh62-game');
  try {
    shop.payInvoiceWithBalance(order.invoiceId, acct);
  } finally {
    db.query('UPDATE catalog_products SET provision_config = ? WHERE id = ?')
      .run(JSON.stringify({ dockerImage: 'example/mc:1' }), 'bh62-game');
  }
  expect(orderStatus(order.orderId)).toBe('cancelled');
  expect(usedCount('BH62LIC')).toBe(0);
});
