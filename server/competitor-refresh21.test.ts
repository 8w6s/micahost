import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp21 (2026-12-27): game/server updates & maintenance truth.
// Competitors headline automatic updates and published maintenance
// notice: UltaHost's Vietnam-facing game page advertises automatic
// updates for 50+ Steam games, "always kept on the latest official
// version and patches" (crawl 16 hours); Shockbyte and Apex are
// reported advertising automatic (version) updates (comparison
// coverage, crawl 1-23 days). DatHost publishes fixed daily
// 30-minute maintenance windows with email at least 12 hours ahead
// and in-game warnings (crawl 2 hours); Lagless SLA promises 48h
// notice when practicable (crawl 6 hours), OmneHosting 24h (crawl
// <1 hour). Micahost truth today: the egg install script runs ONCE
// at provisioning (agent marker .mica-installed), no egg startup
// command runs steamcmd/app_update, and the panel has no self-serve
// game-update/reinstall button — so a server stays on its
// provisioned version until a support-confirmed change. Addons
// installed via the panel do have update-check + one-click update.
// There is no fixed maintenance window, no notice-hours commitment
// and no scheduled restart cycle in code; game containers use
// unless-stopped so a crashed/restarted node brings them back.
// Mismatch fixed: the customer-facing Rust blurb said "force wipe +
// mandatory update on the first Thursday" as if the update happens
// by itself; it now states the server does not update itself.
// Fix within feature freeze: publish the plain model in FAQ/terms/
// buying notes/panel. No auto-update or notice promise added.
describe('competitor-refresh21 update/maintenance truth is public and true', () => {
  test('logic behind the published update model exists', () => {
    const agent = read('agent/agent.ts');
    // Install script runs once, gated by the marker file.
    expect(agent).toContain('!fs.existsSync(path.join(dir, INSTALL_MARKER))'); // bughunt54 const
    // Game containers restart by themselves after crash/node restart.
    expect(agent).toContain("{ Name: 'unless-stopped' }");
    // No egg startup command updates the game on (re)start.
    const eggDir = join(import.meta.dir, '..', 'eggs');
    for (const file of readdirSync(eggDir).filter((f) => f.endsWith('.mica.json'))) {
      const egg = JSON.parse(readFileSync(join(eggDir, file), 'utf8'));
      const startup = String(egg.startup ?? '');
      expect(startup, file).not.toContain('steamcmd');
      expect(startup, file).not.toContain('app_update');
    }
    // Addon update-check + one-click update really exist in panel.
    expect(read('src/components/AddonInstaller.astro')).toContain('data-addon-check-updates');
    expect(read('src/lib/locales/panel-vi.ts')).toContain("adUpdateBtn: 'Cập nhật'");
    expect(read('server/modpack-installer.ts')).toContain('updateAvailable');
    // Rust blurb no longer implies the mandatory update happens alone.
    const rust = read('eggs/rust.mica.json');
    expect(rust).not.toContain('update bắt buộc');
    expect(rust).toContain('server không tự cập nhật');
    expect(read('src/lib/locales/surfaces-en.ts')).toContain(
      'the server does not update itself, so Micahost must update it on a confirmed request',
    );
    // No generated surface promises automatic game updates or a
    // maintenance notice commitment.
    for (const rel of [
      'src/lib/locales/vi.ts',
      'src/lib/locales/en.ts',
      'src/lib/locales/surfaces-vi.ts',
      'src/lib/locales/surfaces-en.ts',
      'src/lib/locales/legal-vi.ts',
      'src/lib/locales/legal-en.ts',
    ]) {
      const text = read(rel).toLowerCase();
      expect(text, rel).not.toContain('tự động cập nhật phiên bản mới nhất');
      expect(text, rel).not.toContain('luôn được cập nhật tự động');
      expect(text, rel).not.toContain('automatically updates your server');
      expect(text, rel).not.toContain('always on the latest version');
      expect(text, rel).not.toContain('báo trước 24 giờ');
      expect(text, rel).not.toContain('24 hours in advance');
    }
  });

  test('home FAQ publishes update/maintenance truth in VI and EN', () => {
    const vi = read('src/lib/locales/vi.ts');
    expect(vi).toContain("q12: 'Game ra bản mới thì server có tự cập nhật không? Bảo trì thế nào?'");
    expect(vi).toContain('Không tự cập nhật. Server game được cài một lần khi cấp phát');
    expect(vi).toContain('khởi động lại không cài lại hay nâng phiên bản');
    expect(vi).toContain('Rust force wipe hằng tháng');
    expect(vi).toContain('Panel chưa có nút tự cập nhật game');
    expect(vi).toContain('kiểm tra bản mới và cập nhật một chạm');
    expect(vi).toContain('chưa có khung giờ bảo trì cố định hay cam kết báo trước một số giờ cụ thể');
    expect(vi).toContain('không có lịch khởi động lại định kỳ');
    expect(vi).toContain('bảo trì có thông báo trước không tính vào downtime theo trang SLA');
    const en = read('src/lib/locales/en.ts');
    expect(en).toContain('does my server update itself? What about maintenance?');
    expect(en).toContain('It does not update itself. A game server is installed once at provisioning');
    expect(en).toContain('restarting does not reinstall or upgrade it');
    expect(en).toContain('monthly Rust force wipe');
    expect(en).toContain('no self-serve game-update button yet');
    expect(en).toContain('update in one click');
    expect(en).toContain('no fixed maintenance window and does not promise a specific number of notice hours');
    expect(en).toContain('no scheduled restart cycle');
    expect((read('src/pages/index.astro') + read('src/components/FaqSection.astro'))).toContain('[m.landing.faq.q12, m.landing.faq.a12]');
  });

  test('terms section 4 carries the update/maintenance bullet in VI and EN', () => {
    const vi = read('src/lib/locales/legal-vi.ts');
    expect(vi).toContain('Cập nhật game và bảo trì (server game): server được cài một lần khi cấp phát');
    expect(vi).toContain('Micahost không tự cập nhật phiên bản game');
    expect(vi).toContain('chỉ dựa vào việc cập nhật khi Micahost đã xác nhận');
    expect(vi).toContain('chưa có khung giờ bảo trì cố định hay cam kết báo trước một số giờ cụ thể');
    const en = read('src/lib/locales/legal-en.ts');
    expect(en).toContain('Game updates and maintenance (game servers): a server is installed once at provisioning');
    expect(en).toContain('Micahost does not automatically update the game version');
    expect(en).toContain('only rely on an update once Micahost has confirmed it');
    expect(en).toContain('no fixed maintenance window and does not promise a specific number of notice hours');
    // SLA maintenance exclusion stays; bughunt54 dropped the word
    // implying a maintenance schedule exists.
    expect(vi).toContain('Không tính vào thời gian downtime đối với bảo trì có thông báo trước');
    expect(en).toContain('Maintenance announced in advance');
  });

  test('buying and panel surfaces carry the short update note', () => {
    const vi = read('src/lib/locales/surfaces-vi.ts');
    expect(vi).toContain('updateShort:');
    expect(vi).toContain('không tự cập nhật khi game ra bản mới');
    expect(vi).toContain("updateStickyTag: 'game không tự cập nhật");
    const en = read('src/lib/locales/surfaces-en.ts');
    expect(en).toContain('updateShort:');
    expect(en).toContain('does not update itself when the game releases a new version');
    expect(en).toContain("updateStickyTag: 'no auto game updates");
    expect(read('src/pages/games/index.astro')).toContain('data-games-update-note');
    expect(read('src/pages/games/[slug].astro')).toContain('data-game-update-note');
    expect(read('src/components/CatalogCompareMatrix.astro')).toContain('data-matrix-update-note');
    const ws = read('src/components/CustomerWorkspace.astro');
    expect(ws).toContain('data-order-update-note');
    expect(ws).toContain('data-mobile-update-tag');
    expect(read('src/components/SessionRental.astro')).toContain('pricingCompare.updateShort');
    expect(read('src/components/EggRecipes.astro')).toContain('data-er-update-note');
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain('Game không tự cập nhật khi nhà phát hành ra bản mới');
    expect(panel).toContain('The game does not update itself when the publisher releases a new version');
  });
});
