import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportPterodactylEgg, importPterodactylEgg, validateMicaEgg, type MicaEgg } from './mica-egg';
import { gameBySlug, gameCatalog, gameDraftProducts, isPinnedDockerImage, loadGameEggs, PROVISION_STARTUP_MAX_LENGTH } from './games-catalog';

const eggsDir = join(import.meta.dir, '..', 'eggs');
const allEggs: MicaEgg[] = readdirSync(eggsDir)
  .filter((file) => file.endsWith('.mica.json'))
  .sort()
  .map((file) => JSON.parse(readFileSync(join(eggsDir, file), 'utf8')) as MicaEgg);
const gameEggs = allEggs.filter((egg) => egg.mica.category === 'game' || egg.mica.category === 'minecraft');

test('mọi egg trong eggs/ đều hợp lệ theo schema mica-egg/1', () => {
  expect(allEggs.length).toBeGreaterThanOrEqual(20);
  const ids = new Set<string>();
  for (const egg of allEggs) {
    expect(validateMicaEgg(egg), egg.id).toEqual([]);
    expect(ids.has(egg.id), `trùng id ${egg.id}`).toBe(false);
    ids.add(egg.id);
  }
});

test('PTDL_v2 round-trip giữ nguyên mica.* cho mọi egg game', () => {
  for (const egg of gameEggs) {
    const exported = exportPterodactylEgg(egg);
    expect((exported.meta as { version: string }).version).toBe('PTDL_v2');
    const reimported = importPterodactylEgg(exported);
    expect(reimported.name, egg.id).toBe(egg.name);
    expect(reimported.startup, egg.id).toBe(egg.startup);
    expect(reimported.dockerImages, egg.id).toEqual(egg.dockerImages);
    expect(reimported.variables, egg.id).toEqual(egg.variables);
    expect(reimported.mica, egg.id).toEqual(egg.mica);
    expect(validateMicaEgg(reimported), egg.id).toEqual([]);
  }
});

test('preset/cổng/tag của egg game đủ và hợp lý', () => {
  const iconSource = readFileSync(join(import.meta.dir, '..', 'src', 'components', 'Icon.astro'), 'utf8');
  for (const egg of gameEggs) {
    const presets = egg.mica.resourcePresets;
    expect(presets.length, egg.id).toBe(3);
    for (let i = 1; i < presets.length; i++) {
      expect(presets[i].ramMb, `${egg.id} RAM tăng dần`).toBeGreaterThan(presets[i - 1].ramMb);
      expect(presets[i].diskMb, `${egg.id} disk tăng dần`).toBeGreaterThan(presets[i - 1].diskMb);
      expect(presets[i].cpu, `${egg.id} CPU không giảm`).toBeGreaterThanOrEqual(presets[i - 1].cpu);
    }
    const portNames = egg.mica.ports.map((port) => port.name);
    expect(new Set(portNames).size, `${egg.id} tên cổng duy nhất`).toBe(portNames.length);
    expect(egg.mica.ports.filter((port) => port.primary).length, `${egg.id} một cổng chính`).toBe(1);
    for (const port of egg.mica.ports) {
      expect(port.description ?? '', `${egg.id}/${port.name} ghi cổng mặc định`).toMatch(/\d{2,5}/);
    }
    for (const prefix of ['genre:', 'players:', 'sleep:', 'session:', 'license:', 'tier:']) {
      expect(egg.mica.tags.some((tag) => tag.startsWith(prefix)), `${egg.id} tag ${prefix}`).toBe(true);
    }
    expect(iconSource.includes(`'mica-${egg.mica.icon}'`), `${egg.id} icon mica-${egg.mica.icon} tồn tại`).toBe(true);
    expect(egg.mica.files.backupPaths.length, `${egg.id} backupPaths`).toBeGreaterThan(0);
    expect(egg.mica.health.donePatterns.length, `${egg.id} health`).toBeGreaterThan(0);
    expect(egg.mica.console.colorRules.length, `${egg.id} colorRules`).toBeGreaterThan(0);
    expect(egg.installScript.length, `${egg.id} installScript`).toBeGreaterThan(20);
  }
});

test('catalog đủ top tier + second tier, slug duy nhất', () => {
  const catalog = gameCatalog();
  const slugs = catalog.map((game) => game.slug);
  expect(new Set(slugs).size).toBe(slugs.length);
  for (const slug of ['minecraft-paper', 'minecraft-modded', 'minecraft-bedrock', 'terraria', 'rust',
    'palworld', 'ark-evolved', 'valheim', 'project-zomboid', 'cs2', 'fivem']) {
    expect(gameBySlug(slug)?.tier, slug).toBe('top');
  }
  for (const slug of ['garrys-mod', 'dayz', '7-days-to-die', 'satisfactory', 'factorio',
    'v-rising', 'sons-of-the-forest', 'core-keeper']) {
    expect(gameBySlug(slug)?.tier, slug).toBe('second');
  }
  expect(loadGameEggs().length).toBe(catalog.length);
  expect(gameBySlug('lien-quan')).toBeNull();
});

test('giá gợi ý draft: thang trần theo RAM, CS2 +50k disk, 32GB không bán tháng', () => {
  const drafts = gameDraftProducts();
  const byEggRam = (eggId: string, ram: string) =>
    drafts.find((d) => d.provisionConfig.eggId === eggId && d.ram === ram);
  expect(byEggRam('minecraft-paper', '3 GB')?.suggestedMonthlyPriceVnd).toBe(75_000);
  expect(byEggRam('minecraft-paper', '6 GB')?.suggestedMonthlyPriceVnd).toBe(135_000);
  expect(byEggRam('cs2', '4 GB')?.suggestedMonthlyPriceVnd).toBe(95_000 + 50_000);
  expect(byEggRam('cs2', '8 GB')?.suggestedMonthlyPriceVnd).toBe(169_000 + 50_000);
  const pal32 = byEggRam('palworld', '32 GB');
  expect(pal32?.suggestedMonthlyPriceVnd).toBeNull();
  expect(pal32?.publishWarning).toContain('không xuất bản');
  expect(drafts.every((d) => d.suggestedMonthlyPriceVnd === null || d.suggestedMonthlyPriceVnd > 0)).toBe(true);
});

test('sản phẩm nháp: một dòng mỗi preset, id duy nhất, gắn eggId', () => {
  const drafts = gameDraftProducts();
  expect(drafts.length).toBe(gameEggs.length * 3);
  expect(new Set(drafts.map((d) => d.id)).size).toBe(drafts.length);
  for (const draft of drafts) {
    expect(draft.id.length).toBeLessThanOrEqual(60);
    expect(draft.name.length).toBeLessThanOrEqual(80);
    expect(gameEggs.some((egg) => egg.id === draft.provisionConfig.eggId)).toBe(true);
    expect(draft.provisionConfig.dockerImage.length).toBeGreaterThan(0);
    // Bughunt46: legacy databases/extra-port quotas seed 0 (not sold).
    expect(draft.allocations).toBe(0);
    expect(draft.databases).toBe(0);
  }
});

// Seed vào DB tạm riêng để kiểm idempotent + không ghi đè chỉnh sửa của admin.
const dbPath = join(tmpdir(), `micahost-games-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let shop: typeof import('./shop');

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  shop = await import('./shop');
}, 60_000); // dynamic imports of accounts+shop; slow under CPU load

afterAll(() => {
  closeDatabase?.();
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
  rmSync(dbPath, { force: true });
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
});

test('seed draft game idempotent và không ghi đè giá admin đã đặt', () => {
  const count = () => database()
    .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM catalog_products WHERE id LIKE 'game-%'")
    .get()!.n;
  const expected = gameDraftProducts().length;
  shop.seedGameDraftProducts();
  expect(count()).toBe(expected);
  shop.seedGameDraftProducts();
  expect(count()).toBe(expected);

  const draft = database()
    .query<{ id: string; enabled: number; is_template: number; monthly_price: number | null; provision_config: string }, []>(
      "SELECT id, enabled, is_template, monthly_price, provision_config FROM catalog_products WHERE id LIKE 'game-%' AND monthly_price IS NOT NULL LIMIT 1")
    .get()!;
  expect(draft.enabled).toBe(0); // draft chưa mở bán dù đã có giá gợi ý
  expect(draft.is_template).toBe(1);
  expect(draft.monthly_price).toBeGreaterThan(0); // giá tháng premium gợi ý
  expect(JSON.parse(draft.provision_config).eggId).toBeTruthy();

  database().query('UPDATE catalog_products SET monthly_price = 99000 WHERE id = ?').run(draft.id);
  shop.seedGameDraftProducts();
  const after = database()
    .query<{ monthly_price: number }, [string]>('SELECT monthly_price FROM catalog_products WHERE id = ?')
    .get(draft.id)!;
  expect(after.monthly_price).toBe(99000);
});


test('L3: image pin classifier rejects floating tags', () => {
  for (const floating of [
    'jammsen/sons-of-the-forest-dedicated-server:latest',
    'ghcr.io/pterodactyl/yolks:java_25',
    'ghcr.io/parkervcp/yolks:debian',
    'oven/bun:1',
    'node:22-slim',
    'debian:bookworm-slim',
    'itzg/minecraft-server',
    '',
  ]) expect(isPinnedDockerImage(floating), floating).toBe(false);
  for (const pinned of [
    'ubuntu:24.04',
    'python:3.12-slim',
    `example/app@sha256:${'b'.repeat(64)}`,
    'example/app:v1.2.3-alpine',
  ]) expect(isPinnedDockerImage(pinned), pinned).toBe(true);
});

test('L3: drafts carry full startup and unpinned-image warning', () => {
  const drafts = gameDraftProducts();
  for (const draft of drafts) {
    const egg = gameEggs.find((item) => item.id === draft.provisionConfig.eggId)!;
    expect(draft.provisionConfig.startup).toBe(egg.startup.slice(0, PROVISION_STARTUP_MAX_LENGTH));
    if (!isPinnedDockerImage(draft.provisionConfig.dockerImage)) {
      expect(draft.publishWarning).toContain('chưa pin');
    }
  }
  expect(PROVISION_STARTUP_MAX_LENGTH).toBeGreaterThan(500);
});

test('L3: publishing game product with floating image is refused, draft allowed', () => {
  const location = shop.listLocations()[0];
  const base = {
    id: 'l3-pin-test', kind: 'hosting', panelType: 'game', name: 'L3 Pin Test',
    cpu: '1 vCPU', ram: '2 GB', disk: '10 GB', useCase: 'Pin test server',
    price: 49_000, selectedLocations: [location],
    provisionConfig: { dockerImage: 'example/game:latest', startup: 'run.sh', port: 25565 },
  };
  expect(() => shop.saveCatalogProduct({ ...base, enabled: false })).not.toThrow();
  expect(() => shop.saveCatalogProduct({ ...base, enabled: true })).toThrow('unpinned Docker image');
  expect(() => shop.saveCatalogProduct({
    ...base, enabled: true,
    provisionConfig: { ...base.provisionConfig, dockerImage: `example/game@sha256:${'c'.repeat(64)}` },
  })).not.toThrow();
});
