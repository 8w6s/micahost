import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// UX26 (2026-12-28): console/panel/scheduler comprehension + mobile.
// Walked as a real user after comp27/hunt60. Findings fixed here:
// cron.json was only mentioned in a Settings paragraph (no link, no
// "saving applies without restart" although the runner re-reads the
// file every tick); the VPS demo hid the schedule form behind a
// "cannot create yet" dead end; schedule validation errors reached
// Vietnamese customers as raw English codes; suspended/expired owners
// could not disable/delete schedules despite the tab copy; the
// console input shared the send button's aria-label, stayed enabled
// while the server was off, and send failures landed in an off-screen
// page-top banner; restart confirm still spoke only to game players;
// the order sticky bar stacked ~10 disclosure tags over half the
// phone. No new scheduler/player-manager/log features (freeze).
describe('ux26 console/panel/scheduler comprehension', () => {
  test('cron.json path is one tap from console and saving needs no restart', () => {
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain("installerCtx?.eggId === 'cron-runner'");
    expect(panel).toContain('data-cron-note');
    expect(panel).toContain('Lưu xong lịch mới tự áp dụng, không cần khởi động lại');
    expect(panel).toContain('Saving applies the new schedule without a restart');
    expect(panel).toContain("Mở Tệp để sửa cron.json");
    // Truth anchor: the runner re-reads cron.json on every tick.
    const egg = JSON.parse(read('eggs/cron-runner.mica.json'));
    const runner: string = egg.mica.files.templates['mica-cron.mjs'];
    expect(runner).toContain('const loadConfig = () => {');
    expect(runner).toContain('const { expression, command } = loadConfig();');
    expect(egg.description).toContain('không cần khởi động lại');
    expect(read('src/lib/locales/vi.ts')).toContain('lưu xong lịch mới tự áp dụng không cần khởi động lại');
    expect(read('src/lib/locales/en.ts')).toContain('saving applies it without a restart');
    expect(read('server/modpack-installer.ts')).toContain('eggId: string | null;');
  });

  test('console input, offline state, feedback and log reading are explicit', () => {
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain('aria-label={g.conInputLabel}');
    expect(panel).not.toContain("placeholder={lang === 'en' ? 'Type a command...'");
    expect(panel).toContain('g.conPlaceholderOffline');
    expect(panel).toContain('data-console-feedback');
    expect(panel).toContain('data-log-latest');
    expect(panel).toContain('tabindex="0"');
    expect(panel).toContain("aria-label={lang === 'en' ? 'Force kill' : 'Ép dừng ngay'}");
    const vi = read('src/lib/locales/panel-vi.ts');
    const en = read('src/lib/locales/panel-en.ts');
    expect(vi).toContain('bấm để điền, chưa gửi');
    expect(en).toContain('tap to fill, not sent yet');
    // Restart confirm speaks to code/bot owners too, not only players.
    expect(vi).toContain('kết nối hiện tại (người chơi/bot) sẽ bị ngắt');
    expect(en).toContain('current connections (players/bots) drop');
    expect(vi).not.toContain("jsStopTitle: 'Dừng game server'");
    expect(en).not.toContain("jsStopTitle: 'Stop Game Server'");
  });

  test('settings card is scannable with action links, aliases unchanged', () => {
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain('gp-settings-subhead');
    expect(panel).toContain('Console và nguồn');
    expect(panel).toContain('Người chơi và tệp cấu hình');
    expect(panel).toContain('Mở Console');
    const page = read('src/pages/panel/[id].astro');
    expect(page).toContain("'schedules', 'schedule', 'tasks', 'players', 'whitelist'");
  });

  test('VPS schedules: preview form, cap/inactive states, next-run preview', () => {
    const vps = read('src/components/ServerControlPanel.astro');
    expect(vps).toContain('const canCreateSchedule = (preview || hasProxmoxVm)');
    expect(vps).toContain('data-schedule-count');
    expect(vps).toContain('data-schedule-next-preview');
    expect(vps).toContain('scheduleServiceInactive');
    expect(vps).toContain('inputmode="numeric"');
    expect(vps).toContain('panel-schedule-meta');
    // Server cap the count mirrors.
    expect(read('server/shop.ts')).toContain('if (count >= 12)');
  });

  test('schedule errors are localized and cleanup survives suspension', () => {
    const page = read('src/pages/panel/[id].astro');
    expect(page).toContain("'schedule limit reached': pId.errScheduleLimit");
    expect(page).toContain("'invalid schedule time': pId.errScheduleTime");
    expect(page).toContain("intent !== 'schedule-toggle' && intent !== 'schedule-delete'");
    expect(read('src/lib/locales/panel-vi.ts')).toContain('Đã đủ 12 lịch. Xóa một lịch cũ');
    expect(read('src/lib/locales/panel-en.ts')).toContain('All 12 schedule slots are used');
  });

  test('order sticky bar keeps price, location and panel tag only', () => {
    const css = read('src/styles/workspace/mobile.css');
    expect(css).toContain('small:not([data-mobile-location]):not([data-mobile-panel-tag])');
    // Full disclosure notes remain in the order summary itself.
    expect(read('src/components/CustomerWorkspace.astro')).toContain('data-order-panel-note');
    expect(read('src/components/CustomerWorkspace.astro')).toContain('data-mobile-panel-tag');
  });
});
