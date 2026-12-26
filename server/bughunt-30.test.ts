import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safeCheckoutDestination } from '../src/lib/checkout';
import { splitLegalText } from '../src/lib/legal-links';
import { resolveSupportEmail } from '../src/lib/support-email';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Bughunt30: adversarial pass over comp8 refund/support/legal surfaces.
// Comp8 made the refund policy "claimable" in copy, but the ticket path
// was plain text, login dropped the destination, the policy still
// contradicted bundle/session flows, bank refunds had no admin record
// path, contact showed the From (no-reply) address as support email,
// wallet top-up never disclosed non-withdrawability at point of sale,
// the admin refund box dead-ended on session invoices, and a failed
// ticket submit discarded the customer's text.
describe('bughunt30 refund/support/legal surfaces', () => {
  test('legal text paths and emails become links, nothing else does', () => {
    const parts = splitLegalText('Mở ticket tại /customer/support/new/ hoặc xem /status/. Email: support@example.com.');
    expect(parts.filter((p) => p.href).map((p) => p.href)).toEqual([
      '/customer/support/new/',
      '/status/',
      'mailto:support@example.com',
    ]);
    expect(splitLegalText('xem https://evil.example/phish hoặc //evil.example/')).toEqual([
      { text: 'xem https://evil.example/phish hoặc //evil.example/' },
    ]);
    expect(read('src/components/LegalPage.astro')).toContain('splitLegalText');
  });

  test('support destination survives login; open redirects still dropped', () => {
    expect(safeCheckoutDestination('/customer/support/new/')).toBe('/customer/support/new/');
    expect(safeCheckoutDestination('/customer/support/')).toBe('/customer/support/');
    expect(safeCheckoutDestination('/customer/support/42/')).toBe('/customer/support/42/');
    expect(safeCheckoutDestination('//evil.example/customer/support/new/')).toBe('');
    expect(safeCheckoutDestination('/customer/support/new/?next=https://evil.example')).toBe('');
    const page = read('src/pages/customer/[...section].astro');
    expect(page).toContain("next=${encodeURIComponent(Astro.url.pathname)}");
    expect(read('src/middleware.ts')).toContain('safeCheckoutDestination(`${context.url.pathname}${context.url.search}`)');
  });

  test('refund policy matches bundle/session flows and both clocks (VI+EN)', () => {
    const vi = read('src/lib/locales/legal-vi.ts');
    const en = read('src/lib/locales/legal-en.ts');
    // No unqualified 100% next to deductions.
    expect(vi).not.toContain('hoàn 100% về ví Micahost trong vòng 72 giờ');
    expect(en).not.toContain('full refund to the Micahost Wallet within 72 hours');
    // Bundle unused refund + pre-start session cancel are exceptions to §2.
    expect(vi).toContain('phần gói buổi chưa dùng hoàn trước hạn gói');
    expect(en).toContain('unused session-bundle part refunded before the bundle expires');
    // Bundle has no invoice: self-service route named.
    expect(vi).toContain('/customer/sessions/');
    expect(en).toContain('/customer/sessions/');
    // 7-day fault clock gets the same ticket rule; bank timing anchored.
    expect(vi).toContain('mốc 7 ngày');
    expect(vi).toContain('1–3 ngày làm việc kể từ khi ticket được xác nhận');
    expect(en).toContain('7-day window');
    expect(en).toContain('1-3 business days from ticket confirmation');
    // Service stop is conditional on remaining paid time (actual revoke logic).
    expect(vi).toContain('nếu không còn thời gian đã thanh toán');
    expect(en).toContain('if no paid time remains');
    // Surfaces copy drops the unqualified 100% too.
    expect(read('src/lib/locales/surfaces-vi.ts')).not.toContain('hoàn 100% về ví Micahost trong 72 giờ');
    expect(read('src/lib/locales/surfaces-en.ts')).not.toContain('a full refund to your Micahost wallet within 72 hours');
    // Contact must not claim an invoice is attached (form has service only).
    expect(vi).not.toContain('đính kèm sẵn thông tin dịch vụ và hóa đơn');
    expect(en).not.toContain('with the relevant service and invoice attached');
  });

  test('contact support email is a monitored inbox, never the From/no-reply', () => {
    expect(resolveSupportEmail('support@micahost.example')).toBe('support@micahost.example');
    expect(resolveSupportEmail('Micahost <support@micahost.example>')).toBe('support@micahost.example');
    expect(resolveSupportEmail('no-reply@micahost.example')).toBe('');
    expect(resolveSupportEmail('noreply@micahost.example')).toBe('');
    expect(resolveSupportEmail('')).toBe('');
    expect(resolveSupportEmail(undefined)).toBe('');
    const contact = read('src/pages/contact/index.astro');
    expect(contact).toContain('MICAHOST_SUPPORT_EMAIL');
    expect(contact).not.toContain('MICAHOST_EMAIL_FROM');
  });

  test('wallet top-up discloses non-withdrawability at point of sale', () => {
    expect(read('src/lib/locales/customer-vi.ts')).toContain('Số dư ví đã nạp không rút lại thành tiền mặt');
    expect(read('src/lib/locales/customer-en.ts')).toContain('Wallet top-ups cannot be withdrawn as cash');
  });

  test('admin refund box does not dead-end on session invoices; bank destination offered', () => {
    const admin = read('src/components/AdminCommerce.astro');
    expect(admin).toContain('refundSessionNote');
    expect(admin).toContain('name="refund_destination"');
    expect(read('src/pages/admin/[...section].astro')).toContain('refund_destination');
  });

  test('failed ticket submit keeps the draft and names the rate limit', () => {
    const page = read('src/pages/customer/[...section].astro');
    expect(page).toContain('ticketDraft');
    expect(page).not.toContain("Astro.redirect('/customer/support/new/?error=1'");
    expect(read('src/lib/locales/customer-vi.ts')).toContain('rateLimitError');
    expect(read('src/lib/locales/customer-en.ts')).toContain('rateLimitError');
  });
});

const dbPath = join(tmpdir(), `micahost-hunt30-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let adminRefundInvoiceToWallet: typeof import('./shop').adminRefundInvoiceToWallet;
let adminRefundInvoiceToBank: typeof import('./shop').adminRefundInvoiceToBank;
let customerId: number;
let adminId: number;

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  ({ adminRefundInvoiceToWallet, adminRefundInvoiceToBank } = await import('./shop'));
  const db = database();
  const insert = db.query("INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, 'test', ?, ?)");
  customerId = Number(insert.run('hunt30-customer@example.test', 'customer', 7_000).lastInsertRowid);
  adminId = Number(insert.run('hunt30-admin@example.test', 'admin', 0).lastInsertRowid);
  db.query("INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at) VALUES ('hunt30-plan', 'hosting', 'web', 'Hunt30 plan', '-', '-', '-', '-', 50000, '[]', 0, 0, 0)").run();
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

function seedPaidServiceInvoice(number: string, amount: number) {
  const db = database();
  const now = Date.now();
  const orderId = crypto.randomUUID();
  const invoiceId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  db.query("INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at) VALUES (?, ?, 'hunt30-plan', 'Hunt30 plan', 'hosting', 'web', '-', '-', '-', '-', 1, ?, ?, 'paid', ?)")
    .run(orderId, customerId, amount, amount, now);
  db.query("INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, paid_at, period_start, period_end) VALUES (?, ?, ?, ?, ?, 'paid', 'service', 1, ?, ?, ?, ?)")
    .run(invoiceId, orderId, customerId, number, amount, now + 86_400_000, now, now, now + 30 * 86_400_000);
  db.query("INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, expires_at, created_at) VALUES (?, ?, ?, 'Hunt30 plan', 'hosting', 'web', '-', '-', '-', '-', 'active', ?, ?)")
    .run(serviceId, orderId, customerId, now + 30 * 86_400_000, now);
  return { invoiceId, serviceId };
}

describe('bughunt30 bank refund record path', () => {
  test('bank refund stamps destination, revokes service, never credits wallet, once only', () => {
    const { invoiceId, serviceId } = seedPaidServiceInvoice('HUNT30-BANK-1', 50_000);
    const outcome = adminRefundInvoiceToBank(invoiceId, adminId, 'system fault bank refund');
    expect(outcome.destination).toBe('bank');
    const db = database();
    expect(db.query<{ balance: number }, [number]>('SELECT balance FROM accounts WHERE id = ?').get(customerId)?.balance).toBe(7_000);
    const invoice = db.query<{ refunded_at: number | null; refund_destination: string | null }, [string]>(
      'SELECT refunded_at, refund_destination FROM invoices WHERE id = ?',
    ).get(invoiceId);
    expect(invoice?.refunded_at).not.toBeNull();
    expect(invoice?.refund_destination).toBe('bank');
    expect(db.query<{ status: string }, [string]>('SELECT status FROM services WHERE id = ?').get(serviceId)?.status).toBe('suspended');
    expect(db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM wallet_transactions WHERE account_id = ? AND type = 'refund'").get(customerId)?.n).toBe(0);
    expect(() => adminRefundInvoiceToWallet(invoiceId, adminId, 'second refund attempt')).toThrow();
    expect(() => adminRefundInvoiceToBank(invoiceId, adminId, 'second bank refund')).toThrow();
  });

  test('wallet refund stamps destination wallet', () => {
    const { invoiceId } = seedPaidServiceInvoice('HUNT30-WALLET-1', 20_000);
    const outcome = adminRefundInvoiceToWallet(invoiceId, adminId, 'first order refund');
    expect(outcome.destination).toBe('wallet');
    expect(outcome.balanceAfter).toBe(27_000);
    expect(database().query<{ refund_destination: string | null }, [string]>(
      'SELECT refund_destination FROM invoices WHERE id = ?',
    ).get(invoiceId)?.refund_destination).toBe('wallet');
  });
});
