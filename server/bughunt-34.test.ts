import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Bughunt34 (2026-12-27): adversarial check of comp10's published VietQR
// recovery paths against the real SePay/settle logic. The money logic
// itself holds (partial accumulates, overpay/paid/cancelled credit the
// wallet, wrong note lands in the reconciliation queue), but the paths
// around it did not:
//  H1 underpayment was invisible to the customer: partial_paid_amount
//     rendered only in admin, no email, invoice page + QR still asked
//     for the full amount, wallet-pay button errored "payment pending".
//  H2 the admin action queue's per-hold resolve and approve/reject
//     forms carried no `intent`, so every click hit invalidAction;
//     the hold row also never showed the stored payload (content /
//     reference / date) an admin needs to match a support ticket.
//  H3 a partial-paid invoice cancelled as stale emailed "no payment
//     being reconciled", and the stranded-partial sweep credited the
//     wallet silently; customer/admin cancel waited for the sweep.
//  H4 terms/strip told wrong-note payers to open a ticket "with the
//     receipt", but tickets have no attachment field.
//  H5 a SePay webhook with a missing/unknown transferType was acked
//     and dropped with no reconciliation hold.

const dbPath = join(tmpdir(), `micahost-bughunt34-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
const DAY = 86_400_000;
const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let shop: typeof import('./shop');
let payments: typeof import('./payments');
let notifications: typeof import('./notifications');
let customerId: number;
let seq = 0;

function seedOrderInvoice(opts: {
  amount?: number; status?: string; orderStatus?: string; dueAt?: number;
} = {}) {
  const db = database();
  const now = Date.now();
  seq += 1;
  const orderId = crypto.randomUUID();
  const invoiceId = crypto.randomUUID();
  const number = `MICA-20261227-${String(seq).padStart(6, '0')}`;
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'hunt34-product', 'Minecraft 2GB', 'hosting', 'game', 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', 1, 49000, 49000, ?, ?)`)
    .run(orderId, customerId, opts.orderStatus ?? 'pending_payment', now);
  db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end)
    VALUES (?, ?, ?, ?, ?, ?, 'service', 1, ?, ?, ?)`)
    .run(invoiceId, orderId, customerId, number, opts.amount ?? 49_000,
      opts.status ?? 'unpaid', opts.dueAt ?? now + DAY, now, now + 30 * DAY);
  return { orderId, invoiceId, number };
}

function balance() {
  return database().query<{ balance: number }, [number]>(
    'SELECT COALESCE(balance,0) AS balance FROM accounts WHERE id = ?',
  ).get(customerId)?.balance ?? 0;
}

function settle(invoiceId: string, externalId: string, amountVnd: number) {
  return shop.settleInvoiceAutomatically({
    invoiceId, provider: 'sepay', externalId, reference: `SEPAY-${externalId}`,
    amountVnd, currency: 'VND', amountDisplay: `${amountVnd} VND`,
  });
}

async function waitForEmail(subjectLike: string): Promise<boolean> {
  for (let i = 0; i < 50; i++) {
    const row = database().query<{ n: number }, [string]>(
      'SELECT COUNT(*) AS n FROM email_logs WHERE subject LIKE ?',
    ).get(`%${subjectLike}%`);
    if ((row?.n ?? 0) > 0) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  shop = await import('./shop');
  payments = await import('./payments');
  notifications = await import('./notifications');
  const db = database();
  customerId = Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES ('hunt34@example.test', 'test', 'customer', 0)",
  ).run().lastInsertRowid);
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('hunt34-product', 'hosting', 'game', 'Minecraft 2GB', '1 vCPU', '2 GB', '10 GB', '-', 49000, '["Singapore, SG"]', 1, 0, 0)`).run();
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

describe('bughunt34 comp10 payment recovery vs SePay logic', () => {
  test('H1 underpayment emails the customer received + remaining, status API exposes partial', async () => {
    database().query('UPDATE accounts SET balance = 0 WHERE id = ?').run(customerId);
    const { invoiceId, number } = seedOrderInvoice();
    const outcome = settle(invoiceId, 'h34-under-1', 40_000);
    expect(outcome).toMatchObject({ settled: false, reason: 'underpaid', remainingAmount: 9_000 });
    expect(await waitForEmail(number)).toBe(true);
    const status = shop.getCustomerInvoiceStatus(invoiceId, customerId) as
      { partial_paid_amount?: number; remaining_amount?: number } | null;
    expect(status?.partial_paid_amount).toBe(40_000);
    expect(status?.remaining_amount).toBe(9_000);
  });

  test('H1 customer invoice page shows partial received/remaining and QR asks the remainder', () => {
    const ui = read('src/components/CustomerWorkspace.astro');
    expect(ui).toContain('partial_paid_amount');
    expect(ui).toContain('partialReceivedPrefix');
    const page = read('src/pages/customer/[...section].astro');
    expect(page).toContain('amount: invoice.amount - partialPaidAmount');
    expect(read('src/lib/locales/customer-vi.ts')).toContain('partialReceivedPrefix');
    expect(read('src/lib/locales/customer-en.ts')).toContain('partialReceivedPrefix');
  });

  test('H2 admin queue forms carry the intents the handler requires, hold shows payload detail', () => {
    const queue = read('src/components/AdminActionQueue.astro');
    expect(queue).toContain('name="intent" value="resolve-reconciliation-hold"');
    expect(queue).toContain('name="intent" value="resolve-guest-hold"');
    expect(queue).toContain('name="intent" value="approve-payment"');
    expect(queue).toContain('name="intent" value="reject-payment"');
    // Payload fields an admin matches against the customer's ticket.
    expect(queue).toContain('referenceCode');
    expect(queue).toContain('transactionDate');
  });

  test('H3 customer cancel with a partial credits the wallet immediately', () => {
    database().query('UPDATE accounts SET balance = 0 WHERE id = ?').run(customerId);
    const { invoiceId } = seedOrderInvoice();
    expect(settle(invoiceId, 'h34-cancel-1', 20_000).reason).toBe('underpaid');
    shop.cancelUnpaidOrder(invoiceId, customerId);
    expect(balance()).toBe(20_000);
    expect(shop.sweepStrandedPartialPayments()).toBe(0);
  });

  test('H3 stranded-partial sweep emails the wallet credit', async () => {
    database().query('UPDATE accounts SET balance = 0 WHERE id = ?').run(customerId);
    const { invoiceId, number } = seedOrderInvoice();
    expect(settle(invoiceId, 'h34-strand-1', 15_000).reason).toBe('underpaid');
    database().query("UPDATE invoices SET status = 'cancelled' WHERE id = ?").run(invoiceId);
    expect(shop.sweepStrandedPartialPayments()).toBe(1);
    expect(balance()).toBe(15_000);
    await notifications.customerEmailQueueDrained();
    expect(await waitForEmail(number)).toBe(true);
  });

  test('H3 stale-cancel email does not claim no reconciling payment when a partial exists', async () => {
    const { invoiceId, number } = seedOrderInvoice({ dueAt: Date.now() - 10 * DAY });
    expect(settle(invoiceId, 'h34-stale-1', 11_000).reason).toBe('underpaid');
    // The underpaid email also names the invoice; clear logs so only the
    // cancel mail is judged.
    await waitForEmail(number);
    database().query('DELETE FROM email_logs').run();
    expect(shop.cancelStaleInvoices(Date.now(), 3)).toBeGreaterThanOrEqual(1);
    await notifications.customerEmailQueueDrained();
    const rows = database().query<{ subject: string }, []>(
      'SELECT subject FROM email_logs',
    ).all();
    expect(rows.length).toBeGreaterThan(0);
    // Body is not stored in email_logs; the subject must carry the
    // partial-credit truth instead of the plain expiry subject.
    expect(rows.some((r) => r.subject.includes(number) && r.subject.includes('11'))).toBe(true);
  });

  test('H4 wrong-note copy asks for ticket details tickets can actually carry', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    const legalVi = read('src/lib/locales/legal-vi.ts');
    const legalEn = read('src/lib/locales/legal-en.ts');
    expect(vi).toContain('mã giao dịch, số tiền và thời gian chuyển');
    expect(en).toContain('transaction reference, amount and transfer time');
    expect(legalVi).toContain('mã giao dịch, số tiền và thời gian chuyển');
    expect(legalEn).toContain('transaction reference, amount and transfer time');
    expect(vi).not.toContain('ticket kèm chứng từ');
    expect(legalVi).not.toContain('kèm chứng từ chuyển khoản');
  });

  test('H5 unknown transfer type lands in the reconciliation queue, outgoing does not', () => {
    const unknown = payments.processSepayWebhook({
      id: 'h34-unknown-type', transferAmount: 33_000,
      content: 'chuyen tien', accountNumber: '1234567890',
    });
    expect(unknown.ignored).toBe('unknown_transfer_type');
    expect(unknown.reconciliationHoldId).toBeTruthy();
    const outgoing = payments.processSepayWebhook({
      id: 'h34-outgoing', transferType: 'out', transferAmount: 33_000,
      content: 'chuyen tien', accountNumber: '1234567890',
    });
    expect(outgoing.ignored).toBe('outgoing_transfer');
    expect(outgoing.reconciliationHoldId).toBeUndefined();
  });
});
