import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-addons-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
const T0 = Date.UTC(2026, 11, 26, 3, 0, 0);

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let addons: typeof import('./modpack-installer');
let ownerId: number;
let nodeId: string;

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const sha512 = (text: string) => createHash('sha512').update(text).digest('hex');

/* ---------------- fake node filesystem ---------------- */
const fsFiles = new Map<string, Uint8Array>();
type FakeCtx = { serviceId: string };
const fsKey = (ctx: FakeCtx, relPath: string) => `${ctx.serviceId}:${relPath}`;
const fakeFs = {
  ensureDir: async () => {},
  listFiles: async (ctx: FakeCtx, dir: string) => [...fsFiles.keys()]
    .filter((path) => path.startsWith(`${ctx.serviceId}:${dir}/`)
      && !path.slice(ctx.serviceId.length + dir.length + 2).includes('/'))
    .map((path) => path.slice(ctx.serviceId.length + dir.length + 2)),
  writeFile: async (ctx: FakeCtx, relPath: string, bytes: Uint8Array) => {
    fsFiles.set(fsKey(ctx, relPath), bytes);
  },
  readFile: async (ctx: FakeCtx, relPath: string) => {
    const bytes = fsFiles.get(fsKey(ctx, relPath));
    if (!bytes) throw new Error('no such file');
    return new TextDecoder().decode(bytes);
  },
  /* H1: mirror real agent/Docker rename semantics — existing
     destination refused unless replace:true (the old mock happily
     clobbered, which hid the overwrite bug). */
  renameFile: async (
    ctx: FakeCtx, from: string, to: string, opts?: { replace?: boolean },
  ) => {
    const bytes = fsFiles.get(fsKey(ctx, from));
    if (!bytes) throw new Error('rename source missing');
    if (fsFiles.has(fsKey(ctx, to)) && !opts?.replace) {
      throw new Error('destination already exists');
    }
    fsFiles.delete(fsKey(ctx, from));
    fsFiles.set(fsKey(ctx, to), bytes);
  },
  deleteFile: async (ctx: FakeCtx, relPath: string) => {
    if (!fsFiles.delete(fsKey(ctx, relPath))) throw new Error('no such file');
  },
};
const hasFile = (serviceId: string, relPath: string) => fsFiles.has(`${serviceId}:${relPath}`);

/* ---------------- mock upstream HTTP ---------------- */
const httpCalls: Array<{ url: string; hosts: string[] }> = [];
type Route = (url: string) => Uint8Array | null;
let routes: Route[] = [];
const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const mockFetch = async (url: string, _cap: number, allowedHosts?: ReadonlySet<string>) => {
  httpCalls.push({ url, hosts: [...(allowedHosts ?? [])] });
  if (allowedHosts) {
    // Mirror the real fetcher: non-allowlisted hosts never get a request.
    const { assertAllowedArtifactHost } = await import('./egg-recipes');
    assertAllowedArtifactHost(url, allowedHosts);
  }
  for (const route of routes) {
    const hit = route(url);
    if (hit) return hit;
  }
  throw new Error(`HTTP 404 for ${url}`);
};

function modrinthVersion(overrides: Record<string, unknown> = {}) {
  const bytes = 'luckperms-jar-bytes';
  return {
    id: 'verLP1',
    project_id: 'projLP',
    name: 'LuckPerms 5.4',
    version_number: '5.4.141',
    version_type: 'release',
    date_published: '2026-12-01T00:00:00Z',
    downloads: 1234,
    game_versions: ['1.21.4'],
    loaders: ['paper'],
    dependencies: [
      { project_id: 'projVault', version_id: null, dependency_type: 'required' },
      { project_id: 'projOpt', version_id: null, dependency_type: 'optional' },
    ],
    files: [{
      url: 'https://cdn.modrinth.com/data/projLP/versions/verLP1/LuckPerms.jar',
      filename: 'LuckPerms.jar',
      primary: true,
      size: bytes.length,
      hashes: { sha1: 'x', sha512: sha512(bytes) },
    }],
    ...overrides,
  };
}

function hangarVersion(overrides: Record<string, unknown> = {}) {
  const bytes = 'viaversion-jar';
  return {
    id: 42,
    name: '5.9.0',
    visibility: 'public',
    createdAt: '2026-12-02T00:00:00Z',
    channel: { name: 'Release' },
    stats: { totalDownloads: 999 },
    platformDependencies: { PAPER: ['1.21.x'] },
    pluginDependencies: {
      PAPER: [{ name: 'ViaBackwards', required: false, externalUrl: null, projectId: 7 }],
    },
    downloads: {
      PAPER: {
        downloadUrl: 'https://hangarcdn.papermc.io/plugins/ViaVersion/ViaVersion/versions/5.9.0/PAPER/ViaVersion.jar',
        externalUrl: null,
        fileInfo: { name: 'ViaVersion.jar', sizeBytes: bytes.length, sha256Hash: sha256(bytes) },
      },
    },
    ...overrides,
  };
}

function insertProduct(id: string, provisionConfig: Record<string, unknown>) {
  database().query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', 'game', ?, '2 vCPU', '4 GB', '20 GB', 'game', 72000, '[]', 1, 0, ?, ?)`)
    .run(id, id, JSON.stringify(provisionConfig), T0);
}

function insertService(productId: string, opts: { status?: string; expiresAt?: number } = {}) {
  const db = database();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, 'Minecraft', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', 1, 72000, 72000, 'active', ?)`)
    .run(orderId, ownerId, productId, T0);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, docker_container_id, infra_node_id)
    VALUES (?, ?, ?, 'Minecraft', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', ?, ?, ?, ?, ?)`)
    .run(serviceId, orderId, ownerId, opts.status ?? 'active', T0,
      opts.expiresAt ?? T0 + 30 * 86_400_000, `ctr-${serviceId.slice(0, 8)}`, nodeId);
  return serviceId;
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  addons = await import('./modpack-installer');
  const db = database();
  ownerId = Number(db.query("INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', 'customer')")
    .run('addon-owner@example.test').lastInsertRowid);
  nodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, enabled, created_at, updated_at)
    VALUES (?, 'agent-1', 'mica-agent', 'http://127.0.0.1:9710', 'x', 1, ?, ?)`).run(nodeId, T0, T0);
  insertProduct('paper-1214', { eggId: 'minecraft-paper', env: 'MINECRAFT_VERSION=1.21.4' });
  insertProduct('paper-folia', { eggId: 'minecraft-paper', env: 'MINECRAFT_VERSION=1.21.4\nSERVER_SOFTWARE=folia' });
  insertProduct('modded-fabric', { eggId: 'minecraft-modded', env: 'MINECRAFT_VERSION=1.21.1\nLOADER=fabric' });
  insertProduct('bedrock', { eggId: 'minecraft-bedrock' });
  addons.setModpackDepsForTests({
    fetchHttp: mockFetch as never,
    throttleMs: 0,
    now: () => T0,
    ...fakeFs,
  } as never);
});

afterAll(() => {
  addons.setModpackDepsForTests(null);
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

/* ---------------- profile / filtering ---------------- */

test('profile: paper loaders, folia strict, modded loader, bedrock unsupported', () => {
  const paper = addons.resolveInstallerProfile('minecraft-paper', { MINECRAFT_VERSION: '1.21.4' });
  expect(paper.profile?.loaders.plugin).toEqual(['paper', 'spigot', 'bukkit']);
  expect(paper.profile?.kinds).toEqual(['plugin', 'datapack', 'resourcepack']);

  const folia = addons.resolveInstallerProfile('minecraft-paper',
    { MINECRAFT_VERSION: '1.21.4', SERVER_SOFTWARE: 'folia' });
  expect(folia.profile?.loaders.plugin).toEqual(['folia']);

  const purpur = addons.resolveInstallerProfile('minecraft-paper',
    { MINECRAFT_VERSION: '1.21.4', SERVER_SOFTWARE: 'purpur' });
  expect(purpur.profile?.loaders.plugin).toEqual(['purpur', 'paper', 'spigot', 'bukkit']);

  const modded = addons.resolveInstallerProfile('minecraft-modded',
    { MINECRAFT_VERSION: '1.21.1', LOADER: 'neoforge' });
  expect(modded.profile?.loaders.mod).toEqual(['neoforge']);
  expect(modded.profile?.kinds).toEqual(['mod', 'modpack', 'datapack', 'resourcepack']);

  expect(addons.resolveInstallerProfile('minecraft-bedrock', {}).reason).toBe('bedrock');
  expect(addons.resolveInstallerProfile('rust', {}).reason).toBe('not-minecraft');
  expect(addons.resolveInstallerProfile(null, {}).reason).toBe('no-egg');
  expect(addons.resolveInstallerProfile('minecraft-paper', { MINECRAFT_VERSION: '../etc' }).reason)
    .toBe('bad-version');
});

test('context resolves version from product env over egg default; overrides win', () => {
  const serviceId = insertService('paper-1214');
  let ctx = addons.getInstallerContext(serviceId, T0)!;
  expect(ctx.profile?.mcVersion).toBe('1.21.4');
  expect(ctx.operable).toBe(true);

  addons.ensureAddonTables();
  database().run(`CREATE TABLE IF NOT EXISTS service_env_overrides (
    service_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
    PRIMARY KEY (service_id, key))`);
  database().query('INSERT INTO service_env_overrides (service_id, key, value) VALUES (?, ?, ?)')
    .run(serviceId, 'MINECRAFT_VERSION', '1.21.3');
  ctx = addons.getInstallerContext(serviceId, T0)!;
  expect(ctx.profile?.mcVersion).toBe('1.21.3');
});

test('modrinth search URL carries project_type + version + loader facets', () => {
  const { profile } = addons.resolveInstallerProfile('minecraft-paper', { MINECRAFT_VERSION: '1.21.4' });
  const url = new URL(addons.buildModrinthSearchUrl(profile!, 'plugin', 'luck perms', 20));
  expect(url.hostname).toBe('api.modrinth.com');
  const facets = JSON.parse(url.searchParams.get('facets')!);
  expect(facets).toEqual([
    ['project_type:plugin'],
    ['versions:1.21.4'],
    ['categories:paper', 'categories:spigot', 'categories:bukkit'],
  ]);
  expect(url.searchParams.get('offset')).toBe('20');

});

test('hangar platform version matching: exact, wildcard, ranges', () => {
  expect(addons.hangarVersionMatches('1.21.4', '1.21.4')).toBe(true);
  expect(addons.hangarVersionMatches('1.21.x', '1.21.4')).toBe(true);
  expect(addons.hangarVersionMatches('1.21.x', '1.20.4')).toBe(false);
  expect(addons.hangarVersionMatches('1.21', '1.21.4')).toBe(true);
  expect(addons.hangarVersionMatches('1.16-1.18.2', '1.17.1')).toBe(true);
  expect(addons.hangarVersionMatches('1.16-1.18.2', '1.18.2')).toBe(true);
  expect(addons.hangarVersionMatches('1.16-1.18.2', '1.21.4')).toBe(false);
  expect(addons.hangarVersionMatches('1.20-1.21.x', '1.21.4')).toBe(true);
  expect(addons.hangarVersionMatches('1.20-1.21.x', '1.22.1')).toBe(false);
  expect(addons.hangarVersionMatches('garbage', '1.21.4')).toBe(false);
});

test('version parsing filters incompatible loaders/versions and external hangar files', () => {
  const { profile } = addons.resolveInstallerProfile('minecraft-paper', { MINECRAFT_VERSION: '1.21.4' });
  const versions = addons.parseModrinthVersions([
    modrinthVersion(),
    modrinthVersion({ id: 'verOld', game_versions: ['1.20.1'] }),
    modrinthVersion({ id: 'verFabric', loaders: ['fabric'] }),
    modrinthVersion({ id: 'verSpigot', loaders: ['spigot'] }),
  ], profile!, 'plugin', 'projLP');
  expect(versions.map((v) => v.versionId).sort()).toEqual(['verLP1', 'verSpigot']);
  expect(versions[0].dependencies[0].required).toBe(true);

  const hangar = addons.parseHangarVersions({ result: [
    hangarVersion(),
    hangarVersion({ name: '5.8.0', platformDependencies: { PAPER: ['1.20.x'] } }),
    hangarVersion({
      name: '5.9.1',
      downloads: { PAPER: { downloadUrl: null, externalUrl: 'https://example.com/x.jar', fileInfo: null } },
    }),
  ] }, profile!, 'ViaVersion');
  expect(hangar.map((v) => v.versionId)).toEqual(['5.9.0', '5.9.1']);
  expect(hangar[1].installable).toBe(false);
  expect(hangar[1].blockedReason).toBe('external-only');
});

/* ---------------- search / versions over mock HTTP ---------------- */

test('search hits are normalised, icon host allowlisted, installed flag merged', async () => {
  const serviceId = insertService('paper-1214');
  const ctx = addons.getInstallerContext(serviceId, T0)!;
  routes = [(url) => url.includes('/v2/search') ? jsonBytes({
    total_hits: 2,
    hits: [
      {
        project_id: 'projLP', slug: 'luckperms', title: 'LuckPerms',
        description: 'Permissions', author: 'Luck', downloads: 10, follows: 2,
        icon_url: 'https://cdn.modrinth.com/data/projLP/icon.png',
        featured_gallery: 'https://cdn.modrinth.com/data/projLP/images/shot_350.webp',
        color: 0x336699,
        project_type: 'mod', all_project_types: ['mod', 'plugin'],
        display_categories: ['paper'],
        date_modified: '2026-12-01T00:00:00Z',
      },
      {
        project_id: 'projEvil', slug: 'evil', title: 'Evil', description: '',
        author: 'x', downloads: 1, follows: 0,
        icon_url: 'https://hangarcdn.papermc.io/plugins/Evil/icon.png',
        featured_gallery: 'https://tracker.example/shot.png',
        color: 'red',
        project_type: 'plugin', display_categories: [],
      },
    ],
  }) : null];
  const result = await addons.searchAddons(ctx, { source: 'modrinth', kind: 'plugin', query: 'luck' });
  expect(result.total).toBe(2);
  /* Browser only ever sees the same-origin proxy URL, never the CDN. */
  expect(result.hits[0].iconUrl).toStartWith('/api/addon-image?u=');
  expect(decodeURIComponent(result.hits[0].iconUrl!))
    .toContain('https://cdn.modrinth.com/data/projLP/icon.png');
  expect(result.hits[0].featuredGalleryUrl).toStartWith('/api/addon-image?u=');
  expect(result.hits[0].color).toBe(0x336699);
  expect(result.hits[1].iconUrl).toBeNull();
  expect(result.hits[1].featuredGalleryUrl).toBeNull();
  expect(result.hits[1].color).toBeNull();
  expect(result.hits[0].installedVersion).toBeNull();
  const searchCall = httpCalls.find((c) => c.url.includes('/v2/search'))!;
  expect(searchCall.hosts).toEqual(['api.modrinth.com']);
});

test('kind/source gating: mod on paper rejected; hangar retired everywhere', async () => {
  const paperCtx = addons.getInstallerContext(insertService('paper-1214'), T0)!;
  await expect(addons.searchAddons(paperCtx, { source: 'modrinth', kind: 'mod' }))
    .rejects.toMatchObject({ code: 'incompatible' });
  /* Hangar search/versions/install are gone (Modrinth canonical):
     clear stable refusal naming the manual-upload path, no fetch. */
  const before = httpCalls.length;
  for (const attempt of [
    () => addons.searchAddons(paperCtx, { source: 'hangar', kind: 'plugin' }),
    () => addons.listAddonVersions(paperCtx,
      { source: 'hangar', kind: 'plugin', projectId: 'ViaVersion' }),
    () => addons.installAddon(paperCtx, {
      source: 'hangar', kind: 'plugin', projectId: 'ViaVersion',
      versionId: '5.9.0', actorId: ownerId,
    }),
  ]) {
    const error = await attempt().then(() => null, (e: unknown) => e);
    expect((error as { code?: string }).code).toBe('incompatible');
    expect((error as Error).message).toContain('Hangar đã ngừng');
    expect((error as Error).message).toContain('ProtocolLib');
  }
  expect(httpCalls.length).toBe(before);
  const foliaCtx = addons.getInstallerContext(insertService('paper-folia'), T0)!;
  await expect(addons.searchAddons(foliaCtx, { source: 'hangar', kind: 'plugin' }))
    .rejects.toMatchObject({ code: 'incompatible' });
  const bedrockCtx = addons.getInstallerContext(insertService('bedrock'), T0)!;
  expect(bedrockCtx.profile).toBeNull();
  await expect(addons.searchAddons(bedrockCtx, { source: 'modrinth', kind: 'plugin' }))
    .rejects.toMatchObject({ code: 'unsupported' });
});

/* ---------------- install safety ---------------- */

function modrinthRoutes(version: Record<string, unknown>, bytes = 'luckperms-jar-bytes') {
  routes = [
    (url) => url.includes('/v2/version/') ? jsonBytes(version) : null,
    (url) => url.startsWith('https://cdn.modrinth.com/')
      ? new TextEncoder().encode(bytes) : null,
  ];
}

test('install modrinth plugin: sha512 verified, sha256 pinned, plugins/ folder, dep hint', async () => {
  const serviceId = insertService('paper-1214');
  const ctx = addons.getInstallerContext(serviceId, T0)!;
  modrinthRoutes(modrinthVersion());
  const result = await addons.installAddon(ctx, {
    source: 'modrinth', kind: 'plugin', projectId: 'projLP', versionId: 'verLP1',
    projectName: 'LuckPerms', projectSlug: 'luckperms', actorId: ownerId,
  });
  expect(result.updated).toBe(false);
  expect(result.addon.file_name).toBe('LuckPerms.jar');
  expect(result.addon.target_dir).toBe('plugins');
  expect(result.addon.sha256).toBe(sha256('luckperms-jar-bytes'));
  expect(result.addon.version_name).toBe('5.4.141');
  expect(new TextDecoder().decode(fsFiles.get(`${serviceId}:plugins/LuckPerms.jar`))).toBe('luckperms-jar-bytes');
  // Required dependency Vault is not installed yet -> hint surfaced.
  expect(result.missingDependencies.map((d) => d.projectId)).toEqual(['projVault']);
  expect(addons.listInstalledAddons(serviceId)).toHaveLength(1);
});

test('install refuses hash mismatch and writes nothing', async () => {
  const serviceId = insertService('paper-1214');
  const ctx = addons.getInstallerContext(serviceId, T0)!;
  modrinthRoutes(modrinthVersion(), 'tampered-bytes-xxxx');
  await expect(addons.installAddon(ctx, {
    source: 'modrinth', kind: 'plugin', projectId: 'projLP', versionId: 'verLP1', actorId: ownerId,
  })).rejects.toMatchObject({ code: 'hash-mismatch' });
  expect(addons.listInstalledAddons(serviceId)).toHaveLength(0);
});

test('install refuses non-allowlisted download host before fetching it', async () => {
  const serviceId = insertService('paper-1214');
  const ctx = addons.getInstallerContext(serviceId, T0)!;
  const version = modrinthVersion();
  (version.files as Array<Record<string, unknown>>)[0].url = 'https://evil.example/LuckPerms.jar';
  modrinthRoutes(version);
  const before = httpCalls.length;
  await expect(addons.installAddon(ctx, {
    source: 'modrinth', kind: 'plugin', projectId: 'projLP', versionId: 'verLP1', actorId: ownerId,
  })).rejects.toMatchObject({ code: 'host-blocked' });
  expect(httpCalls.slice(before).some((c) => c.url.includes('evil.example'))).toBe(false);
});

test('install re-validates compatibility against live metadata', async () => {
  const serviceId = insertService('paper-1214');
  const ctx = addons.getInstallerContext(serviceId, T0)!;
  modrinthRoutes(modrinthVersion({ game_versions: ['1.20.1'] }));
  await expect(addons.installAddon(ctx, {
    source: 'modrinth', kind: 'plugin', projectId: 'projLP', versionId: 'verLP1', actorId: ownerId,
  })).rejects.toMatchObject({ code: 'incompatible' });
  modrinthRoutes(modrinthVersion({ project_id: 'projOther' }));
  await expect(addons.installAddon(ctx, {
    source: 'modrinth', kind: 'plugin', projectId: 'projLP', versionId: 'verLP1', actorId: ownerId,
  })).rejects.toMatchObject({ code: 'not-found' });
});

test('datapack installs into world/datapacks as zip; jar rejected for datapack', async () => {
  const serviceId = insertService('paper-1214');
  const ctx = addons.getInstallerContext(serviceId, T0)!;
  const bytes = 'datapack-zip-bytes';
  const version = modrinthVersion({
    id: 'verDP1', project_id: 'projDP', version_number: '2.0',
    loaders: ['datapack'], dependencies: [],
    files: [{
      url: 'https://cdn.modrinth.com/data/projDP/versions/verDP1/cool-dp.zip',
      filename: 'cool-dp.zip', primary: true, size: bytes.length,
      hashes: { sha512: sha512(bytes) },
    }],
  });
  modrinthRoutes(version, bytes);
  const result = await addons.installAddon(ctx, {
    source: 'modrinth', kind: 'datapack', projectId: 'projDP', versionId: 'verDP1', actorId: ownerId,
  });
  expect(result.addon.target_dir).toBe('world/datapacks');
  expect(hasFile(serviceId, 'world/datapacks/cool-dp.zip')).toBe(true);
  expect(addons.safeAddonFileName('evil.jar', 'datapack')).toBeNull();
  expect(addons.safeAddonFileName('../evil.jar', 'plugin')).toBeNull();
  expect(addons.safeAddonFileName('a/b.jar', 'plugin')).toBeNull();
});

test('legacy hangar row: update-check + remove still work, reinstall refused', async () => {
  const serviceId = insertService('paper-1214');
  const ctx = addons.getInstallerContext(serviceId, T0)!;
  addons.listInstalledAddons(serviceId); // ensure tables
  fsFiles.set(`${serviceId}:plugins/ViaVersion.jar`,
    new TextEncoder().encode('viaversion-jar'));
  database().query(`INSERT INTO service_addons
    (id, service_id, source, kind, project_id, project_slug, project_name,
     version_id, version_name, version_published_at, file_name, target_dir,
     sha256, size_bytes, installed_by, installed_at, updated_at)
    VALUES ('legacy-vv', ?, 'hangar', 'plugin', 'ViaVersion', 'viaversion',
     'ViaVersion', '5.8.0', '5.8.0', ?, 'ViaVersion.jar', 'plugins', ?, ?, ?, ?, ?)`)
    .run(serviceId, Date.parse('2026-11-01T00:00:00Z'), sha256('viaversion-jar'),
      'viaversion-jar'.length, ownerId, T0, T0);

  /* Gated legacy path: update-check still queries Hangar versions. */
  routes = [(url) => url.includes('/api/v1/projects/ViaVersion/versions')
    ? jsonBytes({ result: [hangarVersion()] }) : null];
  const check = await addons.checkAddonUpdates(ctx);
  expect(check.updates).toHaveLength(1);
  expect(check.updates[0].updateAvailable).toBe(true);
  expect(check.updates[0].latestVersionName).toBe('5.9.0');

  /* But installing/updating from Hangar is refused (see gating test),
     and remove stays source-agnostic. */
  const removed = await addons.removeAddon(ctx, { installId: 'legacy-vv' });
  expect(removed.removed.source).toBe('hangar');
  expect(removed.fileMissing).toBe(false);
  expect(hasFile(serviceId, 'plugins/ViaVersion.jar')).toBe(false);
  expect(addons.listInstalledAddons(serviceId)).toHaveLength(0);
});

test('install pins Modrinth icon/color; views expose proxy URL; backfill fills old rows', async () => {
  const serviceId = insertService('paper-1214');
  const ctx = addons.getInstallerContext(serviceId, T0)!;
  routes = [
    (url) => url.includes('/v2/version/') ? jsonBytes(modrinthVersion()) : null,
    (url) => url.includes('/v2/project/projLP') ? jsonBytes({
      id: 'projLP', slug: 'luckperms', title: 'LuckPerms',
      icon_url: 'https://cdn.modrinth.com/data/projLP/icon.png', color: 0x224466,
    }) : null,
    (url) => url.startsWith('https://cdn.modrinth.com/')
      ? new TextEncoder().encode('luckperms-jar-bytes') : null,
  ];
  const result = await addons.installAddon(ctx, {
    source: 'modrinth', kind: 'plugin', projectId: 'projLP', versionId: 'verLP1',
    actorId: ownerId,
  });
  expect(result.addon.icon_url).toBe('https://cdn.modrinth.com/data/projLP/icon.png');
  expect(result.addon.color).toBe(0x224466);
  expect(result.addon.project_slug).toBe('luckperms');

  const views = await addons.listInstalledAddonViews(ctx);
  expect(views[0].iconUrl).toStartWith('/api/addon-image?u=');

  /* Pre-artwork row: backfilled via one bulk projects call. */
  database().query(`INSERT INTO service_addons
    (id, service_id, source, kind, project_id, project_slug, project_name,
     version_id, version_name, version_published_at, file_name, target_dir,
     sha256, size_bytes, installed_by, installed_at, updated_at)
    VALUES ('old-ess', ?, 'modrinth', 'plugin', 'projEss', 'essentialsx',
     'EssentialsX', 'verEss1', '2.21.1', ?, 'EssentialsX.jar', 'plugins', ?, 10, ?, ?, ?)`)
    .run(serviceId, T0, sha256('ess'), ownerId, T0, T0);
  routes = [(url) => url.includes('/v2/projects?') ? jsonBytes([{
    id: 'projEss', slug: 'essentialsx', title: 'EssentialsX',
    icon_url: 'https://cdn.modrinth.com/data/projEss/icon.png', color: 0x111111,
  }]) : null];
  /* Bughunt10 M6: backfill is background — first list may predate
     it; after it settles the next list shows the icon. */
  await addons.listInstalledAddonViews(ctx);
  await addons.waitForArtworkBackfill(serviceId);
  const views2 = await addons.listInstalledAddonViews(ctx);
  const ess = views2.find((row) => row.id === 'old-ess')!;
  expect(ess.icon_url).toBe('https://cdn.modrinth.com/data/projEss/icon.png');
  expect(ess.iconUrl).toStartWith('/api/addon-image?u=');
});

test('update replaces file and removes old filename; remove deletes file + record', async () => {
  const serviceId = insertService('paper-1214');
  const ctx = addons.getInstallerContext(serviceId, T0)!;
  modrinthRoutes(modrinthVersion());
  const first = await addons.installAddon(ctx, {
    source: 'modrinth', kind: 'plugin', projectId: 'projLP', versionId: 'verLP1',
    projectName: 'LuckPerms', actorId: ownerId,
  });

  const v2Bytes = 'luckperms-v2-bytes!';
  const v2 = modrinthVersion({
    id: 'verLP2', version_number: '5.5.0', date_published: '2026-12-20T00:00:00Z',
    files: [{
      url: 'https://cdn.modrinth.com/data/projLP/versions/verLP2/LuckPerms-5.5.jar',
      filename: 'LuckPerms-5.5.jar', primary: true, size: v2Bytes.length,
      hashes: { sha512: sha512(v2Bytes) },
    }],
  });
  modrinthRoutes(v2, v2Bytes);
  const updated = await addons.installAddon(ctx, {
    source: 'modrinth', kind: 'plugin', projectId: 'projLP', versionId: 'verLP2',
    projectName: 'LuckPerms', actorId: ownerId,
  });
  expect(updated.updated).toBe(true);
  expect(updated.addon.id).toBe(first.addon.id);
  expect(updated.addon.version_name).toBe('5.5.0');
  expect(hasFile(serviceId, 'plugins/LuckPerms-5.5.jar')).toBe(true);
  expect(hasFile(serviceId, 'plugins/LuckPerms.jar')).toBe(false);
  expect(addons.listInstalledAddons(serviceId)).toHaveLength(1);

  const removed = await addons.removeAddon(ctx, { installId: first.addon.id });
  expect(removed.fileMissing).toBe(false);
  expect(hasFile(serviceId, 'plugins/LuckPerms-5.5.jar')).toBe(false);
  expect(addons.listInstalledAddons(serviceId)).toHaveLength(0);
  await expect(addons.removeAddon(ctx, { installId: first.addon.id }))
    .rejects.toMatchObject({ code: 'not-found' });
});

test('untracked existing file needs overwrite confirmation', async () => {
  const serviceId = insertService('paper-1214');
  const ctx = addons.getInstallerContext(serviceId, T0)!;
  fsFiles.set(`${serviceId}:plugins/LuckPerms.jar`, new TextEncoder().encode('manual'));
  modrinthRoutes(modrinthVersion());
  await expect(addons.installAddon(ctx, {
    source: 'modrinth', kind: 'plugin', projectId: 'projLP', versionId: 'verLP1', actorId: ownerId,
  })).rejects.toMatchObject({ code: 'file-exists' });
  const ok = await addons.installAddon(ctx, {
    source: 'modrinth', kind: 'plugin', projectId: 'projLP', versionId: 'verLP1',
    overwrite: true, actorId: ownerId,
  });
  expect(ok.addon.file_name).toBe('LuckPerms.jar');
});

test('suspended / expired services cannot install or remove', async () => {
  const suspended = addons.getInstallerContext(
    insertService('paper-1214', { status: 'suspended' }), T0)!;
  expect(suspended.operable).toBe(false);
  modrinthRoutes(modrinthVersion());
  await expect(addons.installAddon(suspended, {
    source: 'modrinth', kind: 'plugin', projectId: 'projLP', versionId: 'verLP1', actorId: ownerId,
  })).rejects.toMatchObject({ code: 'inactive' });
  await expect(addons.removeAddon(suspended, { installId: 'x' }))
    .rejects.toMatchObject({ code: 'inactive' });

  const expired = addons.getInstallerContext(
    insertService('paper-1214', { expiresAt: T0 - 1000 }), T0)!;
  await expect(addons.installAddon(expired, {
    source: 'modrinth', kind: 'plugin', projectId: 'projLP', versionId: 'verLP1', actorId: ownerId,
  })).rejects.toMatchObject({ code: 'inactive' });
});

test('update check reports newer release, ignores same/older', async () => {
  const serviceId = insertService('paper-1214');
  const ctx = addons.getInstallerContext(serviceId, T0)!;
  modrinthRoutes(modrinthVersion());
  await addons.installAddon(ctx, {
    source: 'modrinth', kind: 'plugin', projectId: 'projLP', versionId: 'verLP1',
    projectName: 'LuckPerms', actorId: ownerId,
  });
  const newer = modrinthVersion({
    id: 'verLP2', version_number: '5.5.0', date_published: '2026-12-20T00:00:00Z',
  });
  routes = [(url) => url.includes('/v2/project/projLP/version')
    ? jsonBytes([newer, modrinthVersion()]) : null];
  let check = await addons.checkAddonUpdates(ctx);
  expect(check).toMatchObject({ total: 1, checked: 1, truncated: false });
  expect(check.updates).toHaveLength(1);
  expect(check.updates[0].updateAvailable).toBe(true);
  expect(check.updates[0].latestVersionName).toBe('5.5.0');

  routes = [(url) => url.includes('/v2/project/projLP/version')
    ? jsonBytes([modrinthVersion()]) : null];
  // Bust the 60s metadata cache between scenarios.
  addons.setModpackDepsForTests({
    fetchHttp: mockFetch as never, throttleMs: 0, now: () => T0, ...fakeFs,
  } as never);
  check = await addons.checkAddonUpdates(ctx);
  expect(check.updates[0].updateAvailable).toBe(false);
});

test('UX M4: update check rotates past the 50 cap and touches errored rows', async () => {
  const serviceId = insertService('paper-1214');
  const ctx = addons.getInstallerContext(serviceId, T0)!;
  addons.listInstalledAddons(serviceId); // ensure tables + migration
  const db = database();
  const insert = db.query(`INSERT INTO service_addons
    (id, service_id, source, kind, project_id, project_slug, project_name,
     version_id, version_name, version_published_at, file_name, target_dir,
     sha256, size_bytes, installed_by, installed_at, updated_at)
    VALUES (?, ?, 'modrinth', 'plugin', ?, ?, ?, 'ver1', '1.0', ?, ?, 'plugins',
     ?, 100, ?, ?, ?)`);
  const ids: string[] = [];
  for (let i = 0; i < 55; i += 1) {
    const id = `rot-${i}`;
    ids.push(id);
    // Oldest row errors upstream (404); rotation must still move past it.
    const projectId = i === 0 ? 'projErr' : `projRot${i}`;
    insert.run(id, serviceId, projectId, projectId, `Rot ${i}`,
      T0 - 86_400_000, `rot-${i}.jar`, sha256(id), ownerId, T0 + i, T0 + i);
  }
  routes = [(url) => (url.includes('/v2/project/projRot')
    ? jsonBytes([modrinthVersion()]) : null)];
  const first = await addons.checkAddonUpdates(ctx);
  expect(first).toMatchObject({ total: 55, checked: 50, truncated: true });
  const firstIds = new Set(first.updates.map((u) => u.installId));
  const errored = first.updates.find((u) => u.installId === 'rot-0');
  expect(errored?.error).toBeTruthy();
  // Every attempted row (incl. the errored one) got a checked-at stamp.
  const stamped = db.query<{ n: number }, [string]>(
    'SELECT COUNT(*) AS n FROM service_addons WHERE service_id = ? AND last_checked_at IS NOT NULL',
  ).get(serviceId);
  expect(stamped?.n).toBe(50);

  const second = await addons.checkAddonUpdates(ctx);
  const secondIds = new Set(second.updates.map((u) => u.installId));
  // The 5 rows beyond the first cap are covered by the next run.
  for (const id of ids.filter((id) => !firstIds.has(id))) {
    expect(secondIds.has(id)).toBe(true);
  }
  expect(new Set([...firstIds, ...secondIds]).size).toBe(55);
});

test('UX M3: upstream DNS failure maps to human copy, no fetcher jargon', async () => {
  const serviceId = insertService('paper-1214');
  const ctx = addons.getInstallerContext(serviceId, T0)!;
  addons.setModpackDepsForTests({
    fetchHttp: (async () => {
      throw new Error('Nguồn artifact phân giải tới địa chỉ nội bộ hoặc không phân giải được.');
    }) as never,
    throttleMs: 0, now: () => T0, ...fakeFs,
  } as never);
  try {
    const error = await addons.searchAddons(ctx, {
      source: 'modrinth', kind: 'plugin', query: '', offset: 0,
    }).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(addons.InstallerError);
    const message = (error as Error).message;
    expect(message).toContain('Không kết nối được tới Modrinth');
    expect(message).not.toContain('phân giải');
    expect(message).not.toContain('artifact');
    expect((error as { code?: string }).code).toBe('upstream');
  } finally {
    addons.setModpackDepsForTests({
      fetchHttp: mockFetch as never, throttleMs: 0, now: () => T0, ...fakeFs,
    } as never);
  }
});

test('modrinth rate limit: 240ms spacing (margin under 300/min), 429 reset honoured with one retry', async () => {
  expect(addons.MODRINTH_SPACING_MS).toBe(240);
  expect(addons.upstreamSpacingMs('api.modrinth.com')).toBe(addons.MODRINTH_SPACING_MS);
  const serviceId = insertService('paper-1214');
  const ctx = addons.getInstallerContext(serviceId, T0)!;
  const sleeps: number[] = [];
  let calls = 0;
  const { RecipeArtifactError } = await import('./egg-recipes');
  addons.setModpackDepsForTests({
    fetchHttp: (async (url: string) => {
      calls += 1;
      if (calls === 1) {
        throw new RecipeArtifactError('Không tải được artifact (HTTP 429); chưa trừ tiền.',
          { status: 429, rateLimitResetSeconds: 1 });
      }
      return jsonBytes({ total_hits: 0, hits: [] });
    }) as never,
    throttleMs: 0, now: () => T0,
    sleep: async (ms: number) => { sleeps.push(ms); },
    ...fakeFs,
  } as never);
  try {
    const result = await addons.searchAddons(ctx, { source: 'modrinth', kind: 'plugin', query: 'x' });
    expect(result.hits).toEqual([]);
    expect(calls).toBe(2);
    expect(sleeps).toEqual([1000]);
  } finally {
    addons.setModpackDepsForTests({
      fetchHttp: mockFetch as never, throttleMs: 0, now: () => T0, ...fakeFs,
    } as never);
  }
});

test('modrinth rate limit: long 429 reset surfaces human error and cools host down', async () => {
  const serviceId = insertService('paper-1214');
  const ctx = addons.getInstallerContext(serviceId, T0)!;
  let calls = 0;
  const { RecipeArtifactError } = await import('./egg-recipes');
  addons.setModpackDepsForTests({
    fetchHttp: (async () => {
      calls += 1;
      throw new RecipeArtifactError('Không tải được artifact (HTTP 429); chưa trừ tiền.',
        { status: 429, rateLimitResetSeconds: 60 });
    }) as never,
    throttleMs: 0, now: () => T0,
    sleep: async () => { throw new Error('must not sleep for a long reset'); },
    ...fakeFs,
  } as never);
  try {
    const error = await addons.searchAddons(ctx, { source: 'modrinth', kind: 'plugin' })
      .then(() => null, (e: unknown) => e);
    expect((error as { code?: string }).code).toBe('upstream');
    expect((error as Error).message).toContain('giới hạn tốc độ');
    expect(calls).toBe(1);
    // Cooldown: the next call fails fast without touching upstream.
    const second = await addons.searchAddons(ctx, { source: 'modrinth', kind: 'plugin', query: 'y' })
      .then(() => null, (e: unknown) => e);
    expect((second as { code?: string }).code).toBe('upstream');
    expect(calls).toBe(1);
  } finally {
    addons.setModpackDepsForTests({
      fetchHttp: mockFetch as never, throttleMs: 0, now: () => T0, ...fakeFs,
    } as never);
  }
});

/* ---------------- bughunt10 regressions ---------------- */

function insertAddonRow(serviceId: string, row: Record<string, unknown>) {
  const merged = {
    id: crypto.randomUUID(), source: 'modrinth', kind: 'plugin',
    project_id: 'projX', project_slug: 'x', project_name: 'X',
    version_id: 'verX', version_name: '1.0', file_name: 'X.jar',
    target_dir: 'plugins', size_bytes: 10, ...row,
  };
  database().query(`INSERT INTO service_addons
    (id, service_id, source, kind, project_id, project_slug, project_name,
     version_id, version_name, version_published_at, file_name, target_dir,
     sha256, size_bytes, installed_by, installed_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(merged.id, serviceId, merged.source, merged.kind, merged.project_id,
      merged.project_slug, merged.project_name, merged.version_id,
      merged.version_name, T0, merged.file_name, merged.target_dir,
      sha256(String(merged.id)), merged.size_bytes, ownerId, T0, T0);
  return merged.id as string;
}

function viaVersionModrinthRoutes(fileName: string, bytes: string) {
  routes = [
    (url) => url.includes('/v2/search') ? jsonBytes({
      total_hits: 1,
      hits: [{
        project_id: 'projVV', slug: 'viaversion', title: 'ViaVersion',
        description: '', author: 'ViaVersion Team', downloads: 10, follows: 1,
        icon_url: null, featured_gallery: null, color: null,
        project_type: 'plugin', all_project_types: ['plugin'],
        display_categories: ['paper'],
      }],
    }) : null,
    (url) => url.includes('/v2/version/') ? jsonBytes(modrinthVersion({
      id: 'verVV1', project_id: 'projVV', version_number: '5.9.0',
      dependencies: [],
      files: [{
        url: `https://cdn.modrinth.com/data/projVV/versions/verVV1/${fileName}`,
        filename: fileName, primary: true, size: bytes.length,
        hashes: { sha512: sha512(bytes) },
      }],
    })) : null,
    (url) => url.includes('/v2/project/projVV') ? jsonBytes({
      id: 'projVV', slug: 'viaversion', title: 'ViaVersion',
      icon_url: 'https://cdn.modrinth.com/data/projVV/icon.png', color: 0x445566,
    }) : null,
    (url) => url.startsWith('https://cdn.modrinth.com/')
      ? new TextEncoder().encode(bytes) : null,
  ];
}

test('M4: search marks legacy row installed; install migrates, no duplicate jar/row', async () => {
  const serviceId = insertService('paper-1214');
  const ctx = addons.getInstallerContext(serviceId, T0)!;
  addons.listInstalledAddons(serviceId);
  insertAddonRow(serviceId, {
    id: 'legacy-vv-mig', source: 'hangar', project_id: 'ViaVersion',
    project_slug: 'viaversion', project_name: 'ViaVersion',
    version_id: '5.8.0', version_name: '5.8.0', file_name: 'ViaVersion.jar',
  });
  fsFiles.set(`${serviceId}:plugins/ViaVersion.jar`,
    new TextEncoder().encode('old-hangar-jar'));
  viaVersionModrinthRoutes('ViaVersion-5.9.0.jar', 'modrinth-vv-jar');

  const search = await addons.searchAddons(ctx,
    { source: 'modrinth', kind: 'plugin', query: 'viaversion' });
  expect(search.hits[0].installedVersion).toBe('5.8.0');
  expect(search.hits[0].installedViaLegacy).toBe(true);

  const result = await addons.installAddon(ctx, {
    source: 'modrinth', kind: 'plugin', projectId: 'projVV', versionId: 'verVV1',
    projectName: 'ViaVersion', projectSlug: 'viaversion', actorId: ownerId,
  });
  expect(result.updated).toBe(true);
  expect(result.warning).toContain('Hangar cũ');
  const rows = addons.listInstalledAddons(serviceId);
  expect(rows).toHaveLength(1);
  expect(rows[0].source).toBe('modrinth');
  expect(hasFile(serviceId, 'plugins/ViaVersion.jar')).toBe(false);
  expect(hasFile(serviceId, 'plugins/ViaVersion-5.9.0.jar')).toBe(true);
});

test('M4: same-filename legacy jar migrates without overwrite confirm', async () => {
  const serviceId = insertService('paper-1214');
  const ctx = addons.getInstallerContext(serviceId, T0)!;
  addons.listInstalledAddons(serviceId);
  insertAddonRow(serviceId, {
    id: 'legacy-vv-same', source: 'hangar', project_id: 'ViaVersion',
    project_slug: 'viaversion', project_name: 'ViaVersion',
    version_id: '5.8.0', version_name: '5.8.0', file_name: 'ViaVersion.jar',
  });
  fsFiles.set(`${serviceId}:plugins/ViaVersion.jar`,
    new TextEncoder().encode('old-hangar-jar'));
  viaVersionModrinthRoutes('ViaVersion.jar', 'modrinth-vv-jar');
  const result = await addons.installAddon(ctx, {
    source: 'modrinth', kind: 'plugin', projectId: 'projVV', versionId: 'verVV1',
    projectSlug: 'viaversion', actorId: ownerId,
  });
  expect(result.addon.file_name).toBe('ViaVersion.jar');
  expect(addons.listInstalledAddons(serviceId)).toHaveLength(1);
  expect(new TextDecoder().decode(
    fsFiles.get(`${serviceId}:plugins/ViaVersion.jar`))).toBe('modrinth-vv-jar');
});

test('M4: removing legacy row sharing a path keeps the Modrinth jar', async () => {
  const serviceId = insertService('paper-1214');
  const ctx = addons.getInstallerContext(serviceId, T0)!;
  addons.listInstalledAddons(serviceId);
  /* Simulate pre-unique-index duplicate rows sharing one path. */
  database().run('DROP INDEX IF EXISTS service_addons_path_unique');
  try {
    insertAddonRow(serviceId, {
      id: 'legacy-shared', source: 'hangar', project_id: 'ViaVersion',
      project_slug: 'viaversion', project_name: 'ViaVersion',
      version_id: '5.8.0', version_name: '5.8.0', file_name: 'ViaVersion.jar',
    });
    insertAddonRow(serviceId, {
      id: 'modrinth-shared', source: 'modrinth', project_id: 'projVV',
      project_slug: 'viaversion', project_name: 'ViaVersion',
      version_id: 'verVV1', version_name: '5.9.0', file_name: 'ViaVersion.jar',
    });
    fsFiles.set(`${serviceId}:plugins/ViaVersion.jar`,
      new TextEncoder().encode('modrinth-vv-jar'));
    const removed = await addons.removeAddon(ctx, { installId: 'legacy-shared' });
    expect(removed.fileKeptForOtherRow).toBe(true);
    expect(hasFile(serviceId, 'plugins/ViaVersion.jar')).toBe(true);
    const rows = addons.listInstalledAddons(serviceId);
    expect(rows.map((r) => r.id)).toEqual(['modrinth-shared']);
  } finally {
    database().query('DELETE FROM service_addons WHERE service_id = ?').run(serviceId);
    database().run(`CREATE UNIQUE INDEX IF NOT EXISTS service_addons_path_unique
      ON service_addons(service_id, target_dir, lower(file_name))`);
  }
});

test('M6: backfill is non-blocking, terminal for icon-less, backfills colour', async () => {
  const serviceId = insertService('paper-1214');
  const ctx = addons.getInstallerContext(serviceId, T0)!;
  addons.listInstalledAddons(serviceId);
  insertAddonRow(serviceId, {
    id: 'no-icon-row', project_id: 'projNoIcon', project_slug: 'noicon',
    project_name: 'NoIcon', file_name: 'NoIcon.jar',
  });
  let releaseBulk!: () => void;
  const bulkGate = new Promise<void>((resolve) => { releaseBulk = resolve; });
  let bulkCalls = 0;
  routes = [(url) => {
    if (!url.includes('/v2/projects?')) return null;
    bulkCalls += 1;
    return bulkGate.then(() => jsonBytes([{
      id: 'projNoIcon', slug: 'noicon', title: 'NoIcon',
      icon_url: null, color: 0x123456,
    }])) as never;
  }];
  /* The installed list must not wait for the cosmetic bulk fetch. */
  const winner = await Promise.race([
    addons.listInstalledAddonViews(ctx).then(() => 'listed'),
    new Promise((resolve) => setTimeout(() => resolve('stalled'), 500)),
  ]);
  expect(winner).toBe('listed');
  releaseBulk();
  await addons.waitForArtworkBackfill(serviceId);
  const row = addons.listInstalledAddons(serviceId)
    .find((r) => r.id === 'no-icon-row')!;
  expect(row.icon_url).toBeNull();
  expect(row.color).toBe(0x123456);
  expect(row.artwork_checked_at).not.toBeNull();
  /* Terminal: even with the attempt throttle reset, no re-query. */
  addons.setModpackDepsForTests({
    fetchHttp: mockFetch as never, throttleMs: 0, now: () => T0, ...fakeFs,
  } as never);
  await addons.listInstalledAddonViews(ctx);
  await addons.waitForArtworkBackfill(serviceId);
  expect(bulkCalls).toBe(1);
});

test('L5: slow artwork does not stall install completion inside the lock', async () => {
  const serviceId = insertService('paper-1214');
  const ctx = addons.getInstallerContext(serviceId, T0)!;
  let releaseArtwork!: () => void;
  const artworkGate = new Promise<void>((resolve) => { releaseArtwork = resolve; });
  routes = [
    (url) => url.includes('/v2/version/') ? jsonBytes(modrinthVersion()) : null,
    (url) => url.includes('/v2/project/projLP')
      ? artworkGate.then(() => jsonBytes({
        id: 'projLP', slug: 'luckperms', title: 'LuckPerms',
        icon_url: 'https://cdn.modrinth.com/data/projLP/icon.png', color: 1,
      })) as never : null,
    (url) => url.startsWith('https://cdn.modrinth.com/')
      ? new TextEncoder().encode('luckperms-jar-bytes') : null,
  ];
  addons.setModpackDepsForTests({
    fetchHttp: mockFetch as never, throttleMs: 0, now: () => T0,
    artworkTimeoutMs: 50, ...fakeFs,
  } as never);
  try {
    const started = Date.now();
    const result = await addons.installAddon(ctx, {
      source: 'modrinth', kind: 'plugin', projectId: 'projLP',
      versionId: 'verLP1', actorId: ownerId,
    });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.addon.icon_url).toBeNull();
    expect(result.addon.artwork_checked_at).toBeNull(); // backfill may fill later
  } finally {
    releaseArtwork();
    addons.setModpackDepsForTests({
      fetchHttp: mockFetch as never, throttleMs: 0, now: () => T0, ...fakeFs,
    } as never);
  }
});
