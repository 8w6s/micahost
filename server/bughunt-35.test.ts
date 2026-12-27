import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { walletShortfallFor } from '../src/lib/next-action';

// Bughunt35 (2026-12-27): adversarial check of ux10's invoice/wallet/
// admin-holds surfaces. Ux10's seeded walk held, but the states around
// it did not:
//  H1 the live invoice poll ignored every transition except paid: an
//     underpayment landing while the page is open left the full-amount
//     QR on screen, a stale-cancel left a payable-looking QR, a manual
//     reference reported elsewhere never showed as verifying, and a
//     paid top-up redirected to services instead of the wallet.
//  H2 wallet truth leaked at the edges: walletShortfallFor itself
//     counted a part-paid remainder the wallet cannot pay (callers had
//     to remember to pre-filter), the overview KPI said "covers unpaid
//     invoices" when only a part-paid/pending/topup row was open, and
//     the wallet top-up default counted infra-waiting invoices the
//     actionable set excludes.
//  H3 holds "oldest first" fetched the newest 100 first: with >100
//     pending holds the oldest (most urgent) were invisible and the
//     queue glance undercounted vs the sidebar summary.
//  H4 hold reason labels missed the dynamic codes the server actually
//     writes (session_expired, guest_link_revoked:partial, ...,
//     legacy_demo_invoice), and PayPal holds showed no payload detail.
//  H5 admin cancel ignored a pending payment report (customer cancel
//     refuses), leaving a cancelled invoice in the approve/reject
//     queue where approve always errors.

const dbPath = join(tmpdir(), `micahost-bughunt35-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
const DAY = 86_400_000;
const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const customer = read('src/components/CustomerWorkspace.astro');
const queue = read('src/components/AdminActionQueue.astro');
const adminVi = read('src/lib/locales/admin-vi.ts');
const adminEn = read('src/lib/locales/admin-en.ts');

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let shop: typeof import('./shop');
let recon: typeof import('./payment-reconciliation');
let guestHolds: typeof import('./guest-refund-holds');
let customerId: number;

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  shop = await import('./shop');
  recon = await import('./payment-reconciliation');
  guestHolds = await import('./guest-refund-holds');
  const db = database();
  customerId = Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES ('hunt35@example.test', 'test', 'customer', 0)",
  ).run().lastInsertRowid);
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('hunt35-product', 'hosting', 'game', 'Minecraft 2GB', '1 vCPU', '2 GB', '10 GB', '-', 49000, '["Singapore, SG"]', 1, 0, 0)`).run();
});

afterAll(() => {
  closeDatabase();
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
  rmSync(dbPath, { force: true });
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
});

describe('bughunt35: ux10 invoice/wallet/admin holds', () => {
  test('H1 live poll reacts to partial/pending/cancelled, topup lands in wallet', () => {
    // Client must compare against the state it rendered with and reload
    // when money state moves under it, not only when status flips paid.
    expect(customer).toContain('data-initial-payment-status');
    expect(customer).toContain('data-initial-partial');
    expect(customer).toContain('partial_paid_amount');
    expect(customer).toContain('window.location.reload()');
    // Status API carries the type so a paid top-up goes to the wallet.
    const shopSrc = read('server/shop.ts');
    expect(shopSrc).toContain('invoice_type: row.invoice_type');
    expect(customer).toContain("data.invoice_type === 'topup'");
    expect(customer).toContain("'/customer/wallet/'");
  });

  test('H2 wallet shortfall never counts a part-paid remainder', () => {
    const rows = [
      { id: 'a', amount: 99_000, partial_paid_amount: 40_000, status: 'unpaid', due_at: 1, invoice_type: 'service' },
      { id: 'b', amount: 149_000, status: 'unpaid', due_at: 2, invoice_type: 'service' },
    ];
    // Wallet can only pay b (149k); a's 59k remainder is bank-transfer
    // only, so shortfall vs 50k balance is 99k, not 158k.
    expect(walletShortfallFor(rows as never, 50_000)).toBe(99_000);
    expect(walletShortfallFor([rows[0]] as never, 0)).toBe(0);
    // Overview KPI must not claim coverage from the raw unpaid count.
    expect(customer).not.toContain("unpaidInvoices.length ? (lang === 'en' ? 'Covers unpaid invoices'");
    // Top-up default comes from the same actionable shortfall (which
    // excludes infra-waiting rows), not its own ad-hoc filter.
    expect(customer).not.toContain("invoices.filter((i) => i.status === 'unpaid' && i.is_demo !== 1 && i.payment_status !== 'pending' && (i.partial_paid_amount ?? 0) === 0)");
  });

  test('H3 pending holds list oldest first so the cap cannot hide them', () => {
    const base = Date.now() - 200 * DAY;
    for (let i = 0; i < 105; i++) {
      recon.recordPaymentReconciliationHold({
        provider: 'sepay', externalId: `hunt35-recon-${i}`, amount: 1_000 + i,
        invoiceNumbers: [], reason: 'invoice_not_found', payload: '{}', now: base + i * DAY,
      });
      guestHolds.recordGuestRefundHold(database(), {
        displayName: `Guest ${i}`, amount: 2_000 + i,
        reason: 'session_expired', now: base + i * DAY,
      });
    }
    const reconRows = recon.listPaymentReconciliationHolds();
    expect(reconRows).toHaveLength(100);
    expect(reconRows[0].external_id).toBe('hunt35-recon-0');
    const guestRows = guestHolds.listGuestRefundHolds();
    expect(guestRows).toHaveLength(100);
    expect(guestRows[0].display_name).toBe('Guest 0');
    // Queue glance uses the true summary total, not the capped rows.
    expect(queue).toContain('moneyHoldSummary');
  });

  test('H4 every hold reason the server writes has a plain label', () => {
    const codes = [
      'session_expired', 'session_cancelled',
      'session_expired:partial', 'session_cancelled:partial',
      'guest_link_rotated:partial', 'guest_link_revoked:partial',
      'legacy_demo_invoice',
    ];
    for (const code of codes) {
      const key = new RegExp(`'?${code.replace(':', '\\:')}'?:`);
      expect(adminVi).toMatch(key);
      expect(adminEn).toMatch(key);
    }
    // PayPal payloads are nested under resource; surface them too.
    expect(queue).toContain('resource');
    expect(queue).toContain('custom_id');
  });

  test('H5 admin cancel refuses while a payment report is pending', () => {
    const db = database();
    const now = Date.now();
    const orderId = crypto.randomUUID();
    const invoiceId = crypto.randomUUID();
    db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
      VALUES (?, ?, 'hunt35-product', 'Minecraft 2GB', 'hosting', 'game', 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', 1, 49000, 49000, 'pending_payment', ?)`)
      .run(orderId, customerId, now);
    db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end)
      VALUES (?, ?, ?, 'MICA-20261227-350001', 49000, 'unpaid', 'service', 1, ?, ?, ?)`)
      .run(invoiceId, orderId, customerId, now + DAY, now, now + 30 * DAY);
    db.query(`INSERT INTO payments (id, invoice_id, account_id, reference, status, created_at)
      VALUES (?, ?, ?, 'HUNT35REF', 'pending', ?)`)
      .run(crypto.randomUUID(), invoiceId, customerId, now);
    expect(() => shop.adminCancelUnpaidOrder(orderId)).toThrow();
    const row = db.query<{ status: string }, [string]>(
      'SELECT status FROM invoices WHERE id = ?',
    ).get(invoiceId);
    expect(row?.status).toBe('unpaid');
    // And the queue only offers approve/reject for unpaid invoices.
    expect(queue).toContain("item.status === 'unpaid' && item.payment_status === 'pending'");
  });
});
