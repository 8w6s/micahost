import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp27 (2026-12-28): console & panel capabilities / scheduled tasks.
// Competitors headline them: vProxy vPanel (crawl <1 hour) publishes
// live console, whitelist/OP/bans/online list, scheduled restarts and
// backups with in-game notices; Minecraft Hosting Pro (crawl 1 day)
// publishes a server.properties form, five player lists and 20 daily
// tasks incl. console commands; MineXHost (crawl 1 day) and
// OmneHosting (crawl 2 hours) publish player manager + schedules;
// DedicatedMC (crawl <1 hour) publishes web whitelist/kick/ban and
// cron-style scheduled tasks. Micahost truth: game/code console sends
// stdin commands (not shell), log shows latest 300 lines, power
// buttons exist with no restart warning countdown, no player-manager
// UI / TPS readout / properties form, and no panel scheduler for
// game/code — managed backups run on Micahost's cycle, cron-runner
// follows its own cron config, and panel schedules exist only for
// Proxmox VPS (max 12, daily/weekly, Vietnam time). Mismatch fixed:
// console copy claimed the browser keeps 600 log lines while the
// logs endpoint returns 300.
describe('comp27 console/panel/scheduled-tasks truth anchored to code', () => {
  test('console is stdin commands, 300 log lines, power without warning countdown', () => {
    const api = read('src/pages/api/panel/[id]/[action].ts');
    expect(api).toContain('getAgentLogs(node, containerId, 300)');
    expect(api).toContain('getDockerContainerLogs(node, containerId, 300)');
    expect(api).toContain('command.length > 500');
    expect(api).toContain('never shell exec');
    expect(api).toContain('sendAgentConsoleCommand(node, containerId, command)');
    expect(api).toContain("signal !== 'start' && signal !== 'stop' && signal !== 'restart' && signal !== 'kill'");
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain('data-power="restart"');
    expect(panel).toContain('data-power="kill"');
    // No player-manager / TPS widget exists in the panel component.
    expect(panel).not.toContain('data-player-list');
    expect(panel).not.toContain('data-whitelist');
    // Log copy matches the 300-line endpoint, not the old 600 claim.
    expect(read('src/lib/locales/panel-vi.ts')).toContain('panel hiện 300 dòng log gần nhất');
    expect(read('src/lib/locales/panel-en.ts')).toContain('the panel shows the latest 300 log lines');
    expect(read('src/lib/locales/panel-vi.ts')).not.toContain('600 dòng log');
    expect(read('src/lib/locales/panel-en.ts')).not.toContain('600 log lines');
  });

  test('scheduled tasks exist only for Proxmox VPS; backup/cron cycles are separate', () => {
    const shop = read('server/shop.ts');
    expect(shop).toContain("existing.kind !== 'vps'");
    expect(shop).toContain('if (count >= 12) throw new Error(\'schedule limit reached\')');
    expect(shop).toContain("const allowedActions: ServerScheduleAction[] = ['start', 'shutdown', 'reboot', 'snapshot', 'backup']");
    expect(shop).toContain('if (!proxmoxConfigured()) return 0;');
    const page = read('src/pages/panel/[id].astro');
    expect(page).toContain("const schedules = !isGame && service.panel_type === 'vps' ? listServerSchedules(service.id, service.account_id) : [];");
    // Managed backup defaults published as 24h / keep 3.
    const backups = read('server/service-backups.ts');
    expect(backups).toContain("envInt('MICAHOST_BACKUP_INTERVAL_HOURS', 24,");
    expect(backups).toContain("envInt('MICAHOST_BACKUP_KEEP_SCHEDULED', 3,");
    // Cron-runner follows its own expression in Vietnam time.
    const cron = read('eggs/cron-runner.mica.json');
    expect(cron).toContain('CRON_EXPRESSION');
    expect(cron).toContain('Asia/Ho_Chi_Minh');
  });

  test('published copy states console, players, config and schedule truth VI+EN', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('q18:');
    expect(vi).toContain('hiện 300 dòng gần nhất');
    expect(vi).toContain('chưa có trang quản lý người chơi dạng nút bấm kick/ban/OP/whitelist');
    expect(vi).toContain('panel game/code chưa có lịch tự khởi động lại');
    expect(vi).toContain('tối đa 12 lịch hằng ngày hoặc hằng tuần theo giờ Việt Nam');
    expect(en).toContain('q18:');
    expect(en).toContain('latest 300 lines');
    expect(en).toContain('no button-based player manager for kick/ban/OP/whitelist');
    expect(en).toContain('the game/code panel has no schedule to restart');
    expect(en).toContain('up to 12 daily or weekly schedules in Vietnam time');
    expect((read('src/pages/index.astro') + read('src/components/FaqSection.astro'))).toContain('[m.landing.faq.q18, m.landing.faq.a18]');
    const svi = read('src/lib/locales/surfaces-vi.ts');
    const sen = read('src/lib/locales/surfaces-en.ts');
    for (const key of ['panelShort:', 'codePanelShort:', 'vpsPanelShort:', 'panelStickyTag:']) {
      expect(svi).toContain(key);
      expect(sen).toContain(key);
    }
    expect(svi).toContain('chưa có lịch tác vụ tự khởi động lại/gửi lệnh theo giờ bạn chọn');
    expect(sen).toContain('no scheduled task to restart or send a command at a time you pick');
    const order = read('src/components/CustomerWorkspace.astro');
    expect(order).toContain('data-order-panel-note');
    expect(order).toContain('pricingCompareCopy.panelShort');
    expect(order).toContain('pricingCompareCopy.codePanelShort');
    expect(order).toContain('pricingCompareCopy.vpsPanelShort');
    expect(order).toContain('data-mobile-panel-tag');
  });

  test('panel settings card and legacy tab aliases land on the truth', () => {
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain('data-panel-console-tasks');
    expect(panel).toContain('Console, người chơi và lịch tác vụ');
    expect(panel).toContain('chưa có danh sách người chơi đang online hay chỉ số TPS riêng');
    expect(panel).toContain('Server game chưa có lịch tác vụ trong panel');
    expect(panel).toContain("const legacyPanelTabAliases = ['schedules', 'schedule', 'tasks', 'players', 'whitelist'];");
    expect(read('src/pages/panel/[id].astro')).toContain("'schedules', 'schedule', 'tasks', 'players', 'whitelist'");
  });
});
