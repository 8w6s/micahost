import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Bughunt57 (2026-12-28): adversarial money-total/fee/tax audit after
// comp24 published total-is-total. Displayed != charged mismatches
// fixed: public-order coupon read data.discount (API sends
// discountAmount) so valid coupons silently dropped; client term
// calcs omitted the server 1.000d floor; custom-plan summary rounded
// the term total to roundTo and kept a stale setup fee; wallet
// toggle math omitted setup; PayPal/crypto/NOWPayments quoted and
// charged the full invoice after a partial (VietQR asked only the
// remainder); admin direct service charged gross monthly x months
// (no term discount, no setup fee recorded); session extend quoted
// the RAM ladder ignoring the per-product override; bundle per-session
// could exceed list; OVH suggested price omitted the fixed fee;
// receipts re-showed the initial coupon on renewal/upgrade invoices
// and hid the setup line; upgrade reprice below a partial stranded
// the invoice; FAQ/terms called card+PayPal the only fee exceptions
// while crypto adds a conversion markup. No price change, no legal
// status claim.
const dir = mkdtempSync(join(tmpdir(), 'micahost-hunt57-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const payments = await import('./payments');
const sessions = await import('./session-rental');
const db = accounts.database();
shop.seedCatalog();
shop.savePaymentSettings({
  bank_name: 'Test Bank', bank_bin: '', account_number: '1234567890',
  account_name: 'Test', note: '',
});
const location = shop.listLocations()[0];
const DAY = 86_400_000;
const now = Date.now();
const insertAccount = (email: string, role = 'customer', balance = 0) => Number(db.query(
  'INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, ?, ?, ?)',
).run(email, 'test', role, balance).lastInsertRowid);
const adminId = insertAccount('admin57@test.local', 'admin');
const customerId = insertAccount('cust57@test.local', 'customer', 1_000_000);
const PINNED = 'ghcr.io/example/server@sha256:' + 'd'.repeat(64);
function product(id: string, panel: string, price: number, cfg: unknown, opts: {
  ram?: string; disk?: string; setupFee?: number;
} = {}) {
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations,
     enabled, is_template, provision_config, ptero_backups, setup_fee, updated_at)
    VALUES (?, 'hosting', ?, ?, '2 vCPU', ?, ?, '-', ?, ?, 1, 0, ?, 3, ?, ?)
    ON CONFLICT(id) DO UPDATE SET monthly_price=excluded.monthly_price,
      provision_config=excluded.provision_config, setup_fee=excluded.setup_fee,
      locations=excluded.locations, enabled=1`)
    .run(id, panel, id, opts.ram ?? '4 GB', opts.disk ?? '40 GB', price,
      JSON.stringify([location]), JSON.stringify(cfg), opts.setupFee ?? 0, now);
}
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

describe('bughunt57 money totals displayed = charged = invoice', () => {
  test('term floor, public coupon field, custom total, wallet setup math', () => {
    // Server floor the clients omitted.
    expect(shop.calculateTermCharge(300, 3).finalSubtotal).toBe(1_000);
    expect(shop.calculateTermCharge(0, 1).finalSubtotal).toBe(0);
    const pub = read('src/pages/order/index.astro');
    expect(pub).toContain('data.discountAmount');
    expect(pub).not.toContain('data.discount)');
    expect(pub).toContain('Math.max(1000, gross - termDisc)');
    const cust = read('src/components/CustomerWorkspace.astro');
    expect(cust).toContain('Math.max(1000, gross - termDiscount)');
    // Custom term total is the server term charge, not roundTo-rounded.
    expect(cust).not.toContain('Math.round((gross - discount) / roundTo)');
    expect(cust).not.toContain('Math.round((gross - termDiscount) / roundTo)');
    expect(cust).toContain('currentSetupFee = 0; // hunt57');
    expect(cust).toContain('recurringTotal + currentSetupFee');
    expect(read('server/shop.ts')).toContain('setupFee: 0, // hunt57');
  });

  test('gateway remainder after partial (PayPal/crypto/NOWPayments)', () => {
    expect(payments.invoiceRemainingVnd({ amount: 100_000, partial_paid_amount: 30_000 })).toBe(70_000);
    expect(payments.invoiceRemainingVnd({ amount: 100_000, partial_paid_amount: 150_000 })).toBe(0);
    expect(payments.invoiceRemainingVnd({ amount: 100_000 })).toBe(100_000);
    const page = read('src/pages/customer/[...section].astro');
    expect(page).toContain('buildCryptoQuote(invoice.amount - partialPaidAmount');
    expect(page).toContain('computePaypalQuote(invoice.amount - partialPaidAmount');
    const pay = read('server/payments.ts');
    expect(pay).toContain('const remainingVnd = invoiceRemainingVnd(invoice);');
    expect(pay).toContain('quote.amountVnd');
    expect(read('src/pages/api/payments/crypto/create.ts')).toContain('amountVnd: created.amountVnd');
  });

  test('admin direct invoice = term discount + setup, setup recorded', () => {
    product('h57-web', 'web', 100_000, { dockerImage: PINNED }, { setupFee: 20_000 });
    const out = shop.adminCreateDirectService({
      accountId: customerId, productId: 'h57-web', location,
      termMonths: 12, billingMode: 'unpaid_invoice', provisionMode: 'pending',
    }, adminId);
    const inv = shop.getCustomerInvoice(out.invoiceId, customerId)!;
    // 100k x 12 - 15% + 20k setup = 1.040.000, same as customer order.
    expect(inv.amount).toBe(1_040_000);
    expect(inv.setup_fee).toBe(20_000);
    const order = db.query<{ setup_fee: number; amount: number }, [string]>(
      'SELECT setup_fee, amount FROM orders WHERE id = ?',).get(out.orderId)!;
    expect(order).toEqual({ setup_fee: 20_000, amount: 1_040_000 });
  });

  test('coupon/setup shown on initial invoice only, not renewal', () => {
    const orderId = randomUUID();
    db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type,
        location, cpu, ram, disk, coupon_code, discount_amount, setup_fee,
        term_months, monthly_price, amount, status, created_at)
      VALUES (?, ?, 'h57-web', 'h57-web', 'hosting', 'web', ?, '2 vCPU', '4 GB', '40 GB',
        'H57OFF', 10_000, 20_000, 1, 100_000, 110_000, 'active', ?)`)
      .run(orderId, customerId, location, now - 30 * DAY);
    const mkInv = (amount: number, start: number) => {
      const id = randomUUID();
      db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status,
          invoice_type, term_months, due_at, period_start, period_end, paid_at)
        VALUES (?, ?, ?, ?, ?, 'paid', 'service', 1, ?, ?, ?, ?)`)
        .run(id, orderId, customerId, `MICA-H57-${id.slice(0, 6)}`, amount,
          start, start, start + 30 * DAY, start);
      return id;
    };
    const initial = shop.getCustomerInvoice(mkInv(110_000, now - 30 * DAY), customerId)!;
    expect(initial.coupon_code).toBe('H57OFF');
    expect(initial.discount_amount).toBe(10_000);
    expect(initial.setup_fee).toBe(20_000);
    const renewal = shop.getCustomerInvoice(mkInv(100_000, now), customerId)!;
    expect(renewal.coupon_code ?? null).toBeNull();
    expect(renewal.discount_amount ?? 0).toBe(0);
    expect(renewal.setup_fee ?? 0).toBe(0);
    // Receipt line arithmetic: line + setup - discount = total.
    const cust = read('src/components/CustomerWorkspace.astro');
    expect(cust).toContain('invoice.amount + (invoice.discount_amount ?? 0) - (invoice.setup_fee ?? 0)');
    expect(cust).toContain('Phí cài đặt một lần');
  });

  test('session extend override, bundle cap, OVH fixed fee', () => {
    product('h57-game', 'game', 95_000,
      { eggId: 'minecraft-paper', dockerImage: PINNED, sessionExtendHourlyVnd: 9_999 });
    expect(sessions.sessionExtendVndForProduct('h57-game', '4 GB', 2)).toBe(19_998);
    const sr = read('src/components/SessionRental.astro');
    expect(sr).toContain('sessionExtendVndForProduct(view.session.product_id');
    expect(sr).not.toContain('sessionExtendVnd(view.session.ram');
    expect(sr).toContain('parseRamGb(product.ram) ?? 0');
    const bundle = sessions.bundlePriceVnd('4 GB', 3, 20, 90);
    expect(bundle.pricePerSession).toBeLessThanOrEqual(90);
    expect(bundle.saved).toBeGreaterThanOrEqual(0);
    const admin = read('src/components/AdminCommerce.astro');
    expect(admin).toContain('data-ovh-fixed-fee');
    expect(admin).toContain('+ fixedFee;');
  });

  test('upgrade reprice below partial settles, overpay to wallet', () => {
    const mc = { eggId: 'minecraft-paper', dockerImage: PINNED };
    product('h57-mc-4', 'game', 50_000, mc);
    product('h57-mc-8', 'game', 100_000, mc, { ram: '8 GB', disk: '80 GB' });
    const acct = insertAccount('up57@test.local', 'customer', 0);
    const oid = randomUUID(); const sid = randomUUID();
    db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type,
        location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at, ptero_backups)
      VALUES (?, ?, 'h57-mc-4', 'h57-mc-4', 'hosting', 'game', ?, '2 vCPU', '4 GB', '40 GB',
        1, 50_000, 50_000, 'active', ?, 3)`).run(oid, acct, location, now - 28 * DAY);
    db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type,
        location, cpu, ram, disk, status, created_at, expires_at, ip_address)
      VALUES (?, ?, ?, 'h57-mc-4', 'hosting', 'game', ?, '2 vCPU', '4 GB', '40 GB',
        'active', ?, ?, '127.0.0.1')`).run(sid, oid, acct, location, now - 28 * DAY, now + 2 * DAY);
    const inv = shop.createPlanUpgradeInvoice(sid, acct, 'h57-mc-8');
    expect(inv.amount).toBeGreaterThan(0);
    // Partial arrives covering more than the (shrinking) prorated amount.
    shop.listCustomerInvoices(acct); // ensure gateway ledger table
    db.query(`INSERT INTO gateway_payment_ledger
        (id, provider, external_id, invoice_id, account_id, amount_vnd, disposition, created_at)
      VALUES (?, 'sepay', ?, ?, ?, ?, 'partial', ?)`)
      .run(randomUUID(), `h57-partial-${inv.id}`, inv.id, acct, inv.amount + 5_000, now);
    const again = shop.createPlanUpgradeInvoice(sid, acct, 'h57-mc-8');
    expect(again.id).toBe(inv.id);
    const row = db.query<{ status: string }, [string]>(
      'SELECT status FROM invoices WHERE id = ?',).get(inv.id)!;
    expect(row.status).toBe('paid');
    const bal = db.query<{ balance: number }, [number]>(
      'SELECT balance FROM accounts WHERE id = ?',).get(acct)!.balance;
    expect(bal).toBe(5_000);
    expect(db.query<{ product_id: string }, [string]>(
      'SELECT product_id FROM orders WHERE id = ?',).get(oid)!.product_id).toBe('h57-mc-8');
  });

  test('copy: crypto conversion fee is a disclosed exception, no VAT claim', () => {
    for (const rel of ['src/lib/locales/vi.ts', 'src/lib/locales/legal-vi.ts']) {
      const s = read(rel);
      expect(s).toContain('crypto (khi mở) có thể gồm phí quy đổi');
      expect(s).toContain('chưa xuất hóa đơn GTGT');
      expect(s).not.toContain('đã bao gồm VAT');
    }
    for (const rel of ['src/lib/locales/en.ts', 'src/lib/locales/legal-en.ts']) {
      const s = read(rel);
      expect(s).toContain('crypto payments (when open) may include a conversion fee');
      expect(s).toContain('does not currently issue VAT');
      expect(s).not.toContain('VAT included');
    }
    expect(read('src/lib/locales/vi.ts')).not.toContain('Hai ngoại lệ');
    expect(read('src/lib/locales/en.ts')).not.toContain('Two exceptions');
  });
});
