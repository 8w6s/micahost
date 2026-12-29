import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildLaunchChecks, type LaunchSnapshot } from './launch-readiness';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

function snapshot(overrides: Partial<LaunchSnapshot> = {}): LaunchSnapshot {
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
    gameLine: { published: 1, drafts: 20, blocked: 36 },
    codeLine: { published: 0, drafts: 50, blocked: 0 },
    publishedUnpinnedImages: [],
    draftUnpinnedImageCount: 0,
    infraEnabled: false,
    ovhConfigured: false,
    ovhAllowOrder: false,
    enabledNodeCount: 0,
    agents: { total: 0, up: 0, degraded: 0, down: 0, unknown: 0, stale: 0 },
    backupDir: '/var/lib/micahost/backups',
    backupDirWritable: true,
    backupOffsiteConfigured: true,
    smtpReady: true,
    metricsTokenSet: true,
    turnstileConfigured: true,
    // Age policy decided+enforced so this snapshot isolates the node
    // blocker (undecided age policy blocks too — age-prep.test.ts).
    agePolicy: { registerMinAge: 13, purchaseMinAge: 18, enforcedAck: true, invalid: [] },
    nodeCoverageOk: false,
    nodeCoverageDetail: 'no enabled mica-agent node; no node in: Singapore, SG',
    ...overrides,
  };
}

describe('ux-audit6 regressions (admin launch/publish + customer interest/session)', () => {
  test('launch: no node is one blocker, not two, and its fix link is reachable', () => {
    const checks = buildLaunchChecks(snapshot());
    const blockers = checks.filter((c) => c.status === 'block');
    // Same root cause (no Mica Agent node) must not be counted twice.
    expect(blockers.map((c) => c.id)).toEqual(['node']);
    // Infra pages redirect to /admin/ while the flag is off — the fix
    // link must go to the env page that can actually unblock it.
    expect(blockers[0].href).toBe('/admin/env/');
  });

  test('launch: coverage mismatch with a live node still blocks, in plain VI', () => {
    const checks = buildLaunchChecks(snapshot({
      infraEnabled: true,
      ovhConfigured: true,
      enabledNodeCount: 1,
      agents: { total: 1, up: 1, degraded: 0, down: 0, unknown: 0, stale: 0 },
      nodeCoverageDetail: 'no node in: Singapore, SG; largest published plan 16GB > largest node 8GB',
      nodeCoverageDetailVi: 'chưa có node ở: Singapore, SG; gói đã xuất bản lớn nhất 16GB > node lớn nhất 8GB',
    } as Partial<LaunchSnapshot>));
    const coverage = checks.find((c) => c.id === 'node-coverage');
    expect(coverage?.status).toBe('block');
    expect(coverage?.href).toBe('/admin/infrastructure/');
    expect(coverage?.detailVi).toContain('chưa có node ở');
    expect(coverage?.detailVi).not.toContain('no node in');
    expect(coverage?.detailEn).toContain('no node in');
  });

  test('publish: enabled plans are "published", not claimed on sale', () => {
    const vi = read('src/lib/locales/surfaces-vi.ts');
    const en = read('src/lib/locales/surfaces-en.ts');
    expect(vi).toContain("badgePublished: 'Đã xuất bản'");
    expect(en).toContain("badgePublished: 'Published'");
    expect(vi).not.toContain('{published} đang mở bán');
    expect(en).not.toContain('{published} on sale');
  });

  test('publish: long block reasons collapse instead of repeating per preset', () => {
    const src = read('src/components/AdminPublish.astro');
    expect(src).toContain('pub-block-details');
    // Gate line at the top carries the interest figure (not committed)
    // so the node decision does not need a scroll past every plan row.
    expect(src).toContain('gate.interestMonthlyVnd');
    expect(src).toContain('không vào cổng cứng');
    // Confirm dialog summarizes price per plan, not names only.
    expect(src).toContain('data-pub-price');
    expect(src).toContain('priceInput');
  });

  test('customer home: demand-only interest is not promised a launch notice', () => {
    const src = read('src/components/CustomerWorkspace.astro');
    expect(src).toContain('demandOnly');
    expect(src).toContain('chỉ báo nếu sau này bán được');
    expect(src).toContain('only notify if it can be sold later');
    // Notified + enabled interest is actionable from home.
    // Bughunt27: live salesOpen (orderable + node on), not enabled=1.
    expect(src).toContain("e.status === 'notified' && e.salesOpen");
  });

  test('session list: mobile row cannot squeeze the title to a sliver', () => {
    const src = read('src/components/SessionRental.astro');
    expect(src).toContain('.sr-session-main { flex: 1 1 calc(100% - 40px); }');
    expect(src).toContain('.sr-session-side { order: 3;');
    const vi = read('src/lib/locales/surfaces-vi.ts');
    // Badge already says "Đang gom tiền" — the side note must not repeat it.
    expect(vi).toContain("collectingShare: 'Bấm để gửi link cho bạn bè'");
  });
});
