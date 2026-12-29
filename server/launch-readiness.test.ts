import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'micahost-launch-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const launch = await import('./launch-readiness');
const demoGuard = await import('./demo-guard');
const envValidation = await import('./env-validation');
let db = accounts.database();

beforeAll(() => {
  // Full-suite: DB singleton may hold a previous file's data — open a
  // clean DB so seed/collect assertions are deterministic.
  accounts.closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'launch.sqlite');
  db = accounts.database();
});

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

type Snapshot = Parameters<typeof launch.buildLaunchChecks>[0];

function goodSnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    production: true,
    snapshotErrors: [],
    envErrors: [],
    envWarnings: [],
    demoFlagsOn: [],
    adminCount: 1,
    adminPasswordEnvSet: false,
    demoAccountCount: 0,
    demoProductEnabledCount: 0,
    legacyDemoOrderCount: 0,
    payments: { sepay: true, vietqr: true, wallet: true, crypto: false, paypal: false, cardKind: null },
    pricingConfigSaved: true,
    publishConfigSaved: true,
    quota: {
      config: { nodeRamGb: 32, hostReserveRamGb: 4, quotaPercent: 30, waitlistHoldHours: 48, waitlistNotifyMode: 'auto', freePoolPercentOfNode: 5 },
      quotaRamGb: 8.4,
      remainingRamGb: 8.4,
      full: false,
    },
    gameLine: { published: 12, drafts: 40, blocked: 1 },
    codeLine: { published: 3, drafts: 20, blocked: 0 },
    publishedUnpinnedImages: [],
    draftUnpinnedImageCount: 0,
    infraEnabled: true,
    ovhConfigured: true,
    ovhAllowOrder: false,
    enabledNodeCount: 1,
    agents: { total: 1, up: 1, degraded: 0, down: 0, unknown: 0, stale: 0 },
    backupDir: '/var/lib/micahost/backups',
    backupDirWritable: true,
    backupOffsiteConfigured: true,
    smtpReady: true,
    smtpVerifiedAt: Date.now(),
    turnstileVerifiedAt: Date.now(),
    lastSuccessfulBackupAt: Date.now(),
    now: Date.now(),
    metricsTokenSet: true,
    turnstileConfigured: true,
    agePolicy: { registerMinAge: 13, purchaseMinAge: 18, enforcedAck: true, invalid: [] },
    ...overrides,
  };
}

const byId = (checks: ReturnType<typeof launch.buildLaunchChecks>, id: string) =>
  checks.find((c) => c.id === id)!;

test('launch: fully configured host has no blockers, manual drills remain', () => {
  const checks = launch.buildLaunchChecks(goodSnapshot());
  const summary = launch.summarizeLaunchChecks(checks, true);
  // Đợt 24: manual drills remaining = conditional, not ready to sell.
  expect(summary.readyToSell).toBe(false);
  expect(summary.verdict).toBe('conditional');
  expect(summary.counts.block).toBe(0);
  expect(summary.counts.warn).toBe(0);
  expect(summary.counts.manual).toBe(3);
  // Every check is bilingual and fixable ones deep-link into admin.
  for (const entry of checks) {
    expect(entry.titleVi.length).toBeGreaterThan(0);
    expect(entry.titleEn.length).toBeGreaterThan(0);
    expect(entry.detailVi.length).toBeGreaterThan(0);
    expect(entry.detailEn.length).toBeGreaterThan(0);
  }
  expect(byId(checks, 'payment').href).toBe('/admin/settings/');
  expect(byId(checks, 'publish-game').href).toBe('/admin/publish/');
});

test('launch: fresh unconfigured host blocks on admin/payment/publish/node', () => {
  const checks = launch.buildLaunchChecks(goodSnapshot({
    adminCount: 0,
    payments: { sepay: false, vietqr: false, wallet: true, crypto: false, paypal: false, cardKind: null },
    gameLine: { published: 0, drafts: 56, blocked: 1 },
    codeLine: { published: 0, drafts: 30, blocked: 0 },
    enabledNodeCount: 0,
    agents: { total: 0, up: 0, degraded: 0, down: 0, unknown: 0, stale: 0 },
  }));
  const summary = launch.summarizeLaunchChecks(checks, true);
  expect(summary.readyToSell).toBe(false);
  for (const id of ['admin', 'payment', 'publish-game', 'publish-code', 'node']) {
    expect(byId(checks, id).status).toBe('block');
  }
});

test('launch: code line unpublished is a choice when game sells', () => {
  const checks = launch.buildLaunchChecks(goodSnapshot({
    codeLine: { published: 0, drafts: 30, blocked: 0 },
  }));
  expect(byId(checks, 'publish-code').status).toBe('off');
  expect(launch.summarizeLaunchChecks(checks, true).counts.block).toBe(0);
});

test('launch: demo data/flags/mock cards block in production, warn in dev', () => {
  const dirty = {
    demoFlagsOn: ['TEST_MODE'],
    demoAccountCount: 2,
    demoProductEnabledCount: 1,
    payments: { sepay: true, vietqr: true, wallet: true, crypto: false, paypal: false, cardKind: 'mock' as const },
  };
  const prod = launch.buildLaunchChecks(goodSnapshot(dirty));
  expect(byId(prod, 'demo-data').status).toBe('block');
  expect(byId(prod, 'payment').status).toBe('block');
  const dev = launch.buildLaunchChecks(goodSnapshot({ ...dirty, production: false }));
  expect(byId(dev, 'demo-data').status).toBe('warn');
  expect(byId(dev, 'env').status).toBe('warn');
});

test('launch: unpinned published image blocks; draft-only warns', () => {
  const published = launch.buildLaunchChecks(goodSnapshot({
    publishedUnpinnedImages: ['Minecraft — 4GB (itzg/minecraft-server:latest)'],
  }));
  expect(byId(published, 'images').status).toBe('block');
  const draftOnly = launch.buildLaunchChecks(goodSnapshot({ draftUnpinnedImageCount: 75 }));
  expect(byId(draftOnly, 'images').status).toBe('warn');
});

test('launch: OVH order flag unlocked and dead agents surface correctly', () => {
  const checks = launch.buildLaunchChecks(goodSnapshot({
    ovhAllowOrder: true,
    agents: { total: 1, up: 0, degraded: 0, down: 1, unknown: 0, stale: 0 },
  }));
  expect(byId(checks, 'ovh').status).toBe('warn');
  expect(byId(checks, 'node').status).toBe('block');
  const infraOff = launch.buildLaunchChecks(goodSnapshot({ infraEnabled: false, ovhConfigured: false }));
  expect(byId(infraOff, 'ovh').status).toBe('off');
  // launch2: infra flag also hides node registration, so the off/node
  // checks must route to env, not the hidden infrastructure page.
  expect(byId(infraOff, 'ovh').href).toBe('/admin/env/');
  const noNodeInfraOff = launch.buildLaunchChecks(goodSnapshot({
    infraEnabled: false, ovhConfigured: false, enabledNodeCount: 0,
    agents: { total: 0, up: 0, degraded: 0, down: 0, unknown: 0, stale: 0 },
  }));
  expect(byId(noNodeInfraOff, 'node').status).toBe('block');
  expect(byId(noNodeInfraOff, 'node').href).toBe('/admin/env/');
  expect(byId(noNodeInfraOff, 'node').detailEn).toContain('MICAHOST_ENABLE_INFRA');
  // Pricing config is saved on the coupons page, not publish.
  expect(byId(checks, 'pricing').href).toBe('/admin/coupons/');
});

test('launch: backup dir unwritable blocks; no offsite/SMTP warns', () => {
  const checks = launch.buildLaunchChecks(goodSnapshot({
    backupDirWritable: false, backupOffsiteConfigured: false, smtpReady: false,
  }));
  expect(byId(checks, 'backup').status).toBe('block');
  expect(byId(checks, 'smtp').status).toBe('warn');
  const noOffsite = launch.buildLaunchChecks(goodSnapshot({ backupOffsiteConfigured: false }));
  expect(byId(noOffsite, 'backup').status).toBe('warn');
});

test('demo guard: previews open in dev, full-admin-only in production', () => {
  for (const path of ['/panel/demo', '/panel/demo/', '/panel/servers/demo', '/panel/game-servers/demo', '/ui-kit', '/ui-kit/']) {
    expect(demoGuard.isDemoPreviewPath(path)).toBe(true);
    expect(demoGuard.demoPreviewBlocked(path, { env: {} })).toBe(false);
    expect(demoGuard.demoPreviewBlocked(path, { env: { NODE_ENV: 'production' } })).toBe(true);
    expect(demoGuard.demoPreviewBlocked(path, { env: { NODE_ENV: 'production' }, role: 'customer' })).toBe(true);
    // Limited staff (admin role without full-admin) stays locked out.
    expect(demoGuard.demoPreviewBlocked(path, { env: { NODE_ENV: 'production' }, role: 'admin', fullAdmin: false })).toBe(true);
    expect(demoGuard.demoPreviewBlocked(path, { env: { NODE_ENV: 'production' }, role: 'admin', fullAdmin: true })).toBe(false);
    // Demo flags never reopen previews in production.
    expect(demoGuard.demoPreviewBlocked(path, { env: { NODE_ENV: 'production', TEST_MODE: '1' } })).toBe(true);
  }
  for (const path of ['/', '/panel/abc', '/panel/demo/extra', '/ui-kits', '/admin/launch']) {
    expect(demoGuard.isDemoPreviewPath(path)).toBe(false);
  }
});

test('env: MICAHOST_CARD_MOCK is a production boot error, not a warning', () => {
  const base = {
    NODE_ENV: 'production',
    MICAHOST_ORIGIN: 'https://micahost.space',
    MICAHOST_CONFIG_ENCRYPTION_KEY: '9f2c41a8b7e03d5f6a1c8e294b7d05f3a6c19e82b4d7f05a3c6e91b28d4f7a05',
  };
  const result = envValidation.validateProductionEnv({ ...base, MICAHOST_CARD_MOCK: '1' });
  expect(result.errors.some((e) => e.includes('MICAHOST_CARD_MOCK'))).toBe(true);
  expect(envValidation.validateProductionEnv(base).errors).toEqual([]);
});

test('seed: fresh catalog seeds drafts only — nothing enabled, no demo product', async () => {
  // Full-suite: seedCatalog's once-flag may already be spent by an
  // earlier file, so seed the draft lines directly on an empty catalog.
  db.run('DELETE FROM catalog_products');
  shop.seedGameDraftProducts();
  const codeHosting = await import('./code-hosting');
  codeHosting.seedCodeCatalogDrafts(db);
  const enabled = db.query<{ count: number }, []>(
    'SELECT COUNT(*) AS count FROM catalog_products WHERE enabled = 1',
  ).get()?.count ?? -1;
  expect(enabled).toBe(0);
  const demo = db.query<{ count: number }, []>(
    "SELECT COUNT(*) AS count FROM catalog_products WHERE id = 'micahost-demo-vps' OR name LIKE 'DEMO %'",
  ).get()?.count ?? -1;
  expect(demo).toBe(0);
  const drafts = db.query<{ count: number }, []>(
    "SELECT COUNT(*) AS count FROM catalog_products WHERE panel_type IN ('game', 'code') AND enabled = 0 AND is_template = 1",
  ).get()?.count ?? 0;
  expect(drafts).toBeGreaterThan(0);
  // No seeded/default admin or demo accounts on a fresh DB.
  expect(db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM accounts').get()?.count).toBe(0);
});

test('collect: snapshot from fresh DB flags the expected blockers', () => {
  const readiness = launch.collectLaunchReadiness({});
  expect(readiness.production).toBe(false);
  expect(readiness.readyToSell).toBe(false);
  const ids = readiness.checks.map((c) => c.id);
  for (const id of ['env', 'demo-data', 'admin', 'payment', 'pricing', 'publish-game', 'publish-code',
    'quota', 'images', 'ovh', 'node', 'backup', 'smtp', 'turnstile', 'observability']) {
    expect(ids).toContain(id);
  }
  expect(byId(readiness.checks, 'admin').status).toBe('block');
  expect(byId(readiness.checks, 'demo-data').status).toBe('ok');
  expect(byId(readiness.checks, 'publish-game').status).toBe('block');
});

test('L3: dev host with zero blockers is not readyToSell', () => {
  const checks = launch.buildLaunchChecks(goodSnapshot({ production: false }));
  const summary = launch.summarizeLaunchChecks(checks, false);
  expect(summary.counts.block).toBe(0);
  expect(summary.readyToSell).toBe(false);
  // Production twin: no blockers but manual drills remain, so the
  // verdict is conditional — not ready to sell (đợt 24).
  const prod = launch.summarizeLaunchChecks(launch.buildLaunchChecks(goodSnapshot()), true);
  expect(prod.readyToSell).toBe(false);
  expect(prod.verdict).toBe('conditional');
  expect(prod.counts.manual).toBe(3);
});

test('L4: snapshot read errors block the verdict (never fail open)', () => {
  const checks = launch.buildLaunchChecks(goodSnapshot({
    snapshotErrors: ['demo accounts', 'image pinning (catalog_products)'],
  }));
  expect(byId(checks, 'snapshot').status).toBe('block');
  expect(byId(checks, 'snapshot').detailVi).toContain('demo accounts');
  expect(launch.summarizeLaunchChecks(checks, true).readyToSell).toBe(false);
});

test('L4: node check requires a healthy Mica Agent, not just any enabled node', () => {
  // Lone proxmox/docker node: enabled, but no mica-agent at all.
  const nonAgent = launch.buildLaunchChecks(goodSnapshot({
    enabledNodeCount: 1,
    agents: { total: 0, up: 0, degraded: 0, down: 0, unknown: 0, stale: 0 },
  }));
  expect(byId(nonAgent, 'node').status).toBe('block');
  // Health read failed entirely.
  const unreadable = launch.buildLaunchChecks(goodSnapshot({ agents: null }));
  expect(byId(unreadable, 'node').status).toBe('block');
  // One healthy agent among others down: warn, not block.
  const mixed = launch.buildLaunchChecks(goodSnapshot({
    enabledNodeCount: 2,
    agents: { total: 2, up: 1, degraded: 0, down: 1, unknown: 0, stale: 0 },
  }));
  expect(byId(mixed, 'node').status).toBe('warn');
});

test('prod3: backup-success warns when last success is stale (>48h)', () => {
  const now = Date.now();
  const fresh = launch.buildLaunchChecks(goodSnapshot({
    lastSuccessfulBackupAt: now - 60_000, now,
  }));
  expect(byId(fresh, 'backup-success').status).toBe('ok');
  const stale = launch.buildLaunchChecks(goodSnapshot({
    lastSuccessfulBackupAt: now - 49 * 60 * 60 * 1000, now,
  }));
  expect(byId(stale, 'backup-success').status).toBe('warn');
  const never = launch.buildLaunchChecks(goodSnapshot({
    lastSuccessfulBackupAt: null, now,
  }));
  expect(byId(never, 'backup-success').status).toBe('warn');
});
