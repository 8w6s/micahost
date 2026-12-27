import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultSlotInfo, effectiveMaxPlayers, gameEggById, slotDefaultText } from './games-catalog';
import { parseRecipe } from './egg-recipe';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

/**
 * Bughunt51 (2026-12-27): adversarial ux17 slot/resource surfaces +
 * CI flake root. Ux17 printed the shipped slot default everywhere,
 * but defaultSlotInfo called every MAX_PLAYERS variable "config"
 * even when nothing consumes it (7DTD/Core Keeper/Zomboid/V-Rising:
 * no startup arg, no template), called Valheim's hard 10-player cap
 * "editable in the config file", and the panel trusted a plan/recipe
 * MAX_PLAYERS env value even for eggs where that env never reaches
 * the game (Paper/Valheim/unwired). Recipe authors could set
 * MAX_PLAYERS on unwired eggs and buyers paid for a number that
 * never applied. Factorio/Satisfactory pages named no slot truth
 * while resourceShort claimed every game page names its default.
 * Session friends still paid a share without the session game's
 * shipped slot maximum. Code-plan sticky bars carried the game
 * slot tag; web plans carried no resource semantics at all; the
 * compare matrix labelled code plans "Hosting" and linked them
 * into the hosting order tab.
 *
 * CI run 52107489231: buffered-email locked-DB test failed with
 * "no such table: accounts" at the locker UPDATE — not SQLITE_BUSY.
 * The accounts singleton stayed open on a previous test file's DB
 * path (stray timer reopen / no close), so this file seeded that
 * DB while its own dbPath file was never created and the locker
 * opened a fresh empty file. Drain + busy_timeout could not fix a
 * wrong-file lock.
 */
describe('bughunt51: slot truth modes', () => {
  test('unwired MAX_PLAYERS eggs are not claimed as config-editable defaults', () => {
    for (const id of ['7-days-to-die', 'core-keeper', 'project-zomboid', 'v-rising']) {
      const info = defaultSlotInfo(gameEggById(id)!);
      expect(info?.mode).toBe('unwired');
      const text = slotDefaultText(info, 'vi') ?? '';
      // No shipped number is preset by Micahost for these games.
      expect(text).not.toContain(String(info!.defaultMax));
      expect(text).not.toContain('sửa trong tệp cấu hình');
    }
  });

  test('valheim cap is fixed, not editable; filter ceiling is the cap', () => {
    const egg = gameEggById('valheim')!;
    expect(defaultSlotInfo(egg)).toEqual({ defaultMax: 10, mode: 'fixed' });
    expect(slotDefaultText(defaultSlotInfo(egg), 'en')).toContain('10');
    expect(slotDefaultText(defaultSlotInfo(egg), 'en')).not.toContain('editable');
    expect(effectiveMaxPlayers(egg, 10)).toBe(10);
  });

  test('wired startup/config defaults keep their modes', () => {
    expect(defaultSlotInfo(gameEggById('rust')!)).toEqual({ defaultMax: 50, mode: 'startup' });
    expect(defaultSlotInfo(gameEggById('minecraft-bedrock')!)).toEqual({ defaultMax: 10, mode: 'config' });
    expect(defaultSlotInfo(gameEggById('minecraft-paper')!)).toEqual({ defaultMax: 20, mode: 'config' });
    expect(defaultSlotInfo(gameEggById('factorio')!)).toBeNull();
    expect(defaultSlotInfo(gameEggById('satisfactory')!)).toBeNull();
  });

  test('recipe MAX_PLAYERS is refused on unwired eggs, kept on wired ones', () => {
    const base = {
      schema: 'mica-recipe/1', name: 'H51', description: '', tags: [],
      artifacts: [], configOverrides: {},
    };
    for (const id of ['7-days-to-die', 'core-keeper', 'project-zomboid', 'v-rising']) {
      expect(() => parseRecipe({ ...base, baseEggId: id, variables: { MAX_PLAYERS: '16' } }))
        .toThrow('MAX_PLAYERS');
    }
    expect(parseRecipe({ ...base, baseEggId: 'rust', variables: { MAX_PLAYERS: '100' } })
      .variables.MAX_PLAYERS).toBe('100');
  });

  test('panel slot info only trusts env MAX_PLAYERS when the egg consumes it', async () => {
    const catalog = await import('./games-catalog') as unknown as {
      slotInfoForEgg?: (egg: unknown, env: Record<string, string>) => unknown;
    };
    expect(typeof catalog.slotInfoForEgg).toBe('function');
    const f = catalog.slotInfoForEgg!;
    expect(f(gameEggById('rust'), { MAX_PLAYERS: '100' }))
      .toEqual({ max: 100, mode: 'startup', fromPlan: true });
    expect(f(gameEggById('minecraft-paper'), { MAX_PLAYERS: '100' }))
      .toEqual({ max: 20, mode: 'config', fromPlan: false });
    expect(f(gameEggById('valheim'), { MAX_PLAYERS: '50' }))
      .toEqual({ max: 10, mode: 'fixed', fromPlan: false });
    expect(f(gameEggById('project-zomboid'), { MAX_PLAYERS: '32' })).toBeNull();
    expect(f(gameEggById('factorio'), { MAX_PLAYERS: '32' })).toBeNull();
    expect(f(gameEggById('minecraft-bedrock'), { MAX_PLAYERS: '30' }))
      .toEqual({ max: 30, mode: 'config', fromPlan: true });
  });
});

describe('bughunt51: surfaces', () => {
  test('null-default game pages still name slot truth; resourceShort does not overclaim', () => {
    const slug = read('src/pages/games/[slug].astro');
    expect(slug).toContain('data-game-slot-generic');
    for (const loc of ['src/lib/locales/surfaces-vi.ts', 'src/lib/locales/surfaces-en.ts']) {
      const text = read(loc);
      expect(text).not.toContain('mặc định của từng game ghi ở trang game');
      expect(text).not.toContain('each game page names its shipped default');
    }
  });

  test('session join/detail/guest carry the shipped slot maximum before paying', () => {
    const server = read('server/session-rental.ts');
    expect(server).toContain('slot_default');
    expect(read('src/components/SessionRental.astro')).toContain('data-sr-join-slot');
    expect(read('src/components/SessionRental.astro')).toContain('data-sr-detail-slot');
    expect(read('src/pages/sessions/guest/[token]/index.astro')).toContain('data-guest-slot');
  });

  test('code sticky tag has no slot claim; web plans carry resource semantics', () => {
    for (const loc of ['src/lib/locales/surfaces-vi.ts', 'src/lib/locales/surfaces-en.ts']) {
      expect(read(loc)).toContain('resourceStickyTagCode');
      expect(read(loc)).toContain('webResourceShort');
    }
    expect(read('src/pages/order/index.astro')).toContain('resourceStickyTagCode');
    expect(read('src/components/CustomerWorkspace.astro')).toContain('resourceStickyTagCode');
    expect(read('src/components/PlanCard.astro')).toContain('webResourceShort');
    expect(read('src/components/CatalogCompareMatrix.astro')).toContain('data-matrix-web-resource-note');
  });

  test('compare matrix labels and links code plans as code', () => {
    const matrix = read('src/components/CatalogCompareMatrix.astro');
    expect(matrix).toContain("plan.panel_type === 'code' ? 'Code / Bot'");
    expect(matrix).toContain("plan.panel_type === 'code' ? 'code'");
  });

  test('locked-DB lockers lock the live DB file, not an assumed path', () => {
    expect(read('server/bughunt-21.test.ts')).toContain('database_list');
    expect(read('server/bughunt-23.test.ts')).toContain('database_list');
  });
});

describe('bughunt51: CI flake root', () => {
  const pathA = join(tmpdir(), `micahost-hunt51-a-${crypto.randomUUID()}.sqlite`);
  const pathB = join(tmpdir(), `micahost-hunt51-b-${crypto.randomUUID()}.sqlite`);
  afterAll(async () => {
    const accounts = await import('./accounts');
    accounts.closeDatabase();
    for (const p of [pathA, pathB]) {
      for (const suffix of ['', '-shm', '-wal']) rmSync(`${p}${suffix}`, { force: true });
    }
  });

  test('database() follows MICAHOST_DB instead of sticking to a prior file', async () => {
    const accounts = await import('./accounts');
    accounts.closeDatabase();
    process.env.MICAHOST_DB = pathA;
    const dbA = accounts.database();
    dbA.query("INSERT INTO accounts (email, password_hash, role) VALUES ('h51-a@example.test', 'x', 'customer')").run();
    // A later test file (or a stray timer reopen) must not seed the
    // previous file's DB while believing it opened its own.
    process.env.MICAHOST_DB = pathB;
    const dbB = accounts.database();
    expect(dbB).not.toBe(dbA);
    expect(dbB.query<{ n: number }, []>(
      "SELECT COUNT(*) n FROM accounts WHERE email = 'h51-a@example.test'").get()?.n).toBe(0);
    process.env.MICAHOST_DB = pathA;
    expect(accounts.database().query<{ n: number }, []>(
      "SELECT COUNT(*) n FROM accounts WHERE email = 'h51-a@example.test'").get()?.n).toBe(1);
  });
});
