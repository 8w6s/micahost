import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';

/**
 * Bughunt 21 (perf2 surfaces): billing sweep chunking, admin summary,
 * home plan-cards, Monaco deferred CSS.
 */
const dbPath = join(tmpdir(), `micahost-bughunt21-${crypto.randomUUID()}.sqlite`);
const DAY = 86_400_000;
let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let shop: typeof import('./shop');
let notifications: typeof import('./notifications');
let customerId: number;
let otherId: number;
let seq = 0;

function seedOrder(status = 'active') {
  seq += 1;
  const orderId = crypto.randomUUID();
  database().query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'h21-product', 'Minecraft 2GB', 'hosting', 'game', 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', 1, 49000, 49000, ?, ?)`)
    .run(orderId, customerId, status, Date.now() - 40 * DAY);
  return orderId;
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  process.env.TMPDIR = process.env.TMPDIR ?? tmpdir();
  ({ database, closeDatabase } = await import('./accounts'));
  shop = await import('./shop');
  notifications = await import('./notifications');
  const db = database();
  customerId = Number(db.query("INSERT INTO accounts (email, password_hash, role, balance) VALUES ('h21@example.test', 'test', 'customer', 0)")
    .run().lastInsertRowid);
  otherId = Number(db.query("INSERT INTO accounts (email, password_hash, role, balance) VALUES ('h21-other@example.test', 'test', 'customer', 0)")
    .run().lastInsertRowid);
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at, provision_config)
    VALUES ('h21-product', 'hosting', 'game', 'Minecraft 2GB', '1 vCPU', '2 GB', '10 GB', '-', 49000, '["Singapore, SG"]', 1, 0, 0, '{"dockerImage":"img:1"}')`).run();
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
});

test('core-stop rotation eventually re-dispatches every suspended service', async () => {
  const now = Date.now();
  const ids: string[] = [];
  // 12 suspended services, distinct expiry => deterministic rotation order.
  // docker_container_id + missing infra node => every dispatch records a
  // failure event, so dispatch counts are observable.
  for (let i = 0; i < 12; i++) {
    const serviceId = crypto.randomUUID();
    ids.push(serviceId);
    database().query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, docker_container_id, infra_node_id)
      VALUES (?, ?, ?, 'Minecraft 2GB', 'hosting', 'game', 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', 'suspended', ?, ?, 'h21-container', ?)`)
      .run(serviceId, seedOrder(), customerId, now - 40 * DAY, now - (30 - i) * DAY, crypto.randomUUID());
  }
  for (let run = 0; run < 6; run++) {
    const result = await shop.runBillingSweepChunked({
      now, chunkSize: 10, yieldMs: 0, coreStopLimit: 5,
    });
    expect(result.coreStopsQueued).toBe(5);
    await shop.corePowerSyncQueueDrained();
  }
  const counts = ids.map((id) => database()
    .query<{ n: number }, [string]>('SELECT COUNT(*) n FROM service_events WHERE service_id = ?')
    .get(id)?.n ?? 0);
  // 6 runs x 5 slots = 30 dispatches over 12 services: a fair rotation
  // reaches everyone at least twice; no slice may starve after run 1.
  expect(Math.min(...counts)).toBeGreaterThanOrEqual(2);
});

test('stranded partials split across chunks credit every account group', async () => {
  const db = database();
  const orderId = seedOrder('cancelled');
  const invoiceId = crypto.randomUUID();
  db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end)
    VALUES (?, ?, ?, 'H21-STRANDED', 30000, 'cancelled', 'service', 1, ?, ?, ?)`)
    .run(invoiceId, orderId, customerId, Date.now() - DAY, Date.now() - 40 * DAY, Date.now() - 10 * DAY);
  db.run(`CREATE TABLE IF NOT EXISTS gateway_payment_ledger (
    id TEXT PRIMARY KEY, provider TEXT NOT NULL, external_id TEXT NOT NULL,
    invoice_id TEXT NOT NULL, account_id INTEGER NOT NULL, amount_vnd INTEGER NOT NULL,
    disposition TEXT NOT NULL, created_at INTEGER NOT NULL,
    UNIQUE (provider, external_id))`);
  db.query(`INSERT INTO gateway_payment_ledger (id, provider, external_id, invoice_id, account_id, amount_vnd, disposition, created_at)
    VALUES (?, 'sepay', 'h21-ext-a', ?, ?, 10000, 'partial', ?), (?, 'sepay', 'h21-ext-b', ?, ?, 20000, 'partial', ?)`)
    .run(crypto.randomUUID(), invoiceId, customerId, Date.now(), crypto.randomUUID(), invoiceId, otherId, Date.now());

  // chunkSize 1 forces the two (invoice, account) groups into separate
  // chunks; disposition updates must not swallow the second group.
  await shop.runBillingSweepChunked({ now: Date.now(), chunkSize: 1, yieldMs: 0 });
  const balance = (id: number) => db.query<{ balance: number }, [number]>(
    'SELECT balance FROM accounts WHERE id = ?').get(id)?.balance;
  expect(balance(customerId)).toBe(10_000);
  expect(balance(otherId)).toBe(20_000);
  expect(db.query<{ n: number }, [string]>(
    "SELECT COUNT(*) n FROM gateway_payment_ledger WHERE invoice_id = ? AND disposition = 'partial'")
    .get(invoiceId)?.n).toBe(0);
});

test('adminCommerceSummary fails closed without explicit access flags', () => {
  const summary = (shop.adminCommerceSummary as (now: number) => ReturnType<typeof shop.adminCommerceSummary>)(Date.now());
  expect(summary.ordersTotal).toBe(0);
  expect(summary.invoicesTotal).toBe(0);
  expect(summary.servicesTotal).toBe(0);
  expect(summary.catalogTotal).toBe(0);
});

test('home plans order is deterministic across pages for tied price/name', async () => {
  const db = database();
  // Insert in reverse id order with identical kind/price/name: offset
  // pagination must not depend on SQLite tie order between requests.
  for (const id of ['h21-tie-c', 'h21-tie-b', 'h21-tie-a']) {
    db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at, provision_config)
      VALUES (?, 'hosting', 'game', 'Tie Plan', '1 vCPU', '2 GB', '10 GB', '-', 99000, '["Singapore, SG"]', 1, 0, 0, '{"dockerImage":"img:1"}')`)
      .run(id);
  }
  const { loadHomePlans } = await import('../src/lib/home-plans');
  const tieIds = loadHomePlans().byCategory.game
    .map((plan) => plan.id)
    .filter((id) => id.startsWith('h21-tie-'));
  expect(tieIds).toEqual(['h21-tie-a', 'h21-tie-b', 'h21-tie-c']);
});

test('recent service history is not starved by one chatty service', () => {
  const db = database();
  const now = Date.now();
  const mkService = (name: string) => {
    const serviceId = crypto.randomUUID();
    db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at)
      VALUES (?, ?, ?, ?, 'hosting', 'game', 'Singapore, SG', '1 vCPU', '2 GB', '10 GB', 'active', ?, ?)`)
      .run(serviceId, seedOrder(), customerId, name, now - DAY, now + DAY);
    return serviceId;
  };
  const chatty = mkService('H21 Chatty');
  const quiet = mkService('H21 Quiet');
  const insertEvent = db.query(
    "INSERT INTO service_events (service_id, event_type, note, created_at) VALUES (?, 'status', ?, ?)");
  // Chatty service owns the newest 1300 events (> 20*60 fetch window);
  // the quiet service's latest event is just older than all of them.
  db.transaction(() => {
    insertEvent.run(quiet, 'quiet latest', now - 2_000_000);
    for (let i = 0; i < 1300; i++) insertEvent.run(chatty, `chatty ${i}`, now - 1_000_000 + i);
  }).immediate();
  const history = shop.listRecentAdminServiceHistory(20);
  const names = history.map((entry) => entry.productName);
  expect(names).toContain('H21 Chatty');
  expect(names).toContain('H21 Quiet');
  expect(history.find((entry) => entry.productName === 'H21 Chatty')?.events.length).toBe(6);
});

test('monaco CSS injection retries after a load error', async () => {
  const host = await import('../src/lib/monaco-host') as unknown as {
    ensureMonacoCss?: (doc: unknown) => Promise<boolean>;
  };
  expect(typeof host.ensureMonacoCss).toBe('function');
  const links: Record<string, unknown>[] = [];
  const fakeDoc = {
    createElement: () => {
      const link: Record<string, unknown> = {};
      links.push(link);
      return link;
    },
    head: { appendChild: () => {} },
  };
  const first = host.ensureMonacoCss!(fakeDoc);
  expect(links.length).toBe(1);
  (links[0].onerror as () => void)();
  expect(await first).toBe(false);
  // A failed load must not latch: the next mount retries.
  const second = host.ensureMonacoCss!(fakeDoc);
  expect(links.length).toBe(2);
  (links[1].onload as () => void)();
  expect(await second).toBe(true);
  // Once loaded, no duplicate link.
  expect(await host.ensureMonacoCss!(fakeDoc)).toBe(true);
  expect(links.length).toBe(2);
});

test('buffered email logs survive a locked-DB flush failure', async () => {
  const db = database();
  const before = db.query<{ n: number }, []>(
    "SELECT COUNT(*) n FROM email_logs WHERE subject LIKE 'H21-LOCK-%'").get()?.n ?? 0;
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
  locker.query("UPDATE accounts SET balance = balance WHERE id = ?").run(customerId);
  // Shorten busy_timeout so the locked flush fails fast in the test
  // (production value is 5s; the failure mode is identical).
  db.run('PRAGMA busy_timeout = 200');
  try {
    for (let i = 0; i < 50; i++) {
      notifications.enqueueCustomerEmailBilingual(
        customerId, `H21-LOCK-${i}`, `H21-LOCK-${i}`, 'body', 'body');
    }
    // Hold the lock past the flush attempt so it actually fails; the
    // buffered rows must be retried, not dropped.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
  } finally {
    locker.run('ROLLBACK');
    locker.close();
    db.run('PRAGMA busy_timeout = 5000');
  }
  await notifications.customerEmailQueueDrained();
  // Retry flush lands shortly after the lock clears.
  const deadline = Date.now() + 10_000;
  let count = before;
  while (Date.now() < deadline) {
    count = db.query<{ n: number }, []>(
      "SELECT COUNT(*) n FROM email_logs WHERE subject LIKE 'H21-LOCK-%'").get()?.n ?? 0;
    if (count - before >= 50) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  expect(count - before).toBe(50);
});
