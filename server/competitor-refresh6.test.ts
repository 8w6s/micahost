import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sellableLineupEntry } from './games-catalog';
import { DEFAULT_PRICING_CONFIG } from './pricing';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp6 (2026-12-27): after the GSP licensing rounds the sellable lineup
// is Minecraft x3, Rust, Project Zomboid, Garry's Mod, Factorio. VN
// rivals anchor Minecraft hourly at 290-600 VND/h and sell Rust/Zomboid
// only as monthly VPS, so the launch copy must anchor on the sellable
// lineup's real entry price and name the lineup — not a generic 4GB
// figure that hides the 2GB entry and overstates auto-sleep (Rust does
// not auto-sleep, Zomboid is caution).
describe('competitor-refresh6 sellable lineup entry pricing', () => {
  test('entry pricing derives from sellable smallest presets only', () => {
    const entry = sellableLineupEntry(DEFAULT_PRICING_CONFIG);
    expect(entry.entries.map((e) => e.slug)).toEqual([
      'minecraft-paper', 'minecraft-modded', 'minecraft-bedrock',
      'rust', 'project-zomboid', 'garrys-mod', 'factorio',
    ]);
    // License-held games (Terraria 2GB etc.) never set the entry price.
    expect(entry.minHourlyVnd).toBe(200);
    expect(entry.entryTitles).toEqual(["Garry's Mod", 'Factorio']);
    expect(entry.minSession3hVnd).toBe(8_000);
    // Rust/Zomboid entry is 8GB: session/hourly copy must not imply the
    // <=4GB session price applies to them.
    const rust = entry.entries.find((e) => e.slug === 'rust')!;
    expect(rust.hourlyVnd).toBe(680);
    expect(rust.session3hVnd).toBe(14_000);
  });

  test('home and games hero derive prices instead of hardcoding 4GB/360', () => {
    const home = read('src/pages/index.astro');
    expect(home).toContain('sellableLineupEntry(pricingCfg)');
    expect(home).toContain('heroSessionVnd');
    expect(home).toContain('fmtVnd(heroSessionVnd)');
    const games = read('src/pages/games/index.astro');
    expect(games).toContain('sellableLineupEntry(pricingCfg)');
    expect(games).toContain('t.leadSellable');
    expect(games).not.toContain('payByPlayHourlyVnd(4, pricingCfg)');
    for (const rel of ['src/lib/locales/vi.ts', 'src/lib/locales/en.ts']) {
      const src = read(rel);
      expect(src).not.toContain('360');
      // Split preview: 8,000 session / 4 people = 2,000, derived in page.
      expect(src).not.toContain('5.000');
      expect(src).not.toContain('5,000');
    }
  });

  test('auto-sleep claim is qualified for games that do not support it', () => {
    expect(read('src/lib/locales/surfaces-vi.ts'))
      .toContain('tự ngủ khi trống ở game hỗ trợ');
    expect(read('src/lib/locales/surfaces-en.ts'))
      .toContain('auto-sleeps when empty on supported games');
  });
});
