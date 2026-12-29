import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { latestAgentProbeAt } from './agent-health';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// UX30 (2026-12-28): status comprehension on mobile after comp31 +
// hunt64. The page told the truth but not what to do: "Đã cấu hình"
// did not say orderable, agent-down/partial rows rendered muted-grey
// like "not on sale" (tone keyed off the needs-setup label only), no
// row had a next step or link, "latest check" had no timestamp, the
// login banner dead-ended, and the admin banner form had no counter
// or enabled-but-empty warning.
describe('ux30 status comprehension', () => {
  test('latestAgentProbeAt is timestamp-only, enabled mica-agent only', () => {
    const db = new Database(':memory:', { create: true, strict: true });
    db.run(`CREATE TABLE infra_nodes (
      id TEXT PRIMARY KEY, driver TEXT, enabled INTEGER DEFAULT 1,
      agent_last_probe_at INTEGER
    )`);
    const insert = db.query(
      'INSERT INTO infra_nodes (id, driver, enabled, agent_last_probe_at) VALUES (?, ?, ?, ?)',
    );
    insert.run('a', 'mica-agent', 1, 1_000);
    insert.run('b', 'mica-agent', 1, 5_000);
    insert.run('off', 'mica-agent', 0, 9_000);
    insert.run('dk', 'docker', 1, 9_500);
    expect(latestAgentProbeAt(db)).toBe(5_000);
    db.run('DELETE FROM infra_nodes');
    expect(latestAgentProbeAt(db)).toBeNull();
    db.close();
    // Pre-migration DB (no health columns) must not throw.
    const legacy = new Database(':memory:', { create: true, strict: true });
    legacy.run('CREATE TABLE infra_nodes (id TEXT PRIMARY KEY)');
    expect(latestAgentProbeAt(legacy)).toBeNull();
    legacy.close();
  });

  test('every status row carries a plain action, explicit tone and link', () => {
    const page = read('src/pages/status/index.astro');
    expect(page).toContain('data-status-action');
    expect(page).toContain('data-region-action');
    expect(page).toContain('data-status-freshness');
    expect(page).toContain('data-status-legend');
    expect(page).toContain('data-status-sticky');
    expect(page).toContain('latestAgentProbeAt(database())');
    // Tone is explicit per row; the old label-keyed grey fallback is gone.
    expect(page).toContain("tone: containerState === 'ready' ? 'ok' : 'warn'");
    expect(page).not.toContain('item.label === m.status.stateNeedsSetup');
    // Shape + text, not color alone; 44px targets; sticky mobile bar.
    expect(page).toContain('clip-path: polygon');
    expect(page).toContain('min-height: 44px');
    expect(page).toContain('position: fixed');
    // Still no node identity in public scope.
    expect(page).not.toContain('node.name');
    expect(page).not.toContain('agent_last_seen');
  });

  test('action copy exists VI+EN and says wait / ticket / do not pay', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    for (const key of [
      'whatToDo', 'actionReady', 'actionPartial', 'actionAgentDown',
      'actionNoNode', 'actionPublished', 'actionNoPlans',
      'actionBillingReady', 'actionBillingDown', 'actionPortal',
      'actionRegionDown', 'actionRegionPartial', 'actionRegionPaused',
      'actionRegionUnavailable', 'lastAgentCheck', 'lastAgentCheckNever',
      'lastAgentCheckStale', 'legendOk', 'legendWarn', 'legendMuted',
    ]) {
      expect(vi).toContain(`${key}:`);
      expect(en).toContain(`${key}:`);
    }
    expect(vi).toContain('Bạn cần làm gì');
    expect(vi).toContain('Chưa nên đặt mới lúc này');
    expect(vi).toContain('Đừng chuyển tiền trước khi có đơn');
    expect(en).toContain('What you should do');
    expect(en).toContain('Do not transfer money before you have an order');
    // Plain labels: ready / not orderable / not on sale, not config-speak.
    expect(vi).toContain("stateOk: 'Sẵn sàng'");
    expect(vi).toContain("stateNeedsSetup: 'Chưa đặt được'");
    expect(en).toContain("stateOk: 'Ready'");
    expect(en).toContain("stateNeedsSetup: 'Not orderable yet'");
  });

  test('login banner links onward; admin form counts and warns empty', () => {
    const auth = read('src/components/AuthForm.astro');
    expect(auth).toContain('data-login-banner');
    expect(auth).toContain('href="/status/"');
    expect(auth).toContain('Xem trạng thái dịch vụ');
    const admin = read('src/components/AdminSecuritySettings.astro');
    expect(admin).toContain('data-banner-count');
    expect(admin).toContain('data-banner-empty-warning');
    expect(admin).toContain('banner đang bật nhưng nội dung trống');
    expect(admin).toContain('banner không tự hiện mốc thời gian');
  });

  test('FAQ q22, order and panel notes lead with the plain next step', () => {
    expect(read('src/lib/locales/vi.ts')).toContain('Tóm lại: trang trạng thái cho biết đặt được hay chưa');
    expect(read('src/lib/locales/en.ts')).toContain('In short: the status page says whether you can order');
    expect(read('src/lib/locales/surfaces-vi.ts')).toContain('đừng chờ thông báo tự động');
    expect(read('src/lib/locales/surfaces-en.ts')).toContain('do not wait for an automatic notice');
    expect(read('src/components/GameServerPanel.astro')).toContain('đừng chờ thông báo tự động');
  });
});
