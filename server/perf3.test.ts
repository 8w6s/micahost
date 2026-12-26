import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Perf3 2026-12-27 guard tests: admin attempts-for-rendered +
 * cached summary, bounded customer invoices, chunked
 * expirePending/purge, durable email outbox, hashed Monaco wiring.
 */
const dbPath = join(tmpdir(), `micahost-perf3-${crypto.randomUUID()}.sqlite`);
const DAY = 86_400_000;
let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let accounts: typeof import('./accounts');
let shop: typeof import('./shop');
let notifications: typeof import('./notifications');
let customerId: number;
let seq = 0;

function seedOrder() {
  seq += 1;
  const orderId = crypto.randomUUID();
  database().query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'perf3-product', 'Minecraft 2GB', 'hosting', 'game', 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', 1, 49000, 49000, 'active', ?)`)
    .run(orderId, customerId, Date.now() - 40 * DAY);
  return orderId;
}

function seedInvoice(orderId: string, status: string, dueAt: number) {
  seq += 1;
  const invoiceId = crypto.randomUUID();
  database().query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end)
    VALUES (?, ?, ?, ?, 49000, ?, 'service', 1, ?, ?, ?)`)
    .run(invoiceId, orderId, customerId, `TEST-P3-${seq}`, status, dueAt, dueAt - (30 + seq) * DAY, dueAt);
  return invoiceId;
}

function seedPayment(invoiceId: string, status: string, createdAt: number) {
  seq += 1;
  const id = crypto.randomUUID();
  database().query(`INSERT INTO payments (id, invoice_id, account_id, method, reference, status, created_at)
    VALUES (?, ?, ?, 'bank_transfer', ?, ?, ?)`)
    .run(id, invoiceId, customerId, `REF-P3-${seq}`, status, createdAt);
  return id;
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  accounts = await import('./accounts');
  ({ database, closeDatabase } = accounts);
  shop = await import('./shop');
  notifications = await import('./notifications');
  const db = database();
  customerId = Number(db.query("INSERT INTO accounts (email, password_hash, role, balance) VALUES ('perf3@example.test', 'test', 'customer', 0)")
    .run().lastInsertRowid);
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at, provision_config)
    VALUES ('perf3-product', 'hosting', 'game', 'Minecraft 2GB', '1 vCPU', '2 GB', '10 GB', '-', 49000, '["Singapore, SG"]', 1, 0, 0, '{"dockerImage":"img:1"}')`).run();
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
});

test('listAdminPaymentAttemptsForInvoices returns only requested invoices, oldest first', () => {
  const now = Date.now();
  const order = seedOrder();
  const invA = seedInvoice(order, 'unpaid', now);
  const invB = seedInvoice(order, 'unpaid', now);
  const invC = seedInvoice(order, 'unpaid', now);
  seedPayment(invA, 'rejected', now - 2 * DAY);
  seedPayment(invA, 'pending', now - DAY);
  seedPayment(invB, 'pending', now - DAY);
  seedPayment(invC, 'pending', now - DAY);

  const attempts = shop.listAdminPaymentAttemptsForInvoices([invA, invB, invA, 'not-an-id']);
  expect(attempts.length).toBe(3);
  expect(attempts.map((a) => a.invoice_id)).toEqual([invA, invA, invB]);
  expect(attempts[0].status).toBe('rejected');
  expect(shop.listAdminPaymentAttemptsForInvoices([])).toEqual([]);
  expect(shop.listAdminPaymentAttemptsForInvoices(['nope'])).toEqual([]);
});

test('adminCommerceSummaryCached honors TTL and access-bit keying', () => {
  const now = Date.now();
  const order = seedOrder();
  seedInvoice(order, 'paid', now - DAY);
  const first = shop.adminCommerceSummaryCached(now, { billing: true }, 10_000);
  seedInvoice(order, 'paid', now - DAY);
  // Within TTL: stale by design (badge/stats only).
  const cached = shop.adminCommerceSummaryCached(now + 5_000, { billing: true }, 10_000);
  expect(cached.invoicesTotal).toBe(first.invoicesTotal);
  // Different access bits never share a cached summary.
  const gated = shop.adminCommerceSummaryCached(now + 5_000, { billing: false }, 10_000);
  expect(gated.invoicesTotal).toBe(0);
  // Past TTL: fresh derivation.
  const fresh = shop.adminCommerceSummaryCached(now + 10_001, { billing: true }, 10_000);
  expect(fresh.invoicesTotal).toBe(first.invoicesTotal + 1);
});

test('listCustomerInvoices bounds settled history but always includes unpaid', () => {
  const now = Date.now();
  // Fresh account so earlier tests' invoices don't fill the window.
  const heavyId = Number(database().query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES ('perf3-heavy@example.test', 'test', 'customer', 0)")
    .run().lastInsertRowid);
  const savedCustomerId = customerId;
  customerId = heavyId;
  const order = seedOrder();
  const paidIds: string[] = [];
  for (let i = 0; i < 10; i++) paidIds.push(seedInvoice(order, 'paid', now - i * DAY));
  const unpaidIds: string[] = [];
  for (let i = 0; i < 3; i++) unpaidIds.push(seedInvoice(order, 'unpaid', now - (100 + i) * DAY));

  const rows = shop.listCustomerInvoices(heavyId, 5);
  customerId = savedCustomerId;
  const ids = new Set(rows.map((r) => r.id));
  // 5 most recent overall (all paid) + 3 old unpaid outside window.
  for (const id of unpaidIds) expect(ids.has(id)).toBe(true);
  for (const id of paidIds.slice(0, 5)) expect(ids.has(id)).toBe(true);
  expect(ids.has(paidIds[9])).toBe(false);
  expect(rows.filter((r) => r.status === 'unpaid').length).toBeGreaterThanOrEqual(3);
  // Due-date descending order preserved.
  const dues = rows.map((r) => r.due_at);
  expect(dues).toEqual([...dues].sort((a, b) => b - a));
});

test('expirePendingPayments chunks and is idempotent', async () => {
  const now = Date.now();
  const order = seedOrder();
  const invoice = seedInvoice(order, 'unpaid', now);
  for (let i = 0; i < 7; i++) seedPayment(invoice, 'pending', now - 30 * DAY);
  seedPayment(invoice, 'pending', now - DAY); // fresh: stays
  seedPayment(invoice, 'confirmed', now - 30 * DAY); // not pending: stays

  expect(shop.expirePendingPayments(now, 2)).toBe(7);
  expect(shop.expirePendingPayments(now, 2)).toBe(0);
  const remaining = database().query<{ n: number }, [number]>(
    "SELECT COUNT(*) n FROM payments WHERE status = 'pending' AND created_at < ?",
  ).get(now - 7 * DAY);
  expect(remaining?.n).toBe(0);

  for (let i = 0; i < 5; i++) seedPayment(invoice, 'pending', now - 30 * DAY);
  expect(await shop.expirePendingPaymentsChunked(now, 2, 0)).toBe(5);
});

test('purgeExpiredAuthTokens chunks across tables and keeps fresh rows', async () => {
  const now = Date.now();
  const db = database();
  for (let i = 0; i < 5; i++) {
    db.query('INSERT INTO sessions (token_hash, account_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
      .run(`p3-expired-${i}`.padEnd(64, '0'), customerId, now - DAY, now - 2 * DAY);
    db.query('INSERT INTO login_history (account_id, token_hash, created_at) VALUES (?, ?, ?)')
      .run(customerId, `p3-lh-${i}`, now - 400 * DAY);
    db.query("INSERT INTO email_logs (recipient, subject, status, created_at) VALUES ('a@b.c', 'p3-old', 'sent', ?)")
      .run(now - 400 * DAY);
  }
  db.query('INSERT INTO sessions (token_hash, account_id, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run('p3-valid'.padEnd(64, '0'), customerId, now + DAY, now);
  db.query('INSERT INTO login_history (account_id, token_hash, created_at) VALUES (?, ?, ?)')
    .run(customerId, 'p3-lh-fresh', now);

  const purged = accounts.purgeExpiredAuthTokens(now, 2);
  expect(purged).toBeGreaterThanOrEqual(15);
  expect(db.query<{ n: number }, []>("SELECT COUNT(*) n FROM sessions WHERE token_hash LIKE 'p3-expired%'").get()?.n).toBe(0);
  expect(db.query<{ n: number }, []>("SELECT COUNT(*) n FROM sessions WHERE token_hash LIKE 'p3-valid%'").get()?.n).toBe(1);
  expect(db.query<{ n: number }, []>("SELECT COUNT(*) n FROM login_history WHERE token_hash = 'p3-lh-fresh'").get()?.n).toBe(1);
  expect(db.query<{ n: number }, []>("SELECT COUNT(*) n FROM email_logs WHERE subject = 'p3-old'").get()?.n).toBe(0);
  // Second run (async variant): nothing left to purge from this seed.
  expect(await accounts.purgeExpiredAuthTokensChunked(now, 2, 0)).toBe(0);
});

test('durable email outbox: queued mail persists and resumes after restart', async () => {
  const db = database();
  // Normal enqueue path persists then drains (SMTP unconfigured in
  // tests: the attempt is logged as failed, row still consumed).
  notifications.enqueueCustomerEmailBilingual(customerId, 'P3-OUTBOX-1', 'P3-OUTBOX-1', 'body', 'body');
  await notifications.customerEmailQueueDrained();
  expect(db.query<{ n: number }, []>(
    "SELECT COUNT(*) n FROM email_logs WHERE subject LIKE 'P3-OUTBOX-1%'").get()?.n).toBe(1);
  expect(db.query<{ n: number }, []>('SELECT COUNT(*) n FROM pending_customer_emails').get()?.n).toBe(0);

  // Simulate a previous process that persisted mail and died before
  // dispatch: resume must drain it without any new enqueue.
  db.query(`INSERT INTO pending_customer_emails
    (id, account_id, vi_subject, en_subject, vi_body, en_body, path, created_at)
    VALUES (?, ?, 'P3-OUTBOX-LEFTOVER', 'P3-OUTBOX-LEFTOVER', 'body', 'body', NULL, ?)`)
    .run(crypto.randomUUID(), customerId, Date.now());
  notifications.resumeCustomerEmailQueue();
  await notifications.customerEmailQueueDrained();
  expect(db.query<{ n: number }, []>(
    "SELECT COUNT(*) n FROM email_logs WHERE subject LIKE 'P3-OUTBOX-LEFTOVER%'").get()?.n).toBe(1);
  expect(db.query<{ n: number }, []>('SELECT COUNT(*) n FROM pending_customer_emails').get()?.n).toBe(0);
  expect(notifications.customerEmailQueueDepth()).toBe(0);
});

test('hashed Monaco asset + immutable _astro wiring stays in place', () => {
  const root = join(import.meta.dir, '..');
  const config = readFileSync(join(root, 'astro.config.mjs'), 'utf8');
  expect(config).toContain('/_astro/monaco-editor.${hash(css)}.css');
  expect(config).toContain('/__micahost_monaco_css__');
  const host = readFileSync(join(root, 'src/lib/monaco-host.ts'), 'utf8');
  expect(host).toContain("link.href = '/__micahost_monaco_css__'");
  for (const caddy of ['deploy/oracle/Caddyfile', 'deploy/docker/Caddyfile']) {
    const text = readFileSync(join(root, caddy), 'utf8');
    expect(text).toContain('handle /_astro/*');
    expect(text).toContain('max-age=31536000, immutable');
  }
  const fragment = readFileSync(join(root, 'src/pages/plan-cards/[category].astro'), 'utf8');
  expect(fragment).toContain("'cache-control': 'private, no-cache'");
  expect(fragment).toContain('if-none-match');
});
