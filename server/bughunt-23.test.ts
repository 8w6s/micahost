import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { Database } from 'bun:sqlite';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Bughunt23 (2026-12-27): adversarial pass over the perf3 surfaces —
 * TTL caches, email outbox claim/crash, chunked expire/purge, ETag
 * fragment, Monaco hash, invoice caps.
 */
const dbPath = join(tmpdir(), `micahost-hunt23-${crypto.randomUUID()}.sqlite`);
const DAY = 86_400_000;
let accounts: typeof import('./accounts');
let shop: typeof import('./shop');
let notifications: typeof import('./notifications');
let launch: typeof import('./launch-readiness');
let customerId: number;
let seq = 0;

function seedOrder(productName = 'Minecraft 2GB') {
  seq += 1;
  const orderId = crypto.randomUUID();
  accounts.database().query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'hunt23-product', ?, 'hosting', 'game', 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', 1, 49000, 49000, 'active', ?)`)
    .run(orderId, customerId, productName, Date.now() - 40 * DAY);
  return orderId;
}

function seedInvoice(orderId: string, status: string, dueAt: number) {
  seq += 1;
  const invoiceId = crypto.randomUUID();
  accounts.database().query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end)
    VALUES (?, ?, ?, ?, 49000, ?, 'service', 1, ?, ?, ?)`)
    .run(invoiceId, orderId, customerId, `TEST-H23-${seq}`, status, dueAt, dueAt - (30 + seq) * DAY, dueAt);
  return invoiceId;
}

function seedPayment(invoiceId: string, status: string, createdAt: number) {
  seq += 1;
  const id = crypto.randomUUID();
  accounts.database().query(`INSERT INTO payments (id, invoice_id, account_id, method, reference, status, created_at)
    VALUES (?, ?, ?, 'bank_transfer', ?, ?, ?)`)
    .run(id, invoiceId, customerId, `REF-H23-${seq}`, status, createdAt);
  return id;
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  accounts = await import('./accounts');
  accounts.closeDatabase();
  process.env.MICAHOST_DB = dbPath;
  const db = accounts.database();
  shop = await import('./shop');
  notifications = await import('./notifications');
  launch = await import('./launch-readiness');
  customerId = Number(db.query("INSERT INTO accounts (email, password_hash, role, balance) VALUES ('hunt23@example.test', 'test', 'customer', 0)")
    .run().lastInsertRowid);
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at, provision_config)
    VALUES ('hunt23-product', 'hosting', 'game', 'Minecraft 2GB', '1 vCPU', '2 GB', '10 GB', '-', 49000, '["Singapore, SG"]', 1, 0, 0, '{"dockerImage":"img:1"}')`).run();
});

afterAll(() => {
  accounts.closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
});

test('admin attempts are capped per invoice (latest 50) with the true total', () => {
  const now = Date.now();
  const order = seedOrder();
  const invoice = seedInvoice(order, 'unpaid', now);
  const ids: string[] = [];
  for (let i = 0; i < 60; i++) ids.push(seedPayment(invoice, 'rejected', now - (60 - i) * 1000));

  const attempts = shop.listAdminPaymentAttemptsForInvoices([invoice]);
  expect(attempts.length).toBe(50);
  // Latest 50, presented oldest-first; the pending/latest attempt is in.
  expect(attempts[0].id).toBe(ids[10]);
  expect(attempts[49].id).toBe(ids[59]);
  expect(attempts[0].attempt_total).toBe(60);

  // Customer display path caps the same way when a limit is passed,
  // while the unbounded call (NOWPayments webhook pending lookup)
  // still sees every attempt.
  const capped = shop.listInvoicePaymentAttempts(invoice, customerId, 50);
  expect(capped.length).toBe(50);
  expect(capped[0].attempt_total).toBe(60);
  expect(shop.listInvoicePaymentAttempts(invoice).length).toBe(60);
});

test('customer invoice window tie-breaks same-due rows deterministically', () => {
  const now = Date.now();
  const heavyId = Number(accounts.database().query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES ('hunt23-tie@example.test', 'test', 'customer', 0)")
    .run().lastInsertRowid);
  const saved = customerId;
  customerId = heavyId;
  const order = seedOrder();
  const ids = [0, 1, 2].map(() => seedInvoice(order, 'paid', now));
  customerId = saved;
  const rows = shop.listCustomerInvoices(heavyId, 2);
  expect(rows.map((r) => r.id)).toEqual([ids[2], ids[1]]);
});

test('summary cache returns copies, not the cached object', () => {
  const now = Date.now();
  const first = shop.adminCommerceSummaryCached(now, { billing: true }, 60_000);
  const total = first.invoicesTotal;
  first.invoicesTotal = total + 999;
  const second = shop.adminCommerceSummaryCached(now + 1_000, { billing: true }, 60_000);
  expect(second.invoicesTotal).toBe(total);
});

test('summary demo exclusion stays correct past the inline-id threshold', () => {
  const now = Date.now();
  const db = accounts.database();
  const before = shop.adminCommerceSummary(now, { billing: true, services: true });
  // 501 legacy DEMO orders (past the inline threshold): their
  // invoices must stay excluded via the subquery fallback.
  db.transaction(() => {
    for (let i = 0; i < 501; i++) {
      const orderId = seedOrder(`DEMO legacy ${i}`);
      seedInvoice(orderId, 'paid', now - DAY);
    }
  }).immediate();
  const realOrder = seedOrder();
  seedInvoice(realOrder, 'paid', now - DAY);
  const after = shop.adminCommerceSummary(now, { billing: true, services: true });
  expect(after.invoicesTotal).toBe(before.invoicesTotal + 1);
  expect(after.invoicesPaidCount).toBe(before.invoicesPaidCount + 1);
});

test('fresh launch-readiness collect seeds the TTL cache', () => {
  const fresh = launch.collectLaunchReadiness();
  const cached = launch.collectLaunchReadinessCached(60_000);
  expect(cached).toBe(fresh);
});

test('outbox flush failure backs off instead of blocking every enqueue', async () => {
  const db = accounts.database();
  // Quiesce background email flushes, then take the write lock with a
  // busy_timeout: a bare locker (timeout 0) flakes with instant
  // SQLITE_BUSY if any transient writer (buffered flush/retry timer
  // from an earlier test) holds the lock at this instant — that is
  // what failed CI on the ux15 push (0.47ms, line of the UPDATE).
  await notifications.customerEmailQueueDrained();
  // Bughunt51: lock the file the live connection actually has open
  // (PRAGMA database_list), not the assumed dbPath — CI 52107489231
  // failed "no such table: accounts" because the singleton was on
  // another file and dbPath was a fresh empty DB.
  const livePath = db.query<{ file: string }, []>('PRAGMA database_list').get()?.file || dbPath;
  const locker = new Database(livePath);
  locker.run('PRAGMA busy_timeout = 5000');
  locker.run('BEGIN IMMEDIATE');
  locker.query('UPDATE accounts SET balance = balance WHERE id = ?').run(customerId);
  db.run('PRAGMA busy_timeout = 100');
  let elapsed = 0;
  try {
    const started = performance.now();
    for (let i = 0; i < 60; i++) {
      notifications.enqueueCustomerEmailBilingual(
        customerId, `H23-LOCK-${i}`, `H23-LOCK-${i}`, 'body', 'body');
    }
    elapsed = performance.now() - started;
    // One failed flush (~100ms busy_timeout), not one per enqueue
    // past the batch size (which blocked ~1.1s here, 5s each in prod).
    expect(elapsed).toBeLessThan(600);
  } finally {
    locker.run('ROLLBACK');
    locker.close();
    db.run('PRAGMA busy_timeout = 5000');
  }
  await notifications.customerEmailQueueDrained();
  const count = db.query<{ n: number }, []>(
    "SELECT COUNT(*) n FROM email_logs WHERE subject LIKE 'H23-LOCK-%'").get()?.n ?? 0;
  expect(count).toBe(60);
  expect(notifications.customerEmailQueueDepth()).toBe(0);
});

test('perf3 wiring guards: ETag build stamp, Caddy 2xx-only immutable, Monaco fail-loud', () => {
  const root = join(import.meta.dir, '..');
  const fragment = readFileSync(join(root, 'src/pages/plan-cards/[category].astro'), 'utf8');
  // A deploy that only changes card markup/i18n/pricing code must
  // change the ETag, or browsers revalidate to 304 forever.
  expect(fragment).toContain('MICAHOST_PLAN_FRAGMENT_BUILD');
  expect(fragment).toContain("'*'");
  const config = readFileSync(join(root, 'astro.config.mjs'), 'utf8');
  expect(config).toContain('MICAHOST_PLAN_FRAGMENT_BUILD');
  // Missing placeholder / unrewritten codicon URL must fail the
  // build, not ship an unstyled editor.
  expect(config).toContain('throw new Error');
  for (const caddy of ['deploy/oracle/Caddyfile', 'deploy/docker/Caddyfile']) {
    const text = readFileSync(join(root, caddy), 'utf8');
    // Immutable only on success (a cached immutable 404 for a
    // hashed asset survives rollback), and deferred so it overrides
    // the app's max-age=0 instead of being overwritten by it.
    expect(text).toContain('match status 2xx');
  }
});
