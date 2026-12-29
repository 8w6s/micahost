import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultSlotInfo, gameCatalog } from './games-catalog';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const gamesIndex = read('src/pages/games/index.astro');
const gamesSlug = read('src/pages/games/[slug].astro');
const planCard = read('src/components/PlanCard.astro');
const matrix = read('src/components/CatalogCompareMatrix.astro');
const sessionUi = read('src/components/SessionRental.astro');
const sessionServer = read('server/session-rental.ts');
const guestPage = read('src/pages/sessions/guest/[token]/index.astro');
const panel = read('src/components/GameServerPanel.astro');
const customer = read('src/components/CustomerWorkspace.astro');
const recipesUi = read('src/components/EggRecipes.astro');
const installer = read('server/modpack-installer.ts');

// Ux17 (2026-12-27): slot/vCPU/RAM buying + panel.
// Comp18/bughunt50 published the truth (no per-plan slot cap, vCPU is a
// quota ceiling, RAM is the container total, shipped slot default named
// on the game page) — but choice points still contradicted or hid it:
// games cards/hero print a player range (Minecraft 2-50, Rust 2-100)
// far above the shipped default (20/50) with no qualifier; home/service
// plan cards and the compare matrix show raw CPU/RAM with no semantics;
// session join/guest friends pay without seeing CPU/RAM at all and the
// detail header omits the resource note; panel settings never restate
// the bought CPU/RAM/slot and the CPU chart reads "25% / 4 vCPU" with a
// 100% tick; upgrade/custom-slider never say slot does not move; a
// single-product recipe use debits the wallet showing name+version only.
describe('ux audit 17: slot/vCPU/RAM at the choice point', () => {
  test('shipped slot defaults are below the printed player ranges', () => {
    const bySlug = new Map(gameCatalog().map((g) => [g.slug, g]));
    expect(bySlug.get('minecraft-paper')!.playersLabel).toContain('50');
    expect(defaultSlotInfo(bySlug.get('minecraft-paper')!.egg)).toEqual({ defaultMax: 20, mode: 'config' });
    expect(bySlug.get('rust')!.playersLabel).toContain('100');
    expect(defaultSlotInfo(bySlug.get('rust')!.egg)).toEqual({ defaultMax: 50, mode: 'startup' });
  });

  test('M1 games card and slug hero name the shipped slot default next to the range', () => {
    expect(gamesIndex).toContain('data-game-slot-default');
    expect(gamesIndex).toContain('defaultSlotInfo(game.egg)');
    expect(gamesSlug).toContain('data-game-hero-slot');
    // Filter must not promise a startup-capped game above its shipped max.
    expect(gamesIndex).toContain('data-effective-players');
  });

  test('M2 plan cards and compare matrix carry resource semantics', () => {
    expect(planCard).toContain('data-plan-resource-tag');
    expect(planCard).toContain('resourceStickyTag');
    expect(matrix).toContain('data-matrix-resource-note');
    expect(matrix).toContain('resourceShort');
  });

  test('M3 session join/detail/guest show CPU/RAM and resource note before paying', () => {
    expect(sessionUi).toContain('data-sr-join-specs');
    expect(sessionUi).toContain('data-sr-detail-resource-note');
    expect(sessionServer).toContain('cpu: session.cpu');
    expect(guestPage).toContain('data-guest-specs');
    expect(guestPage).toContain('data-guest-resource-note');
  });

  test('M4 panel settings restate bought CPU/RAM/slot; CPU chart scale is honest', () => {
    expect(installer).toContain('slotInfo');
    expect(panel).toContain('data-panel-resource-card');
    expect(panel).toContain('data-chart-resource-note');
    expect(panel).not.toContain("preview ? '100%'");
  });

  test('M5 upgrade and custom slider say slot does not move with resources', () => {
    expect(customer).toContain('data-upgrade-resource-note');
    expect(customer).toContain('data-custom-resource-note');
  });

  test('M6 recipe use always shows plan CPU/RAM/disk/price, synced on switch', () => {
    expect(recipesUi).toContain('data-er-use-specs');
    expect(recipesUi).toContain('data-plan-specs');
  });
});
