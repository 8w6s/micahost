import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp11 (2026-12-27): switching-in check. PIKAMC's subdomain guide
// (updated 25 days before, crawl 1d) publishes a free subdomain that
// replaces IP:port; VinaHost (crawl 1h) publishes free data migration
// help; Pixalab (updated 4 days before, crawl <1h-5h) publishes an
// own address for friends. Micahost already ships both switch-in
// paths in the panel — world .zip import from a previous host
// (Minecraft Java, safety backup first) and one free subdomain per
// game service with Minecraft SRV + wake-on-join — but no public
// copy mentioned either, so a switcher comparing shops read
// micahost as "start over, remember IP:port". Copy-only fix under
// feature freeze; the subdomain stays conditional because it is
// off until MICAHOST_GAME_DOMAIN is configured.
describe('competitor-refresh11 switch-in paths are public and true', () => {
  test('logic behind the published paths exists', () => {
    const sub = read('server/shop/subdomain.ts');
    // Feature is off until the game domain is configured.
    expect(sub).toContain('MICAHOST_GAME_DOMAIN');
    expect(sub).toContain('export const SUBDOMAIN_RENAME_COOLDOWN_MS = 24 * 60 * 60 * 1000;');
    expect(sub).toContain('export const SUBDOMAIN_GRACE_MS = 14 * 86_400_000;');
    expect(sub).toContain('export const SUBDOMAIN_MIN_REMAINING_MS = 7 * 86_400_000;');
    // SRV so Minecraft Java joins by name, waking via the proxy.
    expect(sub).toContain('_minecraft._tcp.');
    const world = read('server/world-import.ts');
    // Safety backup before replacing, server left stopped.
    expect(world).toContain('safetyBackup');
    expect(world).toContain('server đang dừng');
  });

  test('VI copy: game page, snap block and terms state both paths', () => {
    const surfaces = read('src/lib/locales/surfaces-vi.ts');
    expect(surfaces).toContain('nhập được world .zip từ host cũ');
    expect(surfaces).toContain('địa chỉ subdomain miễn phí dễ nhớ');
    expect(surfaces).toContain('panel hiện rõ nếu chưa bật');
    expect(surfaces).toContain('nhập world .zip từ Aternos hoặc host khác');
    const legal = read('src/lib/locales/legal-vi.ts');
    expect(legal).toContain('chỉ dữ liệu world được nhập');
    expect(legal).toContain('còn hạn trên 7 ngày nhận một địa chỉ dễ nhớ');
    expect(legal).toContain('đổi tên chờ 24 giờ');
    expect(legal).toContain('giữ chỗ 14 ngày');
    expect(legal).toContain('chưa bật thì chưa hứa địa chỉ');
  });

  test('EN copy mirrors VI', () => {
    const surfaces = read('src/lib/locales/surfaces-en.ts');
    expect(surfaces).toContain('import a world .zip from a previous host');
    expect(surfaces).toContain('one free memorable subdomain address');
    expect(surfaces).toContain('the panel says so if it is not enabled yet');
    expect(surfaces).toContain('imports a world .zip from Aternos or another host');
    const legal = read('src/lib/locales/legal-en.ts');
    expect(legal).toContain('only world data is imported');
    expect(legal).toContain('over 7 days of term left claims one memorable address');
    expect(legal).toContain('renames wait 24 hours');
    expect(legal).toContain('held for 14 days');
    expect(legal).toContain('no address is promised before then');
  });
});
