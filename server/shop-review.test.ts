import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/** External review of server/shop.ts (2026-12-29) regression tests. */
const dir = mkdtempSync(join(tmpdir(), 'micahost-shop-review-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const db = accounts.database();
const location = shop.listLocations()[0];
let adminId = 0;
let customerId = 0;
const balance = () => db.query<{ balance: number }, [number]>(
  'SELECT balance FROM accounts WHERE id = ?').get(customerId)!.balance;

beforeAll(() => {
  db.query(`INSERT OR IGNORE INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('review-plan', 'hosting', 'game', 'Review Plan', '4 vCPU', '8 GB', '80 GB', 'review', 200000, ?, 1, 0, ?)`)
    .run(JSON.stringify([location]), Date.now());
  db.query(`INSERT OR IGNORE INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('review-old', 'hosting', 'game', 'Review old', '2 vCPU', '4 GB', '40 GB', 'review', 100000, ?, 1, 0, ?)`)
    .run(JSON.stringify([location]), Date.now());
  adminId = Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES ('admin-review@test.local', 'test', 'admin', 0)",
  ).run().lastInsertRowid);
  customerId = Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES ('cust-review@test.local', 'test', 'customer', 0)",
  ).run().lastInsertRowid);
});
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

function orderService(monthlyPrice = 200_000, status = 'active') {
  const orderId = randomUUID(); const serviceId = randomUUID(); const now = Date.now();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'review-plan', 'Review svc', 'hosting', 'game', ?, '2 vCPU', '2 GB', '40 GB', 1, ?, ?, 'active', ?)`)
    .run(orderId, customerId, location, monthlyPrice, monthlyPrice, now);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at)
    VALUES (?, ?, ?, 'Review svc', 'hosting', 'game', ?, '2 vCPU', '2 GB', '40 GB', ?, ?, ?)`)
    .run(serviceId, orderId, customerId, location, status, now, now + 30 * 86_400_000);
  return { orderId, serviceId, now };
}

test('upgrade refund diff-credit only counts renewals paid after the upgrade', () => {
  const { orderId, now } = orderService();
  const upgradePaidAt = now - 10 * 86_400_000;
  let seq = 0;
  const insertInvoice = (type: string, amount: number, paidAt: number) => {
    seq += 1;
    const id = randomUUID();
    db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, paid_at,
        upgrade_from_product_id, upgrade_from_product_name, upgrade_from_cpu, upgrade_from_ram,
        upgrade_from_disk, upgrade_from_monthly_price, upgrade_target_monthly_price,
        due_at, period_start, period_end)
      VALUES (?, ?, ?, ?, ?, 'paid', ?, ?, 'review-old', 'Review old', '2 vCPU', '4 GB', '40 GB', 100000, 200000, ?, ?, ?)`)
      .run(id, orderId, customerId, `REV-${id.slice(0, 8)}`, amount, type, paidAt,
        now + 86_400_000, now + seq, now + 30 * 86_400_000);
    return id;
  };
  insertInvoice('service', 100_000, upgradePaidAt - 86_400_000); // original term, old price
  const upgradeId = insertInvoice('upgrade', 52_000, upgradePaidAt);
  insertInvoice('service', 200_000, upgradePaidAt + 86_400_000); // renewal at upgraded price
  const before = balance();
  const outcome = shop.adminRefundInvoiceToWallet(upgradeId, adminId, 'review refund check', false);
  // Diff from the later renewal only: ~100k, not +~50k from the original.
  expect(outcome.diffCredit).toBeGreaterThan(99_000);
  expect(outcome.diffCredit).toBeLessThanOrEqual(100_000);
  expect(balance()).toBe(before + 52_000 + outcome.diffCredit);
  const audit = db.query<{ detail: string }, []>(
    "SELECT detail FROM admin_audit_logs WHERE action = 'invoice.refund' ORDER BY id DESC LIMIT 1").get()!;
  expect(audit.detail).toContain('chênh giá gia hạn');
});

test('attach container accepts NAT hostname without demanding an IP', () => {
  const { serviceId } = orderService(100_000, 'pending');
  shop.attachDockerProvisionedContainer(serviceId, adminId, {
    containerId: 'abc123container', image: 'example/image:1', hostname: 'srv-review',
    natPublicHost: 'node2.example.net',
  });
  const svc = db.query<{ status: string; ip_address: string | null; nat_public_host: string | null }, [string]>(
    'SELECT status, ip_address, nat_public_host FROM services WHERE id = ?').get(serviceId)!;
  expect(svc).toEqual({ status: 'active', ip_address: null, nat_public_host: 'node2.example.net' });
});

test('custom plan does not inherit pay-by-play billing, env or node pin', () => {
  db.query("UPDATE services SET status = 'terminated'").run();
  shop.saveCustomPlanPricing('game', { enabled: true });
  shop.savePaymentSettings({
    bank_name: 'Example Bank', bank_bin: '', account_number: '12345678',
    account_name: 'Example Account', note: '',
  });
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES ('review-template', 'hosting', 'game', 'Review Template', '1 vCPU', '2 GB', '15 GB', 'review', 49000, ?, 1, 0, ?, ?)`)
    .run(JSON.stringify([location]), JSON.stringify({
      dockerImage: 'example/game@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      startup: 'java -jar server.jar', port: 25565, billingType: 'pay_by_play',
      diskFeeMonthlyVnd: 5_000, env: 'SECRET=1', infraNodeId: randomUUID(), session3hPriceVnd: 1_000,
    }), Date.now());
  const order = shop.createCustomOrder(customerId, 'game', 1, 2, 20, location, 1);
  expect(order.created).toBe(true);
  const row = db.query<{ provision_config: string }, [string]>(
    'SELECT cp.provision_config FROM catalog_products cp JOIN orders o ON o.product_id = cp.id WHERE o.id = ?').get(order.orderId)!;
  const cfg = JSON.parse(row.provision_config);
  expect(cfg.dockerImage).toContain('example/game@sha256:');
  expect(cfg.billingType).toBeUndefined();
  expect(cfg.diskFeeMonthlyVnd).toBeUndefined();
  expect(cfg.env).toBeUndefined();
  expect(cfg.infraNodeId).toBeUndefined();
  expect(cfg.session3hPriceVnd).toBeUndefined();
});

test('gateway settle credits wallet when the paid transition throws', () => {
  const { orderId, now } = orderService(100_000, 'terminated');
  const invoiceId = randomUUID();
  db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, due_at, period_start, period_end)
    VALUES (?, ?, ?, ?, 50000, 'unpaid', 'service', ?, ?, ?)`)
    .run(invoiceId, orderId, customerId, `REV-${invoiceId.slice(0, 8)}`,
      now + 86_400_000, now, now + 30 * 86_400_000);
  const before = balance();
  const outcome = shop.settleInvoiceAutomatically({
    invoiceId, provider: 'sepay', externalId: `review-${invoiceId.slice(0, 8)}`,
    reference: 'REV', amountVnd: 50_000, currency: 'VND', amountDisplay: '50.000 ₫',
  });
  expect(outcome.reason).toBe('transition_failed_credited');
  expect(balance()).toBe(before + 50_000);
  const tx = db.query<{ n: number }, [string]>(
    'SELECT COUNT(*) AS n FROM payment_gateway_transactions WHERE invoice_id = ?').get(invoiceId)!;
  expect(tx.n).toBe(1); // gateway money stays visible, not rolled back
  const ledger = db.query<{ disposition: string }, [string]>(
    'SELECT disposition FROM gateway_payment_ledger WHERE invoice_id = ?').get(invoiceId)!;
  expect(ledger.disposition).toBe('credited_wallet');
  const inv = db.query<{ status: string; refunded_at: number | null }, [string]>(
    'SELECT status, refunded_at FROM invoices WHERE id = ?').get(invoiceId)!;
  expect(inv.status).toBe('paid');
  expect(inv.refunded_at).not.toBeNull();
});
