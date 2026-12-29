import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

describe('ux-audit5 regressions (catalog/home/order after GSP licensing)', () => {
  test('games hero counts sellable vs not-sellable instead of claiming all 19', () => {
    const src = read('src/pages/games/index.astro');
    expect(src).toContain('sellableCount');
    // Concise hero (user 2026-12-27): licensing counts sit in the legal
    // note below the catalog, not as a wall before it.
    expect(src).toContain('games-legal-note');
    expect(src).toContain('t.leadSellable');
    expect(src).toContain('t.statNotSellable');
    expect(src.indexOf('games-legal-note')).toBeGreaterThan(src.indexOf('games-grid'));
    expect(src).not.toContain('t.statGames');
    // Session/pay-by-play prices are qualified while nothing is open.
    expect(src).toContain('t.draftPricePrefix');
    // A licensing-held card must not advertise session suitability.
    expect(src).toContain("state !== 'license' && <span>{t.sessionLabels");
    const vi = read('src/lib/locales/surfaces-vi.ts');
    const en = read('src/lib/locales/surfaces-en.ts');
    expect(vi).toContain('game bán được theo điều khoản nhà phát hành');
    expect(en).toContain('games Micahost may sell under publisher terms');
  });

  test('license detail shows no buyable prices in the sidebar or unsure panel', () => {
    const src = read('src/pages/games/[slug].astro');
    expect(src).toContain("ctaState !== 'license' && payFactPreset && <li><Icon name=\"moon\"");
    expect(src).toContain("ctaState !== 'license' && sessionFactPreset && <li><Icon name=\"users\"");
    expect(src).toContain("ctaState !== 'license' && (");
    expect(src).toContain('t.demandOnlyFact');
    expect(src).toContain('t.notForSaleTitle');
    // The full licensing notice is stated once, not repeated per preset row.
    expect(src).not.toContain("note={!gspSellable ? (gspNotice ?? '') : ''}");
    // Registering returns to the preset interest forms, not the page top.
    expect(src).toContain('`/games/${game.slug}/#presets`');
  });

  test('mobile sticky CTA cannot be pushed off-screen by the long license label', () => {
    const src = read('src/pages/games/[slug].astro');
    expect(src).toContain("ctaState === 'license'\n      ? t.stateDraft");
    const css = read('src/styles/games.css');
    expect(css).toContain('.game-sticky-cta > span { display: grid; font-weight: 800; min-width: 0; }');
  });

  test('order empty state sends each category to its own next step', () => {
    const src = read('src/pages/order/index.astro');
    expect(src).toContain("href=\"/hosting/#cau-hinh\"");
    expect(src).toContain('Xem game để đăng ký quan tâm');
    expect(src).toContain('See games to register interest');
    // Hosting has no interest registration, so its empty copy must not promise one.
    expect(src).toContain("planType === 'hosting'");
  });

  test('home with no published plans does not lead with a dead plans CTA or draft-price framing', () => {
    const src = read('src/pages/index.astro');
    expect(src).toContain('heroGamesInterest');
    expect(src).not.toContain('heroFactDraft');
    const vi = read('src/lib/locales/vi.ts');
    expect(vi).not.toContain('Giá dự kiến khi mở bán');
  });
});
