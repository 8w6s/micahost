import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import {
  existsSync, mkdtempSync, rmSync, truncateSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isPaymentWebhookPath, pathNeedsAccount } from '../src/lib/middleware-account';
import { safeCheckoutDestination } from '../src/lib/checkout';
import { apiErrorBody } from '../src/lib/api-error';
import { createLogger, redactFields, resolveRequestId, scrubSecrets } from './logger';
import {
  MAX_METRIC_SERIES, incCounter, normalizeMethod, normalizeRoute,
  recordHttpRequest, renderPrometheus, resetMetrics,
} from './metrics';
import { publicHealthReport, type HealthReport } from './health';
import { isRestoreInProgress } from './service-locks';

const dbPath = join(tmpdir(), `micahost-bughunt5-${crypto.randomUUID()}.sqlite`);
const backupDir = mkdtempSync(join(tmpdir(), 'micahost-bughunt5-backups-'));
const originalEnv = { ...process.env };

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let card: typeof import('./card-topup');
let backups: typeof import('./service-backups');
let shop: typeof import('./shop');
let customerId: number;
let adminId: number;
let staffId: number;
let nodeId: string;
let seq = 0;
const key = () => `bughunt5-key-${++seq}-abcdef`;
const balance = (id: number) => database()
  .query<{ balance: number }, [number]>('SELECT COALESCE(balance,0) AS balance FROM accounts WHERE id = ?')
  .get(id)?.balance ?? 0;
const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  process.env.MICAHOST_BACKUP_DIR = backupDir;
  process.env.MICAHOST_BACKUP_MANUAL_COOLDOWN_MINUTES = '10';
  delete process.env.MICAHOST_BACKUP_OFFSITE_CMD;
  ({ database, closeDatabase } = await import('./accounts'));
  card = await import('./card-topup');
  backups = await import('./service-backups');
  shop = await import('./shop');
  const db = database();
  card.ensureCardTopupSchema(db);
  const insert = db.query("INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', ?)");
  customerId = Number(insert.run('bh5-customer@example.test', 'customer').lastInsertRowid);
  adminId = Number(insert.run('bh5-admin@example.test', 'admin').lastInsertRowid);
  staffId = Number(insert.run('bh5-staff@example.test', 'admin').lastInsertRowid);
  // Staff bit 2 (infrastructure) only: mask 1<<2 = 4.
  db.query("INSERT INTO staff_roles (id, name, description, permissions_mask, created_at, updated_at) VALUES ('bh5-r','Infra','','4',0,0)").run();
  db.query("UPDATE accounts SET staff_role_id = 'bh5-r' WHERE id = ?").run(staffId);
  nodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, enabled, created_at, updated_at)
    VALUES (?, 'bh5-agent', 'mica-agent', 'https://node.example.test:9710', ?, 1, ?, ?)`)
    .run(nodeId, 't'.repeat(48), T0, T0);
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, ptero_backups, provision_config, enabled, is_template, updated_at)
    VALUES ('bh5-product', 'hosting', 'game', 'Minecraft Paper', '2 vCPU', '4 GB', '20 GB', 'game', 72000, '[]', 3, ?, 1, 0, ?)`)
    .run(JSON.stringify({ eggId: 'minecraft-paper' }), T0);
  // Callback process now requires a resolved provider (kill-switch).
  card.saveCardTopupSettings({ enabled: true, mode: 'mock' }, adminId);
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  rmSync(backupDir, { recursive: true, force: true });
  for (const k of Object.keys(process.env)) if (!(k in originalEnv)) delete process.env[k];
  Object.assign(process.env, originalEnv);
});

function insertService() {
  const db = database();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'bh5-product', 'Minecraft Paper', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', 1, 72000, 72000, 'active', ?)`)
    .run(orderId, customerId, T0);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, docker_container_id, infra_node_id, ip_address)
    VALUES (?, ?, ?, 'Minecraft Paper', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', 'active', ?, ?, ?, ?, '127.0.0.1')`)
    .run(serviceId, orderId, customerId, T0, T0 + 30 * 86_400_000, `ctr-${serviceId.slice(0, 8)}`, nodeId);
  return serviceId;
}

function fakeDeps(overrides: Partial<import('./service-backups').BackupDeps> = {}): import('./service-backups').BackupDeps {
  return {
    archive: async (_node, _cid, paths) => ({
      stream: new ReadableStream<Uint8Array>({
        start(c) { c.enqueue(new Uint8Array(128).fill(7)); c.close(); },
      }),
      included: paths, skipped: [], entries: 3,
    }),
    restore: async (_node, _cid, _paths, stream) => {
      const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      return { files: 3, dirs: 1, bytes: bytes.length };
    },
    inspectRunning: async () => true,
    power: async () => {},
    consoleCommand: async () => {},
    offsite: async () => {},
    sleep: async () => {},
    ...overrides,
  };
}

/* ---------------- M1 ---------------- */

test('M1: card callback is a payment webhook (origin-exempt, no account load)', () => {
  expect(isPaymentWebhookPath('/api/payments/card/callback')).toBe(true);
  expect(isPaymentWebhookPath('/api/payments/card/callback/')).toBe(true);
  expect(isPaymentWebhookPath('/api/payments/sepay/webhook')).toBe(true);
  expect(isPaymentWebhookPath('/api/payments/card/callback/extra')).toBe(false);
  expect(isPaymentWebhookPath('/api/payments/card')).toBe(false);
  expect(pathNeedsAccount('/api/payments/card/callback', true)).toBe(false);
});

/* ---------------- M2 / L4 ---------------- */

test('M2: junk routes/methods collapse; series cap folds to overflow', () => {
  expect(normalizeRoute('/api/anything-random-123')).toBe('/api/:other');
  expect(normalizeRoute('/api/panel/svc-123/power')).toBe('/api/panel/:id/power');
  expect(normalizeRoute('/api/panel/svc-123/junk-action')).toBe('/api/panel/:id/:action');
  expect(normalizeRoute('/api/sessions/guest/secret-token-abc/pay')).toBe('/api/sessions/guest/:token/pay');
  expect(normalizeRoute('/totally/unknown/path')).toBe('/:other');
  expect(normalizeMethod('FROBNICATE')).toBe('OTHER');
  expect(normalizeMethod('post')).toBe('POST');

  resetMetrics();
  for (let i = 0; i < 200; i++) {
    recordHttpRequest('web', `/api/junk-${i}`, `METHOD${i}`, 404, 0.01);
  }
  const text = renderPrometheus();
  expect(text).not.toContain('junk-');
  expect(text).toContain('route="/api/:other"');
  expect(text).toContain('method="OTHER"');

  resetMetrics();
  for (let i = 0; i < MAX_METRIC_SERIES + 50; i++) {
    incCounter('micahost_test_total', { label: `v${i}` });
  }
  const capped = renderPrometheus();
  expect(capped).toContain('overflow="true"');
  expect(capped.split('\n').filter((l) => l.startsWith('micahost_test_total')).length)
    .toBeLessThanOrEqual(MAX_METRIC_SERIES + 1);
  resetMetrics();
});

test('L4: public health nodes.ok accounts for stale agents', () => {
  const report: HealthReport = {
    status: 'degraded', uptimeSec: 10, mode: 'production',
    checks: {
      db: { ok: true, latencyMs: 1, sizeBytes: 1, journalMode: 'wal' },
      disk: { ok: true, freeBytes: 1, totalBytes: 2, freePercent: 50 },
      schedulers: null,
      nodes: {
        total: 1, enabled: 1, byDriver: { 'mica-agent': 1 },
        agents: { total: 1, up: 1, degraded: 0, down: 0, unknown: 0, stale: 1 },
      },
    },
  };
  const pub = publicHealthReport(report);
  expect(pub.checks.nodes?.ok).toBe(false);
});

/* ---------------- L3 ---------------- */

test('L3: logger scrub covers cookie/code/serial/otp/signature/auth/key', () => {
  const scrubbed = scrubSecrets(
    'cookie: session=abc123; theme=dark code=PIN999 serial=SER111 otp=123456 '
    + 'signature=deadbeef auth=tok42 key=k99 status code 200',
  );
  for (const secret of ['abc123', 'PIN999', 'SER111', '123456', 'deadbeef', 'tok42', 'k99']) {
    expect(scrubbed).not.toContain(secret);
  }
  expect(scrubbed).toContain('status code 200'); // prose not mangled
  expect(redactFields({ code: 'PIN1', card_code: 'PIN2', statusCode: 200, serial: 'S1' }))
    .toEqual({ code: '[REDACTED]', card_code: '[REDACTED]', statusCode: 200, serial: '[REDACTED]' });
  expect(resolveRequestId('abc-123')).toBe('ext-abc-123');

  const lines: string[] = [];
  const log = createLogger({ format: 'text', sink: (l) => lines.push(l) });
  log.info('hello\nFORGED line', { note: 'a\rb\nc' });
  expect(lines.length).toBe(1);
  expect(lines[0]).not.toContain('\n');
  expect(lines[0]).toContain('\\n');
});

/* ---------------- M6 / L1 / L2 / L7 ---------------- */

test('M6: wrong-amount admin credit defaults/caps to actual, not declared', async () => {
  card.resetCardTopupRateLimits();
  const pending = await card.submitCardTopup(customerId,
    { cardType: 'viettel', denominationVnd: 500_000, serial: 'BH5SER001', pin: '111122229999' },
    { idempotencyKey: key(), provider: new card.MockCardProvider() });
  const outcome = card.applyCardProviderResult(pending.id,
    { status: 'wrong_amount', providerRef: 'tx-bh5', actualDenominationVnd: 10_000 });
  expect(outcome.status).toBe('needs_review');
  const row = card.getCardTopup(pending.id)!;
  expect(card.adminCardCreditBasis(row)).toEqual({
    defaultVnd: 8_200, capVnd: 8_200, requiresExplicit: false,
  });
  // Override above the actual-based cap is refused.
  expect(() => card.resolveCardTopupByAdmin({
    topupId: pending.id, adminId, action: 'credit', note: 'thử ghi nhận quá mệnh giá thực',
    creditVndOverride: 410_000,
  })).toThrow();
  const before = balance(customerId);
  const resolved = card.resolveCardTopupByAdmin({
    topupId: pending.id, adminId, action: 'credit', note: 'Thẻ thực tế 10k, ghi nhận 82%',
  });
  expect(resolved.creditedVnd).toBe(8_200);
  expect(balance(customerId)).toBe(before + 8_200);
});

test('M6: needs_review with unknown actual requires explicit amount', async () => {
  card.resetCardTopupRateLimits();
  const pending = await card.submitCardTopup(customerId,
    { cardType: 'mobifone', denominationVnd: 100_000, serial: 'BH5SER002', pin: '222233339999' },
    { idempotencyKey: key(), provider: new card.MockCardProvider() });
  card.applyCardProviderResult(pending.id, { status: 'wrong_amount', providerRef: 'tx-bh5-2' });
  expect(card.adminCardCreditBasis(card.getCardTopup(pending.id)!).requiresExplicit).toBe(true);
  expect(() => card.resolveCardTopupByAdmin({
    topupId: pending.id, adminId, action: 'credit', note: 'duyệt không nhập số tiền',
  })).toThrow('nhập số tiền ghi nhận cụ thể');
});

test('L1: unknown provider status is pending, success without amount parks in review', async () => {
  expect(card.mapChargingStatus(1)).toBe('credited');
  expect(card.mapChargingStatus(3)).toBe('rejected');
  expect(card.mapChargingStatus(99)).toBe('pending');
  expect(card.mapChargingStatus(42)).toBe('pending');
  expect(card.mapChargingStatus('garbage')).toBe('pending');
  expect(card.mapChargingStatus(undefined)).toBe('pending');

  card.resetCardTopupRateLimits();
  const pending = await card.submitCardTopup(customerId,
    { cardType: 'vinaphone', denominationVnd: 50_000, serial: 'BH5SER003', pin: '333344449999' },
    { idempotencyKey: key(), provider: new card.MockCardProvider() });
  const before = balance(customerId);
  const noAmount = card.processCardCallback({ request_id: pending.id, status: 1, trans_id: 'tx-noamt' });
  expect(noAmount.topupStatus).toBe('needs_review');
  expect(balance(customerId)).toBe(before);
  // A later callback WITH the amount still credits exactly once.
  const withAmount = card.processCardCallback({
    request_id: pending.id, status: 1, amount: 50_000, trans_id: 'tx-amt',
  });
  expect(withAmount.topupStatus).toBe('credited');
  expect(balance(customerId)).toBe(before + 41_000);
});

test('L2: customer card-check is rate-limited; scheduler bypass works', async () => {
  card.resetCardTopupRateLimits();
  const mock = new card.MockCardProvider();
  const pending = await card.submitCardTopup(customerId,
    { cardType: 'zing', denominationVnd: 20_000, serial: 'BH5SER004', pin: '444455559999' },
    { idempotencyKey: key(), provider: mock });
  for (let i = 0; i < card.CARD_CHECK_LIMIT_PER_CARD; i++) {
    await card.reconcileCardTopup(pending.id, { provider: mock });
  }
  await expect(card.reconcileCardTopup(pending.id, { provider: mock }))
    .rejects.toThrow('card check rate limited');
  const bypassed = await card.reconcileCardTopup(pending.id,
    { provider: mock, bypassRateLimit: true });
  expect(bypassed.status).toBe('pending');
  card.resetCardTopupRateLimits();
});

test('L7: card provider env URL must be https; fetch refuses redirects, caps body', async () => {
  const settings = {
    enabled: true, mode: 'http' as const, base_url: '', partner_id: 'p',
    api_key: 'k', callback_secret: '',
  };
  expect(card.resolveCardProviderConfig(
    { MICAHOST_CARD_PROVIDER_URL: 'http://gw.example.test' }, settings)).toBeNull();
  expect(card.resolveCardProviderConfig(
    { MICAHOST_CARD_PROVIDER_URL: 'https://user:pass@gw.example.test' }, settings)).toBeNull();
  expect(card.resolveCardProviderConfig(
    { MICAHOST_CARD_PROVIDER_URL: 'https://gw.example.test' }, settings)?.kind).toBe('http');
  expect(card.resolveCardProviderConfig(
    { MICAHOST_CARD_PROVIDER_URL: 'http://127.0.0.1:9999' }, settings)?.kind).toBe('http');

  let seenInit: RequestInit | undefined;
  const provider = new card.HttpCardProvider(
    { kind: 'http', baseUrl: 'https://gw.example.test', partnerId: 'p', apiKey: 'k', callbackSecret: '' },
    (async (_url: string, init: RequestInit) => {
      seenInit = init;
      return Response.json({ status: 99, trans_id: 'x'.repeat(500) });
    }) as typeof fetch,
  );
  const result = await provider.check({ requestId: 'r1', providerRef: '' });
  expect(seenInit?.redirect).toBe('error');
  expect(result.providerRef.length).toBeLessThanOrEqual(128);

  const huge = new card.HttpCardProvider(
    { kind: 'http', baseUrl: 'https://gw.example.test', partnerId: 'p', apiKey: 'k', callbackSecret: '' },
    (async () => new Response('x'.repeat(200_000))) as unknown as typeof fetch,
  );
  await expect(huge.check({ requestId: 'r1', providerRef: '' })).rejects.toThrow();
});

/* ---------------- M4 / M5 / L6 / L12 ---------------- */

test('M4: restore lock blocks power/delete/create/second restore until done', async () => {
  const serviceId = insertService();
  const backup = await backups.createServiceBackup(serviceId, 'manual',
    { accountId: customerId, now: T0, deps: fakeDeps() });

  let releaseRestore!: () => void;
  const gate = new Promise<void>((r) => { releaseRestore = r; });
  let restoreStarted!: () => void;
  const started = new Promise<void>((r) => { restoreStarted = r; });
  const deps = fakeDeps({
    restore: async (_node, _cid, _paths, stream) => {
      await new Response(stream).arrayBuffer();
      restoreStarted();
      await gate;
      return { files: 3, dirs: 1, bytes: 128 };
    },
  });
  const restorePromise = backups.restoreServiceBackup(serviceId, backup.id,
    { accountId: customerId, now: T0 + 1000, deps });
  await started;
  expect(isRestoreInProgress(serviceId)).toBe(true);

  // Power guard (panel start/stop/restart) refuses.
  expect(shop.panelPowerGuard(serviceId, 'start').allowed).toBe(false);
  expect(shop.panelPowerGuard(serviceId, 'stop').allowed).toBe(false);
  // Delete (incl. the safety copy + target) refuses.
  const safety = backups.listServiceBackups(serviceId).find((b) => b.kind === 'pre-restore')!;
  expect(safety).toBeTruthy();
  expect(() => backups.deleteServiceBackup(serviceId, safety.id, customerId)).toThrow();
  expect(() => backups.deleteServiceBackup(serviceId, backup.id, customerId)).toThrow();
  // Manual backup of half-restored state refuses.
  await expect(backups.createServiceBackup(serviceId, 'manual',
    { accountId: customerId, now: T0 + 2000, deps: fakeDeps() })).rejects.toThrow();
  // Second restore refuses.
  await expect(backups.restoreServiceBackup(serviceId, backup.id,
    { accountId: customerId, now: T0 + 2000, deps: fakeDeps() })).rejects.toThrow();

  releaseRestore();
  const result = await restorePromise;
  expect(result.preRestoreBackupId).toBe(safety.id);
  expect(isRestoreInProgress(serviceId)).toBe(false);
  expect(shop.panelPowerGuard(serviceId, 'start').allowed).toBe(true);
  // Safety copy survived the whole flow.
  expect(backups.listServiceBackups(serviceId).some((b) => b.id === safety.id)).toBe(true);
});

test('M5: fileReadableStream is chunked/pull-based and lossless', async () => {
  const file = join(backupDir, 'big.bin');
  const payload = new Uint8Array(1024 * 1024).map((_, i) => i % 251);
  writeFileSync(file, payload);
  const reader = backups.fileReadableStream(file).getReader();
  const first = await reader.read();
  expect(first.done).toBe(false);
  expect(first.value!.length).toBeLessThanOrEqual(64 * 1024);
  await reader.cancel();

  const all = new Uint8Array(await new Response(backups.fileReadableStream(file)).arrayBuffer());
  expect(all.length).toBe(payload.length);
  expect(all[12345]).toBe(payload[12345]);
});

test('L6/L12: orphan sweep, failed manual keeps cooldown free, download size from disk', async () => {
  const serviceId = insertService();
  const failing = fakeDeps({
    archive: async () => { throw new Error('agent down'); },
  });
  await expect(backups.createServiceBackup(serviceId, 'manual',
    { accountId: customerId, now: T0, deps: failing })).rejects.toThrow();
  // Immediately retrying after a failure is not cooldown-blocked.
  const backup = await backups.createServiceBackup(serviceId, 'manual',
    { accountId: customerId, now: T0 + 1000, deps: fakeDeps() });
  expect(backup.status).toBe('ready');

  // Download size is the recorded size, verified against disk:
  // a truncated/corrupt file (đợt 23) refuses instead of downloading.
  const resolved = backups.resolveBackupDownload(serviceId, backup.id, customerId);
  expect(resolved.sizeBytes).toBe(backup.size_bytes);
  truncateSync(resolved.filePath, 10);
  expect(() => backups.resolveBackupDownload(serviceId, backup.id, customerId))
    .toThrow(/không khớp kích thước/);

  // Orphan sweep removes stale tmp + unknown artifacts, keeps known.
  const dir = join(backupDir, serviceId);
  const tmpFile = join(dir, `${crypto.randomUUID()}.tar.gz.tmp-123`);
  const orphan = join(dir, `${crypto.randomUUID()}.tar.gz`);
  writeFileSync(tmpFile, 'x');
  writeFileSync(orphan, 'x');
  const old = new Date(Date.now() - 48 * 3_600_000);
  utimesSync(tmpFile, old, old);
  utimesSync(orphan, old, old);
  const removed = backups.sweepBackupArtifacts(Date.now());
  expect(removed).toBeGreaterThanOrEqual(2);
  expect(existsSync(tmpFile)).toBe(false);
  expect(existsSync(orphan)).toBe(false);
  expect(existsSync(resolved.filePath)).toBe(true);
});

/* ---------------- M7 ---------------- */

test('M7: endpoint change is full-admin only and needs token re-entry', () => {
  // Weak-token guard: agent tokens need >=8 distinct characters.
  const tokenA = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  const tokenB = `${crypto.randomUUID()}${crypto.randomUUID()}`;
  const node = shop.saveInfraNode({
    name: 'bh5-node-1', driver: 'mica-agent',
    endpoint: 'https://node1.example.test:9710', authToken: tokenA,
    // Enabling is full-admin only; staff-created nodes stay disabled.
    enabled: false,
    actorId: staffId,
  });
  expect(node.enabled).toBe(0);
  // Staff bit 2 cannot repoint it (token harvest).
  expect(() => shop.saveInfraNode({
    id: node.id, name: node.name, driver: 'mica-agent',
    endpoint: 'https://attacker.example.test', authToken: tokenB,
    actorId: staffId,
  })).toThrow('quản trị tối cao');
  // Staff cannot rotate the token either.
  expect(() => shop.saveInfraNode({
    id: node.id, name: node.name, driver: 'mica-agent',
    endpoint: node.endpoint, authToken: tokenB, actorId: staffId,
  })).toThrow('quản trị tối cao');
  // Full admin changing endpoint without re-entering token is refused:
  // the stored token must not silently move to the new endpoint.
  expect(() => shop.saveInfraNode({
    id: node.id, name: node.name, driver: 'mica-agent',
    endpoint: 'https://node2.example.test:9710', actorId: adminId,
  })).toThrow('nhập lại auth token');
  // With explicit token it works and resets probe backoff (L11).
  database().query(`UPDATE infra_nodes SET agent_status = 'down',
      agent_consecutive_failures = 9, agent_next_probe_at = ? WHERE id = ?`)
    .run(Date.now() + 900_000, node.id);
  const moved = shop.saveInfraNode({
    id: node.id, name: node.name, driver: 'mica-agent',
    endpoint: 'https://node2.example.test:9710', authToken: tokenA,
    actorId: adminId,
  });
  expect(moved.endpoint).toBe('https://node2.example.test:9710');
  expect(moved.agent_next_probe_at ?? null).toBeNull();
  expect(moved.agent_consecutive_failures ?? 0).toBe(0);
  // Non-sensitive edit by staff (same endpoint, no token) still works.
  const renamed = shop.saveInfraNode({
    id: node.id, name: 'bh5-node-1-renamed', driver: 'mica-agent',
    endpoint: moved.endpoint, actorId: staffId,
  });
  expect('auth_token' in renamed).toBe(false);
  expect(shop.getInfraNodeWithToken(node.id)!.auth_token).toBe(tokenA);
});

test('M7: endpoint validation rejects http-public, userinfo, metadata', () => {
  expect(() => shop.validateInfraEndpoint('mica-agent', 'http://node.example.test:9710')).toThrow('https');
  expect(() => shop.validateInfraEndpoint('mica-agent', 'https://user:pass@node.example.test')).toThrow();
  expect(() => shop.validateInfraEndpoint('mica-agent', 'https://169.254.169.254/latest')).toThrow();
  expect(() => shop.validateInfraEndpoint('mica-agent', 'https://metadata.google.internal')).toThrow('metadata');
  expect(() => shop.validateInfraEndpoint('mica-agent', 'https://node.example.test/path')).toThrow();
  shop.validateInfraEndpoint('mica-agent', 'http://192.168.1.10:9710'); // private http ok
  shop.validateInfraEndpoint('mica-agent', 'http://127.0.0.1:9710');
  shop.validateInfraEndpoint('mica-agent', 'https://node.example.test:9710');
  shop.validateInfraEndpoint('docker', 'unix:///var/run/docker.sock');
});

/* ---------------- L5 / L10 ---------------- */

test('L5: lowercase/dashed invite code keeps canonical next destination', () => {
  expect(safeCheckoutDestination('/customer/sessions/join/abcd1234/'))
    .toBe('/customer/sessions/join/ABCD1234/');
  expect(safeCheckoutDestination('/customer/sessions/join/abcd-1234'))
    .toBe('/customer/sessions/join/ABCD1234/');
  expect(safeCheckoutDestination('/customer/sessions/join/ABCD1234/'))
    .toBe('/customer/sessions/join/ABCD1234/');
  expect(safeCheckoutDestination('/customer/sessions/join/abc/')).toBe('');
  expect(safeCheckoutDestination('/customer/sessions/join/abcd1234/?x=1')).toBe('');
});

test('L10: apiErrorBody extra cannot override code/error/message', () => {
  const body = apiErrorBody('unauthorized', { code: 'hacked', error: 'hacked', message: 'hacked', extra: 1 });
  expect(body.code).toBe('unauthorized');
  expect(body.error).not.toBe('hacked');
  expect(body.message).not.toBe('hacked');
  expect(body.extra).toBe(1);
});
