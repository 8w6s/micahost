import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Đợt 24 misc backlog regressions. */

const dir = mkdtempSync(join(tmpdir(), 'micahost-misc24-'));
const dbPath = join(dir, 'test.sqlite');
process.env.MICAHOST_DB = dbPath;

let accounts: typeof import('./accounts');
let shop: typeof import('./shop');
let customerId: number;
let adminId: number;

beforeAll(async () => {
  accounts = await import('./accounts');
  accounts.closeDatabase();
  process.env.MICAHOST_DB = dbPath;
  shop = await import('./shop');
  const db = accounts.database();
  const insert = db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, 'test', ?, 0)");
  customerId = Number(insert.run('misc24-customer@example.test', 'customer').lastInsertRowid);
  adminId = Number(insert.run('misc24-admin@example.test', 'admin').lastInsertRowid);
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('misc24-vps', 'vps', 'vps', 'VPS Misc24', '2 vCPU', '4 GB', '40 GB', '-', 99000, '["Singapore, SG"]', 1, 0, 0)`).run();
});

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

const balance = (id = customerId) => accounts.database()
  .query<{ balance: number }, [number]>('SELECT COALESCE(balance,0) AS balance FROM accounts WHERE id = ?')
  .get(id)?.balance ?? 0;

test('P1 money: adjust-balance same idempotency key credits once', () => {
  const key = crypto.randomUUID();
  const first = shop.adminAdjustAccountBalance(customerId, 50_000, 'misc24 adjust', adminId, key);
  const second = shop.adminAdjustAccountBalance(customerId, 50_000, 'misc24 adjust', adminId, key);
  expect(second.nextBalance).toBe(first.nextBalance);
  expect(balance()).toBe(50_000);
  // Different key is a new, intentional adjustment.
  shop.adminAdjustAccountBalance(customerId, 50_000, 'misc24 adjust again', adminId, crypto.randomUUID());
  expect(balance()).toBe(100_000);
  // Same key, different fingerprint = conflict, no credit.
  expect(() => shop.adminAdjustAccountBalance(customerId, 1_000, 'misc24 other', adminId, key))
    .toThrow(/idempotency conflict/);
  expect(balance()).toBe(100_000);
});

test('P1 money: create-direct-service same key creates one service', () => {
  const key = crypto.randomUUID();
  const input = {
    accountId: customerId, productId: 'misc24-vps', location: 'Singapore, SG',
    termMonths: 1, billingMode: 'paid_free' as const, provisionMode: 'pending' as const,
    idempotencyKey: key,
  };
  const first = shop.adminCreateDirectService(input, adminId);
  const second = shop.adminCreateDirectService(input, adminId);
  expect(second.serviceId).toBe(first.serviceId);
  const count = accounts.database().query<{ n: number }, [number]>(
    'SELECT COUNT(*) AS n FROM services WHERE account_id = ?').get(customerId)?.n;
  expect(count).toBe(1);
});

test('P1 proxmox claim: two connections, one winner, expired lease takeover', () => {
  const db = accounts.database();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  const jobId = crypto.randomUUID();
  const now = Date.now();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'misc24-vps', 'VPS', 'vps', 'vps', 'Singapore, SG', '2', '4', '40', 1, 99000, 99000, 'provisioning', ?)`).run(orderId, customerId, now);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at)
    VALUES (?, ?, ?, 'VPS', 'vps', 'vps', 'Singapore, SG', '2', '4', '40', 'provisioning', ?, ?)`).run(serviceId, orderId, customerId, now, now + 86_400_000);
  db.query(`INSERT INTO proxmox_provision_jobs (id, service_id, actor_account_id, node, vmid, phase, input_json, status, created_at, updated_at)
    VALUES (?, ?, ?, 'pve1', 4242, 'clone', '{}', 'running', ?, ?)`).run(jobId, serviceId, adminId, now, now);

  const other = new Database(dbPath);
  try {
    const mine = shop.claimProxmoxProvisionJob(db, jobId, 'token-a', now, 60_000);
    const theirs = shop.claimProxmoxProvisionJob(
      other as never, jobId, 'token-b', now, 60_000);
    expect(mine).toBe('token-a');
    expect(theirs).toBeNull();
    // After lease expiry the other process takes over.
    const takeover = shop.claimProxmoxProvisionJob(
      other as never, jobId, 'token-b', now + 61_000, 60_000);
    expect(takeover).toBe('token-b');
    // Old owner can no longer renew.
    expect(shop.renewProxmoxProvisionJobClaim(db, jobId, 'token-a', now + 62_000)).toBe(false);
    expect(shop.renewProxmoxProvisionJobClaim(other as never, jobId, 'token-b', now + 62_000)).toBe(true);
  } finally {
    other.close();
  }
});

test('P1 upload budget: shared reserve rejects before writing, release frees', async () => {
  const budget = await import('./upload-budget');
  const snap = await import('./micasnap');
  const free = budget.panelFreeBytes(dir) ?? 0;
  expect(free).toBeGreaterThan(0);
  // Hold a reservation covering (almost) all free disk, as a
  // concurrent world/snap upload in another process would.
  const held = budget.reserveUploadBytes(free, { dir, freeBytes: free * 2 });
  try {
    // A second reservation that would breach the reserve is refused.
    expect(() => budget.reserveUploadBytes(1024 * 1024, { dir }))
      .toThrow(budget.UploadBudgetError);
    // Snap upload is refused up front, before any file is written.
    const snapTmp = join(dir, 'snap-tmp');
    const body = new ReadableStream<Uint8Array>({
      start(c) { c.enqueue(new Uint8Array([1, 2, 3])); c.close(); },
    });
    await expect(snap.receiveSnapshotUpload(body,
      { ...snap.snapConfig(), tmpDir: snapTmp, maxBytes: 1024 * 1024 },
      { contentLength: 3 })).rejects.toThrow(/sắp đầy/);
    expect(existsSync(snapTmp) ? readdirSync(snapTmp) : []).toEqual([]);
  } finally {
    held.release();
  }
  // After release the budget accepts again.
  const again = budget.reserveUploadBytes(1024, { dir });
  again.release();
});

test('P1 restore sha256: agent refuses corrupted archive pre-extract; signing binds header', async () => {
  const agent = await import('../agent/agent');
  const signing = await import('./agent-signing');
  const payload = new TextEncoder().encode('archive-bytes');
  const goodSha = createHash('sha256').update(payload).digest('hex');
  const streamOf = (bytes: Uint8Array) => new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(bytes); c.close(); },
  });
  const tmpOk = join(dir, 'restore-ok.tar.gz');
  await agent.receiveRestoreUpload(streamOf(payload), tmpOk, 1024, goodSha);
  expect(readFileSync(tmpOk)).toEqual(Buffer.from(payload));

  const corrupted = new Uint8Array(payload);
  corrupted[0] ^= 0xff;
  const tmpBad = join(dir, 'restore-bad.tar.gz');
  await expect(agent.receiveRestoreUpload(streamOf(corrupted), tmpBad, 1024, goodSha))
    .rejects.toThrow(/sha256 mismatch/);

  // Panel/agent stream-hash parity, with and without the sha header
  // (legacy v1 unchanged so old panel <-> new agent still verifies).
  const base = { 'x-mica-backup-paths': 'W10=', 'x-mica-backup-max-bytes': '100' };
  expect(signing.agentStreamBodyHash(new Headers(base)))
    .toBe(agent.agentStreamBodyHash(new Headers(base)));
  const withSha = { ...base, 'x-mica-backup-sha256': goodSha };
  expect(signing.agentStreamBodyHash(new Headers(withSha)))
    .toBe(agent.agentStreamBodyHash(new Headers(withSha)));
  // Swapping the header changes the signed hash.
  const swapped = { ...base, 'x-mica-backup-sha256': 'a'.repeat(64) };
  expect(signing.agentStreamBodyHash(new Headers(swapped)))
    .not.toBe(signing.agentStreamBodyHash(new Headers(withSha)));
});

test('P2 wake proxy: embedded is opt-in; standalone bind failure rejects', async () => {
  const wake = await import('./shop/wake-proxy');
  const blocker = createServer();
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const port = (blocker.address() as { port: number }).port;
  const prev = { ...process.env };
  process.env.MICAHOST_WAKE_MODE = 'panel';
  process.env.MICAHOST_WAKE_PROXY_PORT = String(port);
  delete process.env.MICAHOST_WAKE_PROXY_EMBEDDED;
  try {
    // API-process embedded start is a no-op without the opt-in.
    expect(await wake.startWakeProxyFromEnv()).toBe(false);
    // Standalone start on an occupied port rejects (main exits 1).
    await expect(wake.startWakeProxyFromEnv({ standalone: true }))
      .rejects.toThrow(/EADDRINUSE|address already in use/i);
  } finally {
    process.env = prev;
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  }
});

test('P2 scheduler stop: waits for long tick, no new tick after stop', async () => {
  let ticks = 0;
  const longTick = async () => {
    ticks += 1;
    await new Promise((r) => setTimeout(r, 200));
  };
  shop.startSleepScheduler(20, longTick);
  await new Promise((r) => setTimeout(r, 50));
  const started = Date.now();
  await shop.stopSleepScheduler();
  expect(Date.now() - started).toBeGreaterThanOrEqual(120);
  expect(ticks).toBe(1);
  await new Promise((r) => setTimeout(r, 60));
  expect(ticks).toBe(1);

  let shopTicks = 0;
  shop.startShopScheduler(20, async () => {
    shopTicks += 1;
    await new Promise((r) => setTimeout(r, 150));
  });
  await new Promise((r) => setTimeout(r, 40));
  await shop.stopShopScheduler();
  expect(shopTicks).toBe(1);
});

test('P2 delete-by-name: foreign container/meta refused', async () => {
  const docker = await import('./docker');
  const agent = await import('../agent/agent');
  expect(() => docker.assertManagedContainerForRemoval({
    Name: '/mica-foreign', Config: { Labels: {} },
  })).toThrow(/từ chối xóa/);
  expect(() => docker.assertManagedContainerForRemoval({
    Name: '/mica-foreign',
    Config: { Labels: { 'mica.managed': 'true', 'mica.name': 'someone-else' } },
  })).toThrow(/từ chối xóa/);
  docker.assertManagedContainerForRemoval({
    Name: '/mica-mine',
    Config: { Labels: { 'mica.managed': 'true', 'mica.name': 'mica-mine' } },
  });
  docker.assertManagedContainerForRemoval({
    Name: '/mica-mine',
    Config: { Labels: { 'mica.managed': 'true', 'mica.server': 'mine' } },
  });

  const meta = (over: Record<string, unknown>) => ({
    name: 'mine', runtime: { backend: 'youki' }, ...over,
  }) as never;
  expect(agent.youkiDeleteOwnershipOk(meta({}), 'mine')).toBe(true);
  expect(agent.youkiDeleteOwnershipOk(meta({ name: 'other' }), 'mine')).toBe(false);
  expect(agent.youkiDeleteOwnershipOk(meta({ runtime: undefined }), 'mine')).toBe(false);
  expect(agent.youkiDeleteOwnershipOk(null, 'mine')).toBe(false);
});

test('P2 telemetry: flooding account purges only its own rows', async () => {
  const telemetry = await import('./telemetry');
  const db = telemetry.ensureTelemetrySchema();
  const now = Date.now();
  const insert = db.query(`INSERT INTO device_telemetry
    (account_id, viewport_w, viewport_h, screen_w, screen_h, path, user_agent, ip, created_at)
    VALUES (?, 800, 600, 800, 600, '/', 'seed', '10.0.0.1', ?)`);
  const seed = db.transaction(() => {
    for (let i = 0; i < telemetry.TELEMETRY_MAX_ROWS_PER_ACCOUNT + 5; i++) {
      insert.run(customerId, now);
    }
    for (let i = 0; i < 5; i++) insert.run(adminId, now);
  });
  seed.immediate();
  telemetry.recordDeviceTelemetry({
    accountId: customerId, viewportW: 801, viewportH: 601,
    screenW: 801, screenH: 601, dpr: 1, maxTouch: 0,
    orientation: 'landscape', path: '/misc24', userAgent: 'misc24-flood',
    ip: '10.9.9.9',
  });
  const countFor = (id: number) => db.query<{ n: number }, [number]>(
    'SELECT COUNT(*) AS n FROM device_telemetry WHERE account_id = ?').get(id)?.n ?? 0;
  expect(countFor(customerId)).toBeLessThanOrEqual(telemetry.TELEMETRY_MAX_ROWS_PER_ACCOUNT);
  expect(countFor(adminId)).toBe(5);
});

test('P2 launch: warn/manual remaining is conditional, presence-only SMTP warns', async () => {
  const launch = await import('./launch-readiness');
  const now = Date.now();
  const snapshot = {
    production: true, snapshotErrors: [], envErrors: [], envWarnings: [],
    demoFlagsOn: [], adminCount: 1, adminPasswordEnvSet: false,
    demoAccountCount: 0, demoProductEnabledCount: 0, legacyDemoOrderCount: 0,
    payments: { sepay: true, vietqr: true, wallet: true, crypto: false, paypal: false, cardKind: null },
    pricingConfigSaved: true, publishConfigSaved: true,
    quota: {
      config: { nodeRamGb: 32, hostReserveRamGb: 4, quotaPercent: 30, waitlistHoldHours: 48, waitlistNotifyMode: 'auto', freePoolPercentOfNode: 5 },
      quotaRamGb: 8.4, remainingRamGb: 8.4, full: false,
    },
    gameLine: { published: 12, drafts: 40, blocked: 1 },
    codeLine: { published: 3, drafts: 20, blocked: 0 },
    publishedUnpinnedImages: [], draftUnpinnedImageCount: 0,
    infraEnabled: true, ovhConfigured: true, ovhAllowOrder: false,
    enabledNodeCount: 1,
    agents: { total: 1, up: 1, degraded: 0, down: 0, unknown: 0, stale: 0 },
    backupDir: '/var/lib/micahost/backups', backupDirWritable: true,
    backupOffsiteConfigured: true, smtpReady: true,
    metricsTokenSet: true, turnstileConfigured: true,
    agePolicy: { registerMinAge: 13, purchaseMinAge: 18, enforcedAck: true, invalid: [] },
    now,
  } as Parameters<typeof launch.buildLaunchChecks>[0];
  const checks = launch.buildLaunchChecks(snapshot);
  const byId = (id: string) => checks.find((c) => c.id === id)!;
  // Configured but never verified -> warn, not ok.
  expect(byId('smtp').status).toBe('warn');
  expect(byId('smtp').detailVi).toContain('chưa verify');
  expect(byId('turnstile').status).toBe('warn');
  expect(byId('backup').status).toBe('warn');
  const summary = launch.summarizeLaunchChecks(checks, true);
  expect(summary.counts.block).toBe(0);
  expect(summary.verdict).toBe('conditional');
  expect(summary.readyToSell).toBe(false);
  // All ok/off in production is the only 'ready'.
  const ready = launch.summarizeLaunchChecks(
    [{ id: 'x', group: 'core', status: 'ok', titleVi: 'x', titleEn: 'x', detailVi: 'x', detailEn: 'x' }], true);
  expect(ready.verdict).toBe('ready');
  expect(ready.readyToSell).toBe(true);
});

test('P2 LIMIT: accounts/ip-pool/services/tickets/replies/domains are bounded, search reaches past page 1', () => {
  const db = accounts.database();
  const now = Date.now();
  const seed = db.transaction(() => {
    const insertAccount = db.query(
      "INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, 'test', 'customer', 0)");
    for (let i = 0; i < 250; i++) insertAccount.run(`misc24-seed-${i}@example.test`);
    const insertIp = db.query(`INSERT INTO ip_pool
      (id, ip_address, cidr_prefix, gateway, node, location, bridge, status, notes, created_at, updated_at)
      VALUES (?, ?, 24, '10.0.0.1', 'pve1', 'Singapore, SG', '', 'available', '', ?, ?)`);
    for (let i = 0; i < 1100; i++) {
      insertIp.run(crypto.randomUUID(), `10.${Math.floor(i / 250)}.${i % 250}.7`, now, now);
    }
    const insertOrder = db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
      VALUES (?, ?, 'misc24-vps', 'VPS', 'vps', 'vps', 'Singapore, SG', '2', '4', '40', 1, 99000, 99000, 'active', ?)`);
    const insertService = db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at)
      VALUES (?, ?, ?, 'VPS', 'vps', 'vps', 'Singapore, SG', '2', '4', '40', 'active', ?, ?)`);
    for (let i = 0; i < 210; i++) {
      const oid = crypto.randomUUID();
      insertOrder.run(oid, adminId, now - i);
      insertService.run(crypto.randomUUID(), oid, adminId, now - i, now + 86_400_000);
    }
    const insertTicket = db.query(`INSERT INTO support_tickets (account_id, subject, department, body, status, created_at)
      VALUES (?, ?, 'support', 'body body body', 'open', ?)`);
    let firstTicket = 0;
    for (let i = 0; i < 110; i++) {
      const id = Number(insertTicket.run(adminId, `misc24 ticket ${i}`, now - i).lastInsertRowid);
      if (!firstTicket) firstTicket = id;
    }
    const insertReply = db.query(`INSERT INTO support_replies (ticket_id, account_id, author_role, body, created_at)
      VALUES (?, ?, 'customer', ?, ?)`);
    for (let i = 0; i < 210; i++) insertReply.run(firstTicket, adminId, `reply ${i}`, now + i);
    (globalThis as Record<string, unknown>).__misc24Ticket = firstTicket;
    const insertDomain = db.query(`INSERT INTO service_domains
      (id, service_id, account_id, domain, target_port, ssl_status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 3000, 'pending', ?, ?)`);
    const svc = db.query<{ id: string }, [number]>(
      'SELECT id FROM services WHERE account_id = ? LIMIT 1').get(adminId)!;
    for (let i = 0; i < 210; i++) {
      insertDomain.run(crypto.randomUUID(), svc.id, adminId, `misc24-${i}.example.test`, now - i, now - i);
    }
  });
  seed.immediate();

  expect(accounts.listAccountsWithStats().length).toBeLessThanOrEqual(200);
  // Search reaches the oldest seeded account, past the first page.
  const found = accounts.listAccountsWithStats({ query: 'misc24-seed-0@', limit: 1001 });
  expect(found.some((a) => a.email === 'misc24-seed-0@example.test')).toBe(true);
  expect(accounts.countAdminAccountStats().totalCustomers).toBeGreaterThanOrEqual(250);

  expect(shop.listIpPool().length).toBeLessThanOrEqual(1000);
  expect(shop.listIpPool({ status: 'assigned' }).length).toBe(0);
  expect(shop.listCustomerServices(adminId).length).toBeLessThanOrEqual(200);
  expect(accounts.listSupportTickets(adminId).length).toBeLessThanOrEqual(100);
  const ticketId = (globalThis as Record<string, unknown>).__misc24Ticket as number;
  const replies = accounts.listSupportReplies(ticketId, adminId);
  expect(replies.length).toBeLessThanOrEqual(200);
  expect(replies[replies.length - 1]?.body).toBe('reply 209');
  expect(shop.listServiceDomains(adminId).length).toBeLessThanOrEqual(200);
});
