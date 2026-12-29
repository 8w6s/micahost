import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp17 (2026-12-27): version / server-type / game switching.
// Competitors publish a self-serve version changer as a default panel
// feature: Apex (crawl 13h) switches version or game type from a
// dropdown, Shockbyte (crawl 6-11h) changes type/version/build in the
// panel, DedicatedMC (crawl 17h) headlines a jar switcher, and
// TheGameHosting (crawl 5h) lists 28+ platforms in its Version
// Changer on every plan; NextyHost (updated 15 days, crawl 2h) and
// DoomHosting (updated 46 days, crawl 2h) publish an egg/game
// switcher with reinstall. Micahost truth today: version and server
// type are set at provisioning from the plan config, egg defaults
// (Paper 26.3, Fabric 26.3, Terraria vanilla) or a community recipe;
// the game panel has no version/reinstall/switch tab or action, and
// addons plus .micasnap import are filtered/blocked by the
// provisioned version+loader. Public copy said none of this, so a
// buyer needing an older version for a plugin/mod, Folia/Purpur, or
// a later switch to another game discovered the gap after paying.
// Copy-only fix, feature freeze; no switcher promised.
describe('competitor-refresh17 version/type/game-switch truth is public and true', () => {
  test('logic behind the published version model exists', () => {
    // Egg defaults are what provisioning seeds without an override.
    const paper = JSON.parse(read('eggs/minecraft-paper.mica.json'));
    const paperVars = Object.fromEntries(paper.variables.map((v: any) => [v.envVariable, v.defaultValue]));
    expect(paperVars.SERVER_SOFTWARE).toBe('paper');
    expect(paperVars.MINECRAFT_VERSION).toBe('26.3');
    const modded = JSON.parse(read('eggs/minecraft-modded.mica.json'));
    const moddedVars = Object.fromEntries(modded.variables.map((v: any) => [v.envVariable, v.defaultValue]));
    expect(moddedVars.LOADER).toBe('fabric');
    expect(moddedVars.MINECRAFT_VERSION).toBe('26.3');
    const terraria = JSON.parse(read('eggs/terraria.mica.json'));
    expect(terraria.variables.find((v: any) => v.envVariable === 'MODE')?.defaultValue).toBe('vanilla');
    // Recipe variables are creation-time overrides, incl. version keys.
    const recipe = read('server/egg-recipe.ts');
    expect(recipe).toContain('"MINECRAFT_VERSION": "required|string|max:20"');
    expect(recipe).toContain('"SERVER_SOFTWARE": "required|string|in:paper,folia,purpur"');
    expect(recipe).toContain('"LOADER": "required|string|in:fabric,forge,neoforge"');
    // No version/reinstall/switch tab on the game panel.
    const panel = read('src/pages/panel/[id].astro');
    expect(panel).toContain("const validGameTabs = ['overview', 'console', 'files', 'addons', 'backups', 'settings'];");
    // No self-serve switch action in the panel API.
    const action = read('src/pages/api/panel/[id]/[action].ts');
    for (const name of ['version-change', 'change-version', 'switch-game', 'egg-change', 'reinstall-server']) {
      expect(action).not.toContain(name);
    }
    // Addons are filtered by the provisioned version + loader.
    const installer = read('server/modpack-installer.ts');
    expect(installer).toContain('egg defaults <');
    // Bughunt49: exact identity values only (no trim/lowercase
    // fallback to a type the installer would reject).
    expect(installer).toContain("const mcVersion = env.MINECRAFT_VERSION ?? '';");
    // .micasnap import blocks a version/loader mismatch.
    expect(read('server/micasnap.ts')).toContain('Phiên bản Minecraft/loader của server không khớp bản chụp');
    // No public surface claims a one-click version/game switcher.
    for (const rel of ['src/lib/locales/vi.ts', 'src/lib/locales/en.ts', 'src/lib/locales/legal-vi.ts', 'src/lib/locales/legal-en.ts', 'src/lib/locales/surfaces-vi.ts', 'src/lib/locales/surfaces-en.ts']) {
      const text = read(rel);
      expect(text).not.toContain('đổi phiên bản một chạm');
      expect(text).not.toContain('one-click version');
      expect(text).not.toContain('Version Changer');
      expect(text).not.toContain('jar switcher');
    }
  });

  test('VI copy: FAQ and terms state provisioned version, no self-serve switch', () => {
    const vi = read('src/lib/locales/vi.ts');
    expect(vi).toContain("q8: 'Đổi phiên bản, loại server hoặc game sau khi mua được không?'");
    expect(vi).toContain('được đặt theo cấu hình gói, egg hoặc công thức cộng đồng khi cấp phát');
    expect(vi).toContain('Panel hiện chưa có nút tự đổi phiên bản, đổi loại server/loader, cài lại sạch hay đổi sang game khác');
    expect(vi).toContain('đừng mua dựa trên giả định đổi được sau trong panel');
    expect(vi).toContain('được lọc theo đúng phiên bản và loader đang cấp');
    expect(vi).toContain('chờ xác nhận trước khi trả tiền');
    expect(vi).toContain('Hạ phiên bản Minecraft cũng không an toàn cho world đã mở ở phiên bản mới hơn');
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('[m.landing.faq.q8, m.landing.faq.a8],');
    const legal = read('src/lib/locales/legal-vi.ts');
    expect(legal).toContain('Phiên bản, loại server và đổi game (server game)');
    expect(legal).toContain('Panel chưa có chức năng tự đổi phiên bản, đổi loại server/loader, cài lại sạch hay đổi dịch vụ đang chạy sang game khác');
    expect(legal).toContain('Micahost không cam kết thực hiện các thay đổi đó cho dịch vụ đang chạy');
    expect(legal).toContain('chỉ dựa vào một thay đổi như vậy khi Micahost đã xác nhận trước');
  });

  test('EN copy mirrors VI', () => {
    const en = read('src/lib/locales/en.ts');
    expect(en).toContain("q8: 'Can I change the version, server type or game after buying?'");
    expect(en).toContain('are set from the plan configuration, egg or community recipe when the service is provisioned');
    expect(en).toContain('does not yet have a self-serve button to change the version, change the server type/loader, do a clean reinstall or switch a running service to a different game');
    expect(en).toContain('do not buy assuming you can change it later in the panel');
    expect(en).toContain('are filtered to the exact version and loader provisioned');
    expect(en).toContain('wait for confirmation before paying');
    expect(en).toContain('Downgrading Minecraft is also not safe for a world already opened on a newer version');
    const legal = read('src/lib/locales/legal-en.ts');
    expect(legal).toContain('Version, server type and game switching (game servers)');
    expect(legal).toContain('does not yet offer self-serve version changes, server-type/loader changes, clean reinstalls or switching a running service to a different game');
    expect(legal).toContain('Micahost does not commit to making those changes for a running service');
    expect(legal).toContain('rely on such a change only once Micahost has confirmed it in advance');
  });
});
