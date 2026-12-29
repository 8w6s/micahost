import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { provisionedVersionLabel, recipeVersionLabel } from './version-profile';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const planCard = read('src/components/PlanCard.astro');
const publicOrder = read('src/pages/order/index.astro');
const customer = read('src/components/CustomerWorkspace.astro');
const sessionUi = read('src/components/SessionRental.astro');
const guestPage = read('src/pages/sessions/guest/[token]/index.astro');
const recipesUi = read('src/components/EggRecipes.astro');
const gamesIndex = read('src/pages/games/index.astro');
const gamesSlug = read('src/pages/games/[slug].astro');
const panel = read('src/components/GameServerPanel.astro');
const addonUx = read('src/lib/addon-ux.ts');
const sessionServer = read('server/session-rental.ts');
const recipeServer = read('server/egg-recipes.ts');
const installer = read('server/modpack-installer.ts');

// Ux16 (2026-12-27): version / server-type buying path + panel.
// Comp17 + bughunt48 published the limit ("set at provisioning, panel
// cannot switch it, check the plan/recipe before paying") — but the
// plan/recipe itself never stated its version/type at the choice
// point. Two same-name plans (Paper 26.3 vs Folia 1.21.4) were
// indistinguishable on home/services cards, both order forms, session
// create/bundle and recipe use; recipe cards hid runtime/type; session
// join/guest friends paid a share seeing only the plan name; the panel
// demo sampled Paper 1.21.4 while the egg default provisions 26.3.
describe('ux audit 16: version/type at the choice point', () => {
  test('label helpers resolve plan and recipe identity', () => {
    expect(provisionedVersionLabel({ eggId: 'minecraft-paper' })).toBe('Minecraft Paper 26.3');
    expect(provisionedVersionLabel({
      eggId: 'minecraft-paper', env: 'SERVER_SOFTWARE=folia\nMINECRAFT_VERSION=1.21.4',
    })).toBe('Minecraft Folia 1.21.4');
    expect(recipeVersionLabel({
      baseEggId: 'minecraft-paper', runtimeVersion: '1.21.4',
      variables: { SERVER_SOFTWARE: 'folia' },
    })).toBe('Minecraft Folia 1.21.4');
    expect(recipeVersionLabel({
      baseEggId: 'minecraft-modded', runtimeVersion: '',
      variables: { LOADER: 'forge', MINECRAFT_VERSION: '1.20.1' },
    })).toBe('Minecraft Forge 1.20.1');
  });

  test('M1 plan cards and both order forms name the provisioned version/type', () => {
    expect(planCard).toContain('data-plan-version-label');
    expect(planCard).toContain('provisionedVersionLabel(plan.provision_config)');
    expect(publicOrder).toContain('data-pub-plan-version');
    expect(publicOrder).toContain('data-pub-summary-version');
    expect(publicOrder).toContain('dataset.version');
    expect(customer).toContain('data-plan-version-label');
  });

  test('M2 session create/bundle options and recipe use carry version_label', () => {
    expect(sessionServer).toContain('version_label');
    expect(sessionUi).toContain('product.version_label');
    expect(recipeServer).toContain('version_label');
    expect(recipesUi).toContain('product.version_label');
    expect(recipesUi).toContain('data-er-use-version');
  });

  test('M3 recipe cards and detail state the recipe version/type', () => {
    expect(recipesUi).toContain('data-er-card-version');
    expect(recipesUi).toContain('data-er-recipe-version');
    expect(recipesUi).toContain('recipeVersionLabel');
  });

  test('M4 session join/guest/detail show version/type before paying a share', () => {
    expect(sessionServer).toContain('version_label: string | null');
    expect(sessionUi).toContain('preview.version_label');
    expect(sessionUi).toContain('view.version_label');
    expect(guestPage).toContain('view.version_label');
    expect(guestPage).toContain('data-guest-version-note');
  });

  test('M5 panel demo samples the egg default version, not 1.21.4', () => {
    expect(panel).not.toContain('Paper 1.21.4');
    expect(panel).not.toContain('version 1.21.4 (Paper');
    expect(panel).toContain('Paper 26.3');
    expect(addonUx).not.toContain("mcVersion: '1.21.4'");
  });

  test('M6 games entry, panel card and upgrade state the actual identity', () => {
    expect(gamesIndex).toContain('data-game-version-label');
    expect(gamesSlug).toContain('data-game-default-version');
    expect(installer).toContain('versionLabel');
    expect(panel).toContain('installerVersionLabel');
    expect(customer).toContain('data-upgrade-version-note');
  });
});
