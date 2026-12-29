import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Bughunt 22 (newest surfaces): a11y select/tabs/drawer, code metering,
 * plan cards, interest, snap pending, world import. Adversarial pass
 * over the fixes that landed after bughunt21 (a11y series + fd5bfcb
 * code pay-by-run) plus the surfaces they interact with.
 */
const dbPath = join(tmpdir(), `micahost-bughunt22-${crypto.randomUUID()}.sqlite`);
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);
let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let sleep: typeof import('./shop/sleep');
let pub: typeof import('./publish');
let snap: typeof import('./micasnap');
let accountId: number;
let nodeId: string;
const containers = new Map<string, string>();

function fakeDeps(): import('./shop/sleep').SleepDeps {
  return {
    inspect: async (_node, containerId) => ({
      id: containerId, name: containerId,
      state: (containers.get(containerId) ?? 'exited') as never,
      statusText: '', startedAt: new Date(T0).toISOString(), image: 'test',
      ipAddress: '', cpuPercent: 1, memoryUsedBytes: 0, memoryLimitBytes: 0,
      netRxBytes: 0, netTxBytes: 0, hostPort: 25565, containerPort: 25565,
    }),
    power: async (_node, containerId, action) => {
      containers.set(containerId, action === 'start' ? 'running' : 'exited');
    },
    logs: async () => '',
    queryPlayers: async () => 1,
    sendCommand: async () => {},
    notify: () => {},
    discordWake: () => {},
  };
}

function insertCodeService(opts: {
  productId: string; monthly: number; ram?: string; running?: boolean;
  balance?: number; expiresAt?: number;
}) {
  const db = database();
  try { db.query('UPDATE service_sleep_settings SET enabled = 0').run(); } catch {}
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  const containerId = `ctr-${serviceId.slice(0, 8)}`;
  db.query('UPDATE accounts SET balance = ? WHERE id = ?')
    .run(opts.balance ?? 100_000, accountId);
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, 'Discord Bot', 'hosting', 'code', 'SG', '25%', ?, '2 GB', 1, ?, ?, 'active', ?)`)
    .run(orderId, accountId, opts.productId, opts.ram ?? '512 MB',
      opts.monthly, opts.monthly, T0);
  const expiresAt = opts.expiresAt ?? T0 + 30 * DAY;
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, docker_container_id, infra_node_id, ip_address)
    VALUES (?, ?, ?, 'Discord Bot', 'hosting', 'code', 'SG', '25%', ?, '2 GB', 'active', ?, ?, ?, ?, '127.0.0.1')`)
    .run(serviceId, orderId, accountId, opts.ram ?? '512 MB', T0, expiresAt,
      containerId, nodeId);
  db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, due_at, paid_at, period_start, period_end)
    VALUES (?, ?, ?, ?, ?, 'paid', ?, ?, ?, ?)`)
    .run(crypto.randomUUID(), orderId, accountId,
      `MICA-H22-${serviceId.slice(0, 6)}`, opts.monthly,
      T0, T0, T0, expiresAt);
  containers.set(containerId, opts.running ? 'running' : 'exited');
  return { serviceId, orderId, containerId };
}

function insertProduct(id: string, provision: object, monthly = 9_000, enabled = 1) {
  database().query(`INSERT OR REPLACE INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', 'code', ?, '-', '512 MB', '-', '-', ?, '[]', ?, 0, ?, 0)`)
    .run(id, `Plan ${id}`, monthly, enabled, JSON.stringify(provision));
}

const balance = () => database().query<{ balance: number }, [number]>(
  'SELECT balance FROM accounts WHERE id = ?').get(accountId)!.balance;

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  sleep = await import('./shop/sleep');
  pub = await import('./publish');
  snap = await import('./micasnap');
  const db = database();
  accountId = Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES ('h22@example.test', 'test', 'customer', 100000)",
  ).run().lastInsertRowid);
  nodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, enabled, created_at, updated_at)
    VALUES (?, 'h22-node', 'docker', 'unix:///tmp/docker.sock', 1, 0, 0)`).run(nodeId);
  insertProduct('h22-code-mini-legacy', { codeEggId: 'discord-bot-node', codeTier: 'mini' });
  insertProduct('h22-code-free', { codeEggId: 'discord-bot-node', codeTier: 'free' }, 0);
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
});

/* ---------------- code metering (fd5bfcb follow-up) ---------------- */

test('diskDailyVnd(0) is 0, not a 1 VND/day charge', () => {
  expect(sleep.diskDailyVnd(0)).toBe(0);
  expect(sleep.diskDailyVnd(-5)).toBe(0);
  expect(sleep.diskDailyVnd(5_000)).toBe(167);
});

test('converting a code service to pay-by-run stores no game disk fee', async () => {
  const { serviceId } = insertCodeService({
    productId: 'h22-code-mini-legacy', monthly: 9_000, running: false,
  });
  const { status } = await sleep.convertToPayByPlay(
    serviceId, accountId, T0, fakeDeps());
  expect(status.hourlyPriceVnd).toBe(25);
  expect(status.spendingCapVnd).toBe(9_000);
  expect(status.diskFeeMonthlyVnd).toBe(0);
  expect(status.diskDailyVnd).toBe(0);
  const row = database().query<{ disk_fee_monthly_vnd: number | null }, [string]>(
    'SELECT disk_fee_monthly_vnd FROM service_sleep_settings WHERE service_id = ?',
  ).get(serviceId);
  expect(row?.disk_fee_monthly_vnd ?? 0).toBe(0);
});

test('legacy stored derived disk fee on a code service never charges', async () => {
  const { serviceId } = insertCodeService({
    productId: 'h22-code-mini-legacy', monthly: 9_000, running: false,
  });
  await sleep.convertToPayByPlay(serviceId, accountId, T0, fakeDeps());
  // Row converted before fd5bfcb: derived game disk fee was persisted.
  database().query(
    'UPDATE service_sleep_settings SET disk_fee_monthly_vnd = 1500 WHERE service_id = ?',
  ).run(serviceId);
  const status = sleep.getSleepStatus(serviceId, T0)!;
  expect(status.diskFeeMonthlyVnd).toBe(0);
  expect(status.diskDailyVnd).toBe(0);
  const before = balance();
  await sleep.runSleepTick(T0 + 3 * DAY, fakeDeps());
  expect(balance()).toBe(before);
  const disk = database().query<{ total: number }, [string]>(
    "SELECT COALESCE(SUM(amount_vnd),0) AS total FROM service_usage_ledger WHERE service_id = ? AND kind = 'disk'",
  ).get(serviceId);
  expect(disk?.total ?? 0).toBe(0);
});

test('free code tier converted to pay-by-run is never charged disk', async () => {
  const { serviceId } = insertCodeService({
    productId: 'h22-code-free', monthly: 0, ram: '256 MB', running: false,
  });
  // Round6: new free-tier conversions are refused (infinite free);
  // a legacy row converted before that guard still never pays disk.
  await expect(sleep.convertToPayByPlay(serviceId, accountId, T0, fakeDeps()))
    .rejects.toThrow(/Free/);
  sleep.ensureSleepSchema(database());
  database().query(
    `INSERT OR REPLACE INTO service_sleep_settings
       (service_id, enabled, billing_type, updated_at) VALUES (?, 1, 'pay_by_play', ?)`,
  ).run(serviceId, T0);
  const status = sleep.getSleepStatus(serviceId, T0)!;
  expect(status.hourlyPriceVnd).toBe(0);
  expect(status.diskFeeMonthlyVnd).toBe(0);
  expect(status.diskDailyVnd).toBe(0);
  const before = balance();
  await sleep.runSleepTick(T0 + 5 * DAY, fakeDeps());
  expect(balance()).toBe(before);
});

test('code session started at the old game rate meters at the tier rate', async () => {
  const { serviceId } = insertCodeService({
    productId: 'h22-code-mini-legacy', monthly: 9_000, running: true,
  });
  await sleep.setSleepSettings(serviceId, accountId, { enabled: true }, T0, fakeDeps());
  // Session snapshot taken before fd5bfcb: 512MB game ladder = 50/h.
  database().query(
    'UPDATE service_sleep_settings SET awake_hourly_price_vnd = 50 WHERE service_id = ?',
  ).run(serviceId);
  const before = balance();
  await sleep.runSleepTick(T0 + 15 * 60_000, fakeDeps());
  // Mini tier: ceil(25 * 15 / 60) = 7, not ceil(50 * 15 / 60) = 13.
  expect(before - balance()).toBe(7);
});

/* ---------------- interest ---------------- */

test('interest: owning the plan pay-by-play past expires_at still blocks', () => {
  insertProduct('h22-int-code', { codeTier: 'mini' }, 9_000, 0);
  const { serviceId } = insertCodeService({
    productId: 'h22-int-code', monthly: 9_000,
    expiresAt: Date.now() - DAY, // pay-by-play has no monthly clock
  });
  sleep.ensureSleepSchema(database());
  database().query(`INSERT OR REPLACE INTO service_sleep_settings
    (service_id, enabled, billing_type, updated_at) VALUES (?, 1, 'pay_by_play', ?)`)
    .run(serviceId, Date.now());
  expect(() => pub.registerInterest(accountId, 'h22-int-code', 'monthly'))
    .toThrow(/đang dùng gói này/);
});

test('interest: stale pending notify claim is retried, not stuck forever', async () => {
  insertProduct('h22-int-open', {
    codeTier: 'standard', codeEggId: 'node', dockerImage: 'example/node:22.0',
  }, 19_000, 1);
  // Bughunt26: sales-open notify requires an orderable plan (location).
  database().query(
    `UPDATE catalog_products SET locations = '["Singapore, SG"]' WHERE id = 'h22-int-open'`,
  ).run();
  const other = Number(database().query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES ('h22b@example.test', 'test', 'customer', 0)",
  ).run().lastInsertRowid);
  pub.ensurePublishSchema(database());
  const now = Date.now();
  const id = crypto.randomUUID();
  database().query(`INSERT INTO plan_interest
    (id, account_id, product_id, product_name, panel_type, billing_type, status, notify_channel, notified_at, created_at, updated_at)
    VALUES (?, ?, 'h22-int-open', 'Plan h22-int-open', 'code', 'monthly', 'notified', 'pending', ?, ?, ?)`)
    .run(id, other, now - 2 * 3_600_000, now - 3 * 3_600_000, now - 2 * 3_600_000);
  const seen: string[] = [];
  const notified = await pub.notifyInterestIfSalesOpen({
    now,
    notifier: async (entry) => { seen.push(entry.id); return true; },
  });
  expect(seen).toContain(id);
  expect(notified.some((e) => e.id === id && e.notify_channel === 'email')).toBe(true);
});

/* ---------------- snap pending ---------------- */

test('snap pending: latest row wins created_at ties (rowid tiebreak)', () => {
  snap.ensurePendingImportSchema();
  const serviceId = crypto.randomUUID();
  const at = Date.now();
  const insert = (status: string, finished: number | null) => database().query(
    `INSERT INTO snap_pending_imports
     (id, service_id, account_id, file_path, status, created_at, expires_at, finished_at)
     VALUES (?, ?, ?, '/nonexistent/x.micasnap', ?, ?, ?, ?)`,
  ).run(crypto.randomUUID(), serviceId, accountId, status, at, at + DAY, finished);
  insert('done', at);
  insert('queued', null);
  expect(snap.getPendingSnapshotImport(serviceId, at)?.status).toBe('queued');
  database().query('DELETE FROM snap_pending_imports WHERE service_id = ?')
    .run(serviceId);
});

test('snap pending: requeue backoff row is skipped until retry time', async () => {
  snap.ensurePendingImportSchema();
  const serviceId = crypto.randomUUID();
  const now = Date.now();
  database().query(
    `INSERT INTO snap_pending_imports
     (id, service_id, account_id, file_path, status, created_at, expires_at, retry_after)
     VALUES (?, ?, ?, '/nonexistent/x.micasnap', 'queued', ?, ?, ?)`,
  ).run(crypto.randomUUID(), serviceId, accountId, now, now + DAY, now + 600_000);
  const counts = await snap.runPendingSnapshotImports(now);
  expect(counts.ran).toBe(0);
  expect(counts.failed).toBe(0);
  const row = database().query<{ status: string }, [string]>(
    'SELECT status FROM snap_pending_imports WHERE service_id = ?',
  ).get(serviceId);
  expect(row?.status).toBe('queued');
});

/* ---------------- a11y / plan-card static guards ---------------- */

const read = (path: string) =>
  readFileSync(new URL(path, import.meta.url), 'utf8');

test('a11y select forwards required/invalid/describedby, clears stale activedescendant', () => {
  const select = read('../src/lib/custom-select.ts');
  expect(select).toContain("'aria-required'");
  expect(select).toContain("'aria-invalid'");
  expect(select).toContain("'aria-describedby'");
  expect(select).toContain("removeAttribute('aria-activedescendant')");
  // Mouse highlight must move activedescendant too, not just the class.
  expect(select).toMatch(/onMouseMove[\s\S]{0,600}aria-activedescendant/);
});

test('a11y drawer delayed focus does not fire after close; tabbar-more keyboard opens with focus', () => {
  for (const file of ['../src/components/Workspace.astro',
    '../src/components/PanelWorkspaceFrame.astro']) {
    const text = read(file);
    expect(text).toMatch(/setTimeout\(\(\) => \{\s*if \(!sidebar\?\.classList\.contains\('is-open'\)\) return;/);
  }
  const panel = read('../src/components/PanelWorkspaceFrame.astro');
  expect(panel).toMatch(/\[data-tabbar-more\]'\)\?\.addEventListener\('click', \(event\) => \{[\s\S]{0,300}detail === 0/);
});

test('a11y editor tabs: close out of tab order, Delete closes, focus restored', () => {
  const panel = read('../src/components/GameServerPanel.astro');
  expect(panel).toContain('close.tabIndex = -1');
  expect(panel).toContain("event.key === 'Delete'");
  expect(panel).toMatch(/closeEditorTab[\s\S]{0,4000}mp-editor-tab\.is-active/);
});

test('a11y gateway panels only claim tabpanel when tabs render', () => {
  const customer = read('../src/components/CustomerWorkspace.astro');
  expect(customer).toContain('showGatewayTabs');
  expect(customer).not.toContain('role="tabpanel" id="gw-panel-bank"');
});

test('plan cards: rows scoped to list, show-more focus rescue, code tier pricing', () => {
  const home = read('../src/pages/index.astro');
  expect(home).toContain("planList?.querySelectorAll<HTMLElement>('[data-kind]')");
  expect(home).not.toContain("document.querySelectorAll<HTMLElement>('[data-kind]')");
  expect(home).toMatch(/moreButton[\s\S]{0,600}\.focus\(\)/);
  const card = read('../src/components/PlanCard.astro');
  expect(card).toContain('codeTierHourlyVnd');
});
