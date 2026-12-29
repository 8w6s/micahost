import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gameBySlug, sellableLineupEntry } from './games-catalog';
import {
  DEFAULT_PRICING_CONFIG,
  diskFeeMonthlyForRamVnd,
  monthlyCapVnd,
} from './pricing';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp7 (2026-12-27): verified publicly — LumineCloud pricing page
// (crawl 2026-12-07) still shows every plan out of stock; VinaHost
// Rust/Zomboid pages (crawl <1 day) list price + slots but no RAM/vCPU/
// disk per tier; Craftopia Cloud's own site (crawl 2026-12-24) sells
// Minecraft PAYG by formula (RAM 35 + vCPU 40 + NVMe 5 VND/h) with
// 0 VND smart sleep. Micahost's remaining plain differentiators are
// session split-bill, the 30-day cap and the non-Minecraft lineup —
// but the game-detail pay facts quoted the MIDDLE preset, so Rust/
// Zomboid visitors comparing against monthly-VPS entry prices saw
// 12GB figures (1.000/h, cap 249k, session 20k) instead of the real
// 8GB entry (680/h, cap 169k, session 14k), under a contradictory
// "Auto-sleep: does not auto-sleep" heading for Rust.
describe('competitor-refresh7 detail pay facts quote the entry preset', () => {
  test('Rust/Zomboid entry figures the detail page must show', () => {
    const entry = sellableLineupEntry(DEFAULT_PRICING_CONFIG);
    for (const slug of ['rust', 'project-zomboid']) {
      const e = entry.entries.find((x) => x.slug === slug)!;
      expect(e.ramGb).toBe(8);
      expect(e.hourlyVnd).toBe(680);
      expect(e.session3hVnd).toBe(14_000);
      expect(monthlyCapVnd(e.ramGb, DEFAULT_PRICING_CONFIG)).toBe(169_000);
      expect(diskFeeMonthlyForRamVnd(e.ramGb, DEFAULT_PRICING_CONFIG)).toBe(9_000);
    }
    expect(gameBySlug('rust')!.sleep).toBe('none');
    expect(gameBySlug('project-zomboid')!.sleep).toBe('query-caution');
  });

  test('detail page facts use the smallest preset, no-sleep branch for Rust', () => {
    const page = read('src/pages/games/[slug].astro');
    expect(page).not.toContain('byRam[1]');
    expect(page).toContain("game.sleep === 'none' ? t.noSleepFact : t.sleepFact");
  });

  test('copy is plain entry pricing, no monthly commitment, VI+EN', () => {
    const vi = read('src/lib/locales/surfaces-vi.ts');
    expect(vi).toContain('gói vào {ram}GB');
    expect(vi).toContain('không cần cam kết tháng');
    expect(vi).toContain('Tắt máy trong panel khi không chơi để ngừng tính giờ');
    expect(vi).not.toContain('Gói gợi ý {hourly}');
    expect(vi).not.toContain('Buổi 3h gói gợi ý');
    const en = read('src/lib/locales/surfaces-en.ts');
    expect(en).toContain('entry {ram}GB plan');
    expect(en).toContain('no monthly commitment');
    expect(en).toContain('Stop the server in the panel');
    expect(en).not.toContain('Recommended plan {hourly}');
    expect(en).not.toContain('session on the recommended plan');
  });
});
