import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Security round9 (performance): hot paths, N+1, unbounded queries,
 * cache stampede, memory leaks. Guard tests assert the bounded /
 * joined / grouped behavior, not timings.
 */
const dbPath = join(tmpdir(), `micahost-sec9-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
const DAY = 86_400_000;

let accounts: typeof import('./accounts');
let shop: typeof import('./shop');
let publish: typeof import('./publish');
let addons: typeof import('./modpack-installer');
let database: typeof import('./accounts').database;
let ownerId: number;
let nodeId: string;
let seq = 0;

function insertProduct(id: string, panelType: string, provisionConfig: Record<string, unknown>) {
  database().query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', ?, ?, '2 vCPU', '4 GB', '20 GB', '-', 49000, '[]', 1, 0, ?, ?)`)
    .run(id, panelType, id, JSON.stringify(provisionConfig), Date.now());
}

function insertOrderService(productId: string, panelType: string, ram: string, opts: {
  status?: string; expiresAt?: number; createdAt?: number;
} = {}) {
  const db = database();
  const now = Date.now();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, 'Svc', 'hosting', ?, 'SG', '2 vCPU', ?, '20 GB', 1, 49000, 49000, 'active', ?)`)
    .run(orderId, ownerId, productId, panelType, ram, opts.createdAt ?? now);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, docker_container_id, infra_node_id)
    VALUES (?, ?, ?, 'Svc', 'hosting', ?, 'SG', '2 vCPU', ?, '20 GB', ?, ?, ?, ?, ?)`)
    .run(serviceId, orderId, ownerId, panelType, ram, opts.status ?? 'active',
      opts.createdAt ?? now, opts.expiresAt ?? now + 30 * DAY,
      `ctr-${serviceId.slice(0, 8)}`, nodeId);
  return { orderId, serviceId };
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  accounts = await import('./accounts');
  ({ database } = accounts);
  shop = await import('./shop');
  publish = await import('./publish');
  addons = await import('./modpack-installer');
  const db = database();
  ownerId = Number(db.query("INSERT INTO accounts (email, password_hash, role) VALUES ('sec9-owner@example.test', 'x', 'customer')")
    .run().lastInsertRowid);
  nodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, enabled, created_at, updated_at)
    VALUES (?, 'agent-1', 'mica-agent', 'http://127.0.0.1:9710', 'x', 1, ?, ?)`)
    .run(nodeId, Date.now(), Date.now());
  publish.ensurePublishSchema(db);
});

afterAll(() => {
  addons.setModpackDepsForTests(null);
  accounts.closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('fold: ASCII fast path identical to full folding', async () => {
  const { foldSearchText } = await import('./search-fold');
  expect(foldSearchText('User123@Example.TEST')).toBe('user123@example.test');
  expect(foldSearchText('INV-2026-ABC')).toBe('inv-2026-abc');
  expect(foldSearchText('Đơn Hàng Đẹp')).toBe('don hang dep');
  expect(foldSearchText('Nguyễn Văn A')).toBe('nguyen van a');
  expect(foldSearchText('')).toBe('');
});

test('admin account options: capped newest-first, folded search reaches older', () => {
  const db = database();
  const ins = db.query("INSERT INTO accounts (email, password_hash, role, full_name) VALUES (?, 'x', 'customer', ?)");
  db.transaction(() => {
    for (let i = 0; i < 600; i++) ins.run(`sec9-user-${i}@example.test`, i === 3 ? 'Người Cũ' : '');
  }).immediate();
  const capped = accounts.listAdminAccountOptions();
  expect(capped.length).toBe(500);
  expect(capped[0].email).toBe('sec9-user-599@example.test');
  const found = accounts.listAdminAccountOptions({ query: 'nguoi cu' });
  expect(found.map((a) => a.email)).toEqual(['sec9-user-3@example.test']);
  expect(accounts.listAdminAccountOptions({ limit: 5 }).length).toBe(5);
  expect(accounts.listAdminAccountOptions({ limit: Number.NaN }).length).toBe(500);
});

test('waitlist queue: global per-product positions in one listing', () => {
  const db = database();
  insertProduct('sec9-wl-a', 'game', { eggId: 'minecraft-paper' });
  insertProduct('sec9-wl-b', 'game', { eggId: 'minecraft-paper' });
  const now = Date.now();
  const ins = db.query(`INSERT INTO plan_waitlist
    (id, account_id, product_id, product_name, ram_gb, status, created_at, updated_at)
    VALUES (?, ?, ?, 'Svc', 4, 'waiting', ?, ?)`);
  // Same created_at for all: rowid FIFO; interleaved products.
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) {
    const id = crypto.randomUUID();
    ids.push(id);
    ins.run(id, ownerId + 1 + i, i % 2 === 0 ? 'sec9-wl-a' : 'sec9-wl-b', now, now);
  }
  const queue = publish.listWaitlistQueue(4);
  expect(queue.map((e) => e.id)).toEqual(ids.slice(0, 4));
  expect(queue.map((e) => e.position)).toEqual([1, 1, 2, 2]);
  expect(queue[0].email).toBeTruthy();
  expect((queue[0] as unknown as Record<string, unknown>)._rowid).toBeUndefined();
  const mine = publish.myWaitlist(ownerId + 5);
  expect(mine.length).toBe(1);
  expect(mine[0].position).toBe(3);
});

test('quota grouped scans: sold/free RAM sums unchanged', () => {
  insertProduct('sec9-game', 'game', { eggId: 'minecraft-paper' });
  insertProduct('sec9-code-free', 'code', { codeEggId: 'node-worker', codeTier: 'free' });
  insertProduct('sec9-code-paid', 'code', { codeEggId: 'node-worker' });
  for (let i = 0; i < 3; i++) insertOrderService('sec9-game', 'game', '4 GB');
  insertOrderService('sec9-game', 'game', '2x4 GB');
  insertOrderService('sec9-game', 'game', '512 MB');
  insertOrderService('sec9-game', 'game', '4 GB', { status: 'terminated' });
  for (let i = 0; i < 2; i++) insertOrderService('sec9-code-free', 'code', '256 MB');
  insertOrderService('sec9-code-paid', 'code', '1 GB');

  const sold = publish.soldMonthlyRam(database(), Date.now());
  expect(sold.gameCount).toBe(5);
  expect(sold.gameRamGb).toBe(20.5);
  expect(sold.codeRamGb).toBe(1.5);
  const free = publish.freePoolUsage(database(), Date.now());
  expect(free.count).toBe(2);
  expect(free.ramGb).toBe(0.5);
});

test('analytics grouped: totals, refund day, method/kind breakdowns', () => {
  const now = Date.now();
  const { orderId } = insertOrderService('sec9-game', 'game', '4 GB', { createdAt: now - DAY });
  const db = database();
  const invoice = (amount: number, paidAt: number, refundedAt: number | null) => {
    seq += 1;
    const id = crypto.randomUUID();
    db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end, paid_at, refunded_at)
      VALUES (?, ?, ?, ?, ?, 'paid', 'service', 1, ?, ?, ?, ?, ?)`)
      .run(id, orderId, ownerId, `SEC9-${seq}`, amount, now + DAY, paidAt + seq, paidAt + 30 * DAY, paidAt, refundedAt);
    return id;
  };
  const invA = invoice(100_000, now - DAY, null);
  invoice(50_000, now - DAY, now); // refunded today
  invoice(70_000, now + DAY, null); // future: excluded
  db.query(`INSERT INTO payments (id, invoice_id, account_id, method, reference, status, created_at, reviewed_at)
    VALUES (?, ?, ?, 'sepay', 'SEC9-PAY', 'confirmed', ?, ?)`)
    .run(crypto.randomUUID(), invA, ownerId, now - DAY, now - DAY);

  const series = shop.getAdminAnalyticsSeries(14);
  expect(series.totalRevenue).toBe(100_000);
  expect(series.totalPaidInvoices).toBe(1);
  expect(series.byPaymentMethod).toContainEqual(
    expect.objectContaining({ method: 'sepay', count: 1, amount: 100_000 }));
  // Paid+refunded unknown-method pair nets to zero and is filtered.
  expect(series.byPaymentMethod.some((m) => m.method === 'unknown')).toBe(false);
  const today = series.days[series.days.length - 1];
  const yesterday = series.days[series.days.length - 2];
  expect(yesterday.revenue).toBe(150_000);
  expect(today.revenue).toBe(-50_000);
  expect(yesterday.orders).toBeGreaterThanOrEqual(1);

  const mine = shop.getCustomerSpendingSeries(ownerId, 14);
  expect(mine.reduce((sum, d) => sum + d.revenue, 0)).toBe(100_000);
});

test('stampede: concurrent identical addon search joins one upstream fetch', async () => {
  insertProduct('sec9-paper', 'game', { eggId: 'minecraft-paper', env: 'MINECRAFT_VERSION=1.21.4' });
  const { serviceId } = insertOrderService('sec9-paper', 'game', '4 GB');
  let fetches = 0;
  addons.setModpackDepsForTests({
    throttleMs: 0,
    fetchHttp: async () => {
      fetches += 1;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return new TextEncoder().encode(JSON.stringify({ hits: [], total_hits: 0, offset: 0, limit: 20 }));
    },
  } as never);
  try {
    const ctx = addons.getInstallerContext(serviceId, Date.now())!;
    const results = await Promise.all(Array.from({ length: 5 }, () =>
      addons.searchAddons(ctx, { source: 'modrinth', kind: 'plugin', query: 'sec9stampede' })));
    expect(fetches).toBe(1);
    expect(results.every((r) => r.total === 0)).toBe(true);
    // Sequential call after completion is served by the TTL cache.
    await addons.searchAddons(ctx, { source: 'modrinth', kind: 'plugin', query: 'sec9stampede' });
    expect(fetches).toBe(1);
  } finally {
    addons.setModpackDepsForTests(null);
  }
});

test('stampede: concurrent live OVH catalog reads join one fetch', async () => {
  const ovh = await import('./ovhcloud');
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (async () => {
    fetches += 1;
    await new Promise((resolve) => setTimeout(resolve, 30));
    return new Response(JSON.stringify({ locale: { currencyCode: 'SGD' }, plans: [] }), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  try {
    const results = await Promise.all(Array.from({ length: 4 }, () =>
      ovh.fetchOvhPublicVpsCatalog({ live: true })));
    expect(fetches).toBe(1);
    expect(results.every((r) => r.fetchedAt === results[0].fetchedAt)).toBe(true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('stampede: concurrent stock-watch checks join one run', async () => {
  const stock = await import('./ovh/stock-watch');
  stock.resetStockWatchCache();
  database().query("DELETE FROM shop_settings WHERE key LIKE '%stock%'").run();
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (async (url: string | URL) => {
    fetches += 1;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const href = String(url);
    const body = href.includes('availabilities')
      ? JSON.stringify([{ planCode: 'x', datacenters: [{ datacenter: 'sgp', availability: 'unavailable' }] }])
      : JSON.stringify({ plans: [] });
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  try {
    const results = await Promise.all(Array.from({ length: 4 }, () => stock.getStockWatch()));
    // One run = 1 catalog + 1 availability fetch per target, not 4×.
    expect(fetches).toBe(1 + results[0].targets.length);
    expect(results.every((r) => r.checkedAt === results[0].checkedAt)).toBe(true);
  } finally {
    globalThis.fetch = originalFetch;
    stock.resetStockWatchCache();
  }
});

test('memory: upstream throttle prunes idle host entries', async () => {
  const throttle = await import('./upstream-throttle');
  throttle.resetUpstreamThrottleForTests();
  for (let i = 0; i < 400; i++) throttle.noteUpstreamCooldown(`host-${i}.example`, 0);
  throttle.noteUpstreamCooldown('fresh.example', 60_000);
  const sizes = throttle.upstreamThrottleMapSizesForTests();
  // Bounded near the prune threshold, not 401 distinct hosts.
  expect(sizes.cooldowns).toBeLessThanOrEqual(129);
  expect(throttle.upstreamCooldownUntil('fresh.example')).toBeGreaterThan(Date.now());
  throttle.resetUpstreamThrottleForTests();
});

test('memory: op-progress sweep never drops live outcomes', async () => {
  const progress = await import('./op-progress');
  progress.clearOpProgressForTests();
  for (let i = 0; i < 600; i++) {
    const handle = progress.beginOpProgress(`svc-${i}`, { kind: 'backup-create', phase: 'run' });
    handle.finish('done');
  }
  // Crossing the sweep threshold with a new op must keep fresh outcomes.
  const live = progress.beginOpProgress('svc-live', { kind: 'backup-create', phase: 'run' });
  expect(progress.getOpOutcome('svc-599')?.outcome).toBe('done');
  expect(progress.getOpProgress('svc-live')?.phase).toBe('run');
  live.clear();
  progress.clearOpProgressForTests();
});

test('settings readers: payment settings + checkout availability still exact', () => {
  const db = database();
  const put = db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  put.run('bank_name', 'Vietcombank', Date.now());
  put.run('bank_bin', '970436', Date.now());
  put.run('account_number', '0123456789', Date.now());
  put.run('account_name', 'MICAHOST', Date.now());
  put.run('payment_note', 'note', Date.now());
  put.run('sec9_huge_blob', 'x'.repeat(100_000), Date.now());
  expect(shop.getPaymentSettings()).toEqual({
    bank_name: 'Vietcombank', bank_bin: '970436',
    account_number: '0123456789', account_name: 'MICAHOST', note: 'note',
  });
  expect(shop.isCheckoutAvailable()).toBe(true);
  const banks = shop.listPaymentBanks();
  expect(banks.length).toBeGreaterThan(10);
  banks.splice(0, banks.length);
  expect(shop.listPaymentBanks().length).toBeGreaterThan(10);
});
