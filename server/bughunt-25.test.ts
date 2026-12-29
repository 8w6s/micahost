import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { liveLineupEntry, sellableLineupEntry } from './games-catalog';
import { validateMicaEgg, type MicaEgg } from './mica-egg';
import { DEFAULT_PRICING_CONFIG } from './pricing';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const cfg = DEFAULT_PRICING_CONFIG;

type P = Parameters<typeof liveLineupEntry>[0][number];
const product = (over: Partial<P> = {}): P => ({
  id: 'game-factorio-small',
  panel_type: 'game',
  enabled: 1,
  is_template: 0,
  monthly_price: 55_000,
  ram: '2 GB',
  locations: ['Singapore, SG'],
  provision_config: { eggId: 'factorio', dockerImage: 'example/factorio:1.0' },
  ...over,
});

// Bughunt25 (2026-12-27): adversarial pass over the comp6/ux5 derived
// pricing on home / games catalog. The hero anchored on the sellable
// lineup's draft preset prices and dropped the "draft" label as soon as
// ANY plan was published, so a shop selling only Rust 8GB (680/h, 14k
// session) advertised live "from 200/h, sessions from 8,000" (Factorio
// draft), and per-product price overrides never reached the hero.
describe('bughunt25 live lineup entry derivation', () => {
  test('no published game product -> no live entry (hero stays draft)', () => {
    const live = liveLineupEntry([], cfg);
    expect(live.minHourlyVnd).toBeNull();
    expect(live.minSession3hVnd).toBeNull();
    // Hosting-only publication must not make game prices "live".
    const hostingOnly = liveLineupEntry(
      [product({ id: 'host-1', panel_type: 'web', provision_config: null })], cfg);
    expect(hostingOnly.minHourlyVnd).toBeNull();
    expect(hostingOnly.minSession3hVnd).toBeNull();
  });

  test('live entry comes from published products incl. overrides, not draft presets', () => {
    const live = liveLineupEntry([
      product({
        id: 'game-rust-small', ram: '8 GB', monthly_price: 169_000,
        provision_config: { eggId: 'rust', dockerImage: 'example/rust:1.0', billingType: 'pay_by_play' },
      }),
    ], cfg);
    expect(live.minHourlyVnd).toBe(680);
    expect(live.minSession3hVnd).toBe(14_000);
    expect(live.entryTitles).toEqual(['Rust']);

    const overridden = liveLineupEntry([
      product({
        provision_config: {
          eggId: 'factorio', dockerImage: 'example/factorio:1.0', billingType: 'pay_by_play',
          session3hPriceVnd: 12_000, hourlyPriceVnd: 300,
        },
      }),
    ], cfg);
    expect(overridden.minSession3hVnd).toBe(12_000);
    expect(overridden.minHourlyVnd).toBe(300);
  });

  test('template/custom/disabled/license-held/invalid-RAM rows never set live prices', () => {
    const live = liveLineupEntry([
      product({ id: 'tpl', is_template: 1 }),
      product({ id: 'custom-abc' }),
      product({ id: 'off', enabled: 0 }),
      product({ id: 'free', monthly_price: 0 }),
      product({
        id: 'held', ram: '2 GB',
        provision_config: { eggId: 'terraria', dockerImage: 'example/t:1.0' },
      }),
      product({ id: 'bad-ram', ram: '—' }),
    ], cfg);
    expect(live.minHourlyVnd).toBeNull();
    expect(live.minSession3hVnd).toBeNull();
  });

  test('session-live without docker image is not live at all (bughunt27)', () => {
    // listSessionProducts excludes imageless rows, so an imageless
    // plan must not set a live session price either.
    const live = liveLineupEntry([
      product({ provision_config: { eggId: 'factorio' } }),
    ], cfg);
    expect(live.minSession3hVnd).toBeNull();
    expect(live.minHourlyVnd).toBeNull();
  });

  test('draft entry uses smallest preset RAM, not preset order', () => {
    const entry = sellableLineupEntry(cfg);
    for (const e of entry.entries) expect(e.ramGb).toBeGreaterThan(0);
    expect(entry.minHourlyVnd).toBe(200);
    const src = read('server/games-catalog.ts');
    expect(src).toContain('Math.min(...g.egg.mica.resourcePresets.map');
    expect(src).not.toContain('resourcePresets[0].ramMb / 1024;\n    return {\n      slug: g.slug');
  });

  test('egg with no resource presets fails validation instead of crashing catalog', () => {
    const egg = JSON.parse(read('eggs/factorio.mica.json')) as MicaEgg;
    egg.mica.resourcePresets = [];
    expect(validateMicaEgg(egg).length).toBeGreaterThan(0);
  });
});

describe('bughunt25 catalog state derivation', () => {
  test('games index/slug exclude template+custom from open/session state', () => {
    for (const rel of ['src/pages/games/index.astro', 'src/pages/games/[slug].astro']) {
      const src = read(rel);
      expect(src).toContain("is_template !== 1");
      expect(src).toContain("startsWith('custom-')");
    }
  });

  test('slug cap quotes the metering cap ladder, not monthly_price', () => {
    const src = read('src/pages/games/[slug].astro');
    expect(src).not.toContain('p.monthly_price! : monthlyCapVnd');
    expect(src).toContain('const capOf = (ramGb: number) => monthlyCapVnd(ramGb, pricingCfg)');
  });

  test('slug session fact honours override and promo eligibility', () => {
    const src = read('src/pages/games/[slug].astro');
    expect(src).toContain('sessionFactNoPromo');
    expect(src).toContain('pricingCfg.promo.firstSessionEnabled');
    for (const rel of ['src/lib/locales/surfaces-vi.ts', 'src/lib/locales/surfaces-en.ts']) {
      expect(read(rel)).toContain('sessionFactNoPromo');
      expect(read(rel)).toContain('sessionSubNoPromo');
    }
  });

  test('home hero live/draft comes from live lineup, per-person floors like splitShares', () => {
    const home = read('src/pages/index.astro');
    expect(home).toContain('liveLineupEntry(publishedPlans');
    expect(home).toContain('heroLive ? liveEntry.minSession3hVnd! : lineupEntry.minSession3hVnd');
    // Pay-by-play plans have no monthly fee: they must not set the
    // "from X/month" group summary.
    expect(home).toContain("billingType !== 'pay_by_play'");
  });

  test('games hero draft prefix is per price component, from live entry', () => {
    const games = read('src/pages/games/index.astro');
    expect(games).toContain('liveLineupEntry(products, pricingCfg)');
    expect(games).not.toContain("openCount > 0 ? '' : t.draftPricePrefix}{fmt(t.statSession");
    expect(games).not.toContain("openCount > 0 ? '' : t.draftPricePrefix}{fmt(t.statPayByPlay");
  });

  test('services/service from-price excludes pay-by-play cap anchors', () => {
    for (const rel of ['src/pages/services/index.astro', 'src/pages/[service].astro']) {
      expect(read(rel)).toContain("billingType !== 'pay_by_play'");
    }
  });

  test('pricing compare hides first-session promo when disabled in config', () => {
    const pc = read('src/components/PricingCompare.astro');
    expect(pc).toContain('cfg.promo.firstSessionEnabled');
    expect(pc).toContain('sessionSubNoPromo');
    expect(pc).toContain('exampleSessionNoPromo');
  });
});
