import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';

const dbPath = join(tmpdir(), `micahost-mrpack-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
const T0 = Date.UTC(2026, 11, 26, 3, 0, 0);

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let addons: typeof import('./modpack-installer');
let ownerId: number;
let nodeId: string;

const sha256 = (b: string | Uint8Array) => createHash('sha256').update(b).digest('hex');
const sha512 = (b: string | Uint8Array) => createHash('sha512').update(b).digest('hex');
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b?: Uint8Array) => (b ? new TextDecoder().decode(b) : undefined);

/* ---------------- zip fixture builder ---------------- */
// CRC32 (same algorithm as the reader; fixtures must be real zips).
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
const crc32 = (bytes: Uint8Array) => {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
};

interface ZipFixtureEntry {
  name: string;
  data: Uint8Array;
  method?: 0 | 8;
  symlink?: boolean;
  corruptCrc?: boolean;
}

function buildZip(entries: ZipFixtureEntry[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const u16 = (v: number) => new Uint8Array([v & 0xff, (v >> 8) & 0xff]);
  const u32 = (v: number) => new Uint8Array([
    v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, (v >>> 24) & 0xff,
  ]);
  const cat = (...parts: Uint8Array[]) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const part of parts) { out.set(part, at); at += part.length; }
    return out;
  };
  for (const entry of entries) {
    const name = enc(entry.name);
    const method = entry.method ?? 8;
    const compressed = method === 8 ? deflateRawSync(entry.data) : entry.data;
    const crc = entry.corruptCrc ? (crc32(entry.data) ^ 0xff) >>> 0 : crc32(entry.data);
    const local = cat(
      u32(0x04034b50), u16(20), u16(0x800), u16(method), u16(0), u16(0),
      u32(crc), u32(compressed.length), u32(entry.data.length),
      u16(name.length), u16(0), name, compressed,
    );
    const mode = entry.symlink ? 0o120777 : 0o100644;
    central.push(cat(
      u32(0x02014b50), u16((3 << 8) | 20), u16(20), u16(0x800), u16(method),
      u16(0), u16(0), u32(crc), u32(compressed.length), u32(entry.data.length),
      u16(name.length), u16(0), u16(0), u16(0), u16(0),
      u32((mode << 16) >>> 0), u32(offset), name,
    ));
    chunks.push(local);
    offset += local.length;
  }
  const cd = cat(...central);
  const eocd = cat(
    u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length),
    u32(cd.length), u32(offset), u16(0),
  );
  return cat(...chunks, cd, eocd);
}

/* ---------------- fake node filesystem ---------------- */
const fsFiles = new Map<string, Uint8Array>();
type FakeCtx = { serviceId: string };
const fsKey = (ctx: FakeCtx, relPath: string) => `${ctx.serviceId}:${relPath}`;
let renameFailures: Array<{ fromIncludes?: string; toIncludes?: string; once?: boolean }> = [];
const fakeFs = {
  ensureDir: async () => {},
  listFiles: async (ctx: FakeCtx, dir: string) => {
    const prefix = `${ctx.serviceId}:${dir ? `${dir}/` : ''}`;
    const entries: Array<{ name: string; size: number }> = [];
    const directories = new Set<string>();
    for (const [path, bytes] of fsFiles) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      if (rest.includes('/')) directories.add(rest.split('/')[0]);
      else entries.push({ name: rest, size: bytes.length });
    }
    return { entries, truncated: false, directories: [...directories] };
  },
  writeFile: async (ctx: FakeCtx, relPath: string, bytes: Uint8Array) => {
    fsFiles.set(fsKey(ctx, relPath), bytes);
  },
  renameFile: async (ctx: FakeCtx, from: string, to: string) => {
    const idx = renameFailures.findIndex((f) =>
      (!f.fromIncludes || from.includes(f.fromIncludes))
      && (!f.toIncludes || to.includes(f.toIncludes)));
    if (idx >= 0) {
      if (renameFailures[idx].once !== false) renameFailures.splice(idx, 1);
      throw new Error('rename injected failure');
    }
    const bytes = fsFiles.get(fsKey(ctx, from));
    if (!bytes) throw new Error('rename source missing');
    fsFiles.delete(fsKey(ctx, from));
    fsFiles.set(fsKey(ctx, to), bytes);
  },
  deleteFile: async (ctx: FakeCtx, relPath: string) => {
    // Directory delete removes the subtree (agent rm -rf semantics).
    let removed = fsFiles.delete(fsKey(ctx, relPath));
    for (const key of [...fsFiles.keys()]) {
      if (key.startsWith(`${ctx.serviceId}:${relPath}/`)) {
        fsFiles.delete(key);
        removed = true;
      }
    }
    if (!removed) throw new Error('no such file');
  },
};
const fileAt = (serviceId: string, relPath: string) => fsFiles.get(`${serviceId}:${relPath}`);
const pathsOf = (serviceId: string) => [...fsFiles.keys()]
  .filter((k) => k.startsWith(`${serviceId}:`))
  .map((k) => k.slice(serviceId.length + 1))
  .sort();

/* ---------------- mock upstream HTTP ---------------- */
const httpCalls: string[] = [];
type Route = (url: string) => Uint8Array | null;
let routes: Route[] = [];
const jsonBytes = (value: unknown) => enc(JSON.stringify(value));
const mockFetch = async (url: string, _cap: number, allowedHosts?: ReadonlySet<string>) => {
  httpCalls.push(url);
  if (allowedHosts) {
    const { assertAllowedArtifactHost } = await import('./egg-recipes');
    assertAllowedArtifactHost(url, allowedHosts);
  }
  for (const route of routes) {
    const hit = route(url);
    if (hit) return hit;
  }
  throw new Error(`HTTP 404 for ${url}`);
};

/* ---------------- pack fixtures ---------------- */
const MOD_A = 'mod-a-jar-bytes';
const MOD_B = 'mod-b-jar-bytes!!';
const CLIENT_MOD = 'client-only-jar';

function packIndex(overrides: Record<string, unknown> = {}) {
  return {
    formatVersion: 1,
    game: 'minecraft',
    versionId: '1.0.0',
    name: 'Cozy Pack',
    files: [
      {
        path: 'mods/mod-a.jar',
        hashes: { sha1: 'x', sha512: sha512(MOD_A) },
        env: { client: 'required', server: 'required' },
        downloads: ['https://cdn.modrinth.com/data/projA/versions/vA/mod-a.jar'],
        fileSize: MOD_A.length,
      },
      {
        path: 'mods/mod-b.jar',
        hashes: { sha1: 'x', sha512: sha512(MOD_B) },
        env: { client: 'required', server: 'optional' },
        downloads: [
          'https://evil.example/mod-b.jar',
          'https://github.com/example/mod-b/releases/download/v1/mod-b.jar',
        ],
        fileSize: MOD_B.length,
      },
      {
        path: 'shaderpacks/fancy.zip',
        hashes: { sha1: 'x', sha512: sha512(CLIENT_MOD) },
        env: { client: 'required', server: 'unsupported' },
        downloads: ['https://cdn.modrinth.com/data/projS/versions/vS/fancy.zip'],
        fileSize: CLIENT_MOD.length,
      },
    ],
    dependencies: { minecraft: '1.21.1', 'fabric-loader': '0.16.9' },
    ...overrides,
  };
}

function packZip(index: unknown = packIndex(), extra: ZipFixtureEntry[] = []) {
  return buildZip([
    { name: 'modrinth.index.json', data: jsonBytes(index) },
    { name: 'overrides/config/cozy.toml', data: enc('cozy=true\n') },
    { name: 'overrides/server.properties', data: enc('motd=Cozy\n') },
    { name: 'server-overrides/config/cozy.toml', data: enc('cozy=server\n') },
    { name: 'client-overrides/config/client.toml', data: enc('client=1\n') },
    { name: 'client-overrides/options.txt', data: enc('fov:90\n') },
    ...extra,
  ]);
}

function packVersion(zip: Uint8Array, overrides: Record<string, unknown> = {}) {
  return {
    id: 'verPack1',
    project_id: 'projPack',
    name: 'Cozy Pack 1.0.0',
    version_number: '1.0.0',
    version_type: 'release',
    date_published: '2026-12-01T00:00:00Z',
    downloads: 5000,
    game_versions: ['1.21.1'],
    loaders: ['fabric'],
    dependencies: [],
    files: [{
      url: 'https://cdn.modrinth.com/data/projPack/versions/verPack1/cozy.mrpack',
      filename: 'cozy.mrpack',
      primary: true,
      size: zip.length,
      hashes: { sha512: sha512(zip) },
    }],
    ...overrides,
  };
}

function packRoutes(zip: Uint8Array, versionOverrides: Record<string, unknown> = {}) {
  routes = [
    (url) => url.includes('/v2/version/verPack') ? jsonBytes(packVersion(zip, versionOverrides)) : null,
    (url) => url.endsWith('/cozy.mrpack') ? zip : null,
    (url) => url.endsWith('/mod-a.jar') ? enc(MOD_A) : null,
    (url) => url.endsWith('/mod-b.jar') ? enc(MOD_B) : null,
  ];
}

function insertProduct(id: string, provisionConfig: Record<string, unknown>) {
  database().query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', 'game', ?, '2 vCPU', '4 GB', '20 GB', 'game', 72000, '[]', 1, 0, ?, ?)`)
    .run(id, id, JSON.stringify(provisionConfig), T0);
}

function insertService(productId: string) {
  const db = database();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, 'Minecraft', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', 1, 72000, 72000, 'active', ?)`)
    .run(orderId, ownerId, productId, T0);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, docker_container_id, infra_node_id)
    VALUES (?, ?, ?, 'Minecraft', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', 'active', ?, ?, ?, ?)`)
    .run(serviceId, orderId, ownerId, T0, T0 + 30 * 86_400_000,
      `ctr-${serviceId.slice(0, 8)}`, nodeId);
  return serviceId;
}

const fabricCtx = () => {
  const serviceId = insertService('modded-fabric');
  return { serviceId, ctx: addons.getInstallerContext(serviceId, T0)! };
};

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  addons = await import('./modpack-installer');
  const db = database();
  ownerId = Number(db.query("INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', 'customer')")
    .run('mrpack-owner@example.test').lastInsertRowid);
  nodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, enabled, created_at, updated_at)
    VALUES (?, 'agent-1', 'mica-agent', 'http://127.0.0.1:9710', 'x', 1, ?, ?)`).run(nodeId, T0, T0);
  insertProduct('modded-fabric', { eggId: 'minecraft-modded', env: 'MINECRAFT_VERSION=1.21.1\nLOADER=fabric' });
  insertProduct('paper-1214', { eggId: 'minecraft-paper', env: 'MINECRAFT_VERSION=1.21.4' });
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

/* ---------------- profile / parsing ---------------- */

test('profile: modpack kind only on modded egg', () => {
  const modded = addons.resolveInstallerProfile('minecraft-modded',
    { MINECRAFT_VERSION: '1.21.1', LOADER: 'fabric' });
  expect(modded.profile?.modpack).toBe(true);
  expect(modded.profile?.kinds).toContain('modpack');
  expect(modded.profile?.loaders.modpack).toEqual(['fabric']);
  const paper = addons.resolveInstallerProfile('minecraft-paper', { MINECRAFT_VERSION: '1.21.4' });
  expect(paper.profile?.modpack).toBe(false);
  expect(paper.profile?.kinds).not.toContain('modpack');
});

test('parseMrpack: server plan excludes client files, server-overrides win', () => {
  const { profile } = addons.resolveInstallerProfile('minecraft-modded',
    { MINECRAFT_VERSION: '1.21.1', LOADER: 'fabric' });
  const plan = addons.parseMrpack(packZip(), profile!);
  expect(plan.packName).toBe('Cozy Pack');
  expect(plan.loaderVersion).toBe('0.16.9');
  expect(plan.skippedClientFiles).toBe(1);
  expect(plan.ignoredEntries).toBe(0);
  expect(plan.clientOverrideFiles).toBe(2); // client-overrides/*
  const byPath = new Map(plan.files.map((f) => [f.path, f]));
  expect([...byPath.keys()].sort()).toEqual([
    'config/cozy.toml', 'mods/mod-a.jar', 'mods/mod-b.jar', 'server.properties',
  ]);
  expect(byPath.get('config/cozy.toml')?.origin).toBe('server-overrides');
  // evil.example mirror dropped, github mirror kept
  expect(byPath.get('mods/mod-b.jar')?.downloads).toEqual([
    'https://github.com/example/mod-b/releases/download/v1/mod-b.jar',
  ]);
});

test('parseMrpack rejects loader/mc mismatch, quilt, traversal, symlink, blocked paths', () => {
  const { profile } = addons.resolveInstallerProfile('minecraft-modded',
    { MINECRAFT_VERSION: '1.21.1', LOADER: 'fabric' });
  const code = (zip: Uint8Array) => {
    try {
      addons.parseMrpack(zip, profile!);
      return 'ok';
    } catch (error) {
      return (error as { code?: string }).code;
    }
  };
  expect(code(packZip(packIndex({
    dependencies: { minecraft: '1.20.1', 'fabric-loader': '0.16.9' },
  })))).toBe('incompatible');
  expect(code(packZip(packIndex({
    dependencies: { minecraft: '1.21.1', forge: '52.0.0' },
  })))).toBe('incompatible');
  expect(code(packZip(packIndex({
    dependencies: { minecraft: '1.21.1', 'quilt-loader': '0.26.0' },
  })))).toBe('incompatible');
  expect(code(packZip(packIndex({ dependencies: { minecraft: '1.21.1' } }))))
    .toBe('incompatible');
  // traversal entry anywhere in the zip
  expect(code(packZip(packIndex(), [
    { name: 'overrides/../evil.jar', data: enc('x') },
  ]))).toBe('invalid-pack');
  expect(code(packZip(packIndex(), [
    { name: 'overrides/mods/link.jar', data: enc('/etc/passwd'), symlink: true },
  ]))).toBe('invalid-pack');
  // blocked basename / script / root jar via overrides
  expect(code(packZip(packIndex(), [
    { name: 'overrides/ops.json', data: enc('[]') },
  ]))).toBe('invalid-pack');
  expect(code(packZip(packIndex(), [
    { name: 'overrides/start.sh', data: enc('rm -rf /') },
  ]))).toBe('invalid-pack');
  expect(code(packZip(packIndex(), [
    { name: 'overrides/server.jar', data: enc('x') },
  ]))).toBe('invalid-pack');
  // index path outside allowlist + non-allowlisted host only
  const badPath = packIndex();
  (badPath.files as Array<Record<string, unknown>>)[0].path = 'libraries/evil.jar';
  expect(code(packZip(badPath))).toBe('invalid-pack');
  const badHost = packIndex();
  (badHost.files as Array<Record<string, unknown>>)[0].downloads = ['https://evil.example/a.jar'];
  expect(code(packZip(badHost))).toBe('host-blocked');
  // missing index / not a zip
  expect(code(buildZip([{ name: 'overrides/config/x.toml', data: enc('x') }])))
    .toBe('invalid-pack');
  expect(code(enc('not a zip at all........'))).toBe('invalid-pack');
  // corrupt CRC on an override is caught at extraction during install;
  // here the index itself is corrupt
  expect(code(buildZip([
    { name: 'modrinth.index.json', data: jsonBytes(packIndex()), corruptCrc: true },
  ]))).toBe('invalid-pack');
});

test('safePackPath allowlist rules', () => {
  expect(addons.safePackPath('mods/a.jar', { index: true })).toBe('mods/a.jar');
  expect(addons.safePackPath('mods/a.txt', { index: true })).toBeNull();
  expect(addons.safePackPath('config/sub/a.toml', { index: false })).toBe('config/sub/a.toml');
  expect(addons.safePackPath('server.properties', { index: false })).toBe('server.properties'); // bughunt14: allowed but sanitized at staging
  expect(addons.safePackPath('server.properties', { index: true })).toBeNull();
  expect(addons.safePackPath('../mods/a.jar', { index: true })).toBeNull();
  expect(addons.safePackPath('/mods/a.jar', { index: true })).toBeNull();
  expect(addons.safePackPath('mods\\a.jar', { index: true })).toBeNull();
  expect(addons.safePackPath('world/datapacks/a.zip', { index: true })).toBe('world/datapacks/a.zip');
  expect(addons.safePackPath('world/level.dat', { index: false })).toBeNull();
  expect(addons.safePackPath('plugins/a.jar', { index: false })).toBeNull();
  expect(addons.safePackPath('.mica-modpack-prev-x/mods/a.jar', { index: false })).toBeNull();
});

/* ---------------- install ---------------- */

test('install modpack: downloads verified, overrides layered, record + manifest pinned', async () => {
  const { serviceId, ctx } = fabricCtx();
  fsFiles.set(`${serviceId}:mods/manual.jar`, enc('manual-mod'));
  fsFiles.set(`${serviceId}:config/cozy.toml`, enc('old-config'));
  const zip = packZip();
  packRoutes(zip);
  const result = await addons.installModpack(ctx, {
    projectId: 'projPack', versionId: 'verPack1',
    projectName: 'Cozy Pack', projectSlug: 'cozy-pack', actorId: ownerId,
  });
  expect(result.updated).toBe(false);
  expect(result.modpack.project_name).toBe('Cozy Pack');
  expect(result.modpack.version_name).toBe('1.0.0');
  expect(result.modpack.loader).toBe('fabric');
  expect(result.modpack.loader_version).toBe('0.16.9');
  expect(result.modpack.pack_sha256).toBe(sha256(zip));
  expect(result.stats.downloadedFiles).toBe(2);
  expect(result.stats.overrideFiles).toBe(2);
  expect(result.stats.skippedClientFiles).toBe(1);
  expect(result.stats.quarantinedMods).toBe(1);
  expect(dec(fileAt(serviceId, 'mods/mod-a.jar'))).toBe(MOD_A);
  expect(dec(fileAt(serviceId, 'mods/mod-b.jar'))).toBe(MOD_B);
  expect(dec(fileAt(serviceId, 'config/cozy.toml'))).toBe('cozy=server\n');
  expect(dec(fileAt(serviceId, 'server.properties'))).toBe('motd=Cozy\n');
  // client-only content never landed
  expect(fileAt(serviceId, 'config/client.toml')).toBeUndefined();
  expect(fileAt(serviceId, 'options.txt')).toBeUndefined();
  expect(fileAt(serviceId, 'shaderpacks/fancy.zip')).toBeUndefined();
  // manual mod quarantined + overwritten config in prev snapshot
  expect(fileAt(serviceId, 'mods/manual.jar')).toBeUndefined();
  expect(result.prevSnapshotPath).toMatch(/^\.mica-modpack-prev-[a-z0-9]{8}$/);
  expect(dec(fileAt(serviceId, `${result.prevSnapshotPath}/mods/manual.jar`))).toBe('manual-mod');
  expect(dec(fileAt(serviceId, `${result.prevSnapshotPath}/config/cozy.toml`))).toBe('old-config');
  expect(result.prevSnapshotFiles.sort()).toEqual(['config/cozy.toml', 'mods/manual.jar']);
  // no staging leftovers
  expect(pathsOf(serviceId).some((p) => p.includes('staging'))).toBe(false);
  // manifest
  const files = addons.listModpackFiles(serviceId);
  expect(files.map((f) => f.rel_path)).toEqual([
    'config/cozy.toml', 'mods/mod-a.jar', 'mods/mod-b.jar', 'server.properties',
  ]);
  expect(files.find((f) => f.rel_path === 'mods/mod-a.jar')?.sha256).toBe(sha256(MOD_A));
  expect(files.find((f) => f.rel_path === 'config/cozy.toml')?.origin).toBe('server-overrides');
  // evil mirror never fetched
  expect(httpCalls.some((u) => u.includes('evil.example'))).toBe(false);
});

test('install refuses pack hash mismatch and index file hash mismatch, writes nothing live', async () => {
  const { serviceId, ctx } = fabricCtx();
  const zip = packZip();
  packRoutes(zip);
  routes[1] = (url) => url.endsWith('/cozy.mrpack') ? enc('tampered') : null;
  await expect(addons.installModpack(ctx, {
    projectId: 'projPack', versionId: 'verPack1', actorId: ownerId,
  })).rejects.toMatchObject({ code: 'hash-mismatch' });
  expect(addons.getInstalledModpack(serviceId)).toBeNull();

  packRoutes(zip);
  routes[2] = (url) => url.endsWith('/mod-a.jar') ? enc('tampered-a!') : null;
  await expect(addons.installModpack(ctx, {
    projectId: 'projPack', versionId: 'verPack1', actorId: ownerId,
  })).rejects.toMatchObject({ code: 'hash-mismatch' });
  expect(pathsOf(serviceId)).toEqual([]); // staging cleaned, nothing live
  expect(addons.getInstalledModpack(serviceId)).toBeNull();
});

test('install re-validates version metadata compatibility (loader + game version)', async () => {
  const { ctx } = fabricCtx();
  packRoutes(packZip(), { loaders: ['forge'] });
  await expect(addons.installModpack(ctx, {
    projectId: 'projPack', versionId: 'verPack1', actorId: ownerId,
  })).rejects.toMatchObject({ code: 'incompatible' });
  packRoutes(packZip(), { game_versions: ['1.20.1'] });
  await expect(addons.installModpack(ctx, {
    projectId: 'projPack', versionId: 'verPack1', actorId: ownerId,
  })).rejects.toMatchObject({ code: 'incompatible' });
  packRoutes(packZip(), { project_id: 'projOther' });
  await expect(addons.installModpack(ctx, {
    projectId: 'projPack', versionId: 'verPack1', actorId: ownerId,
  })).rejects.toMatchObject({ code: 'not-found' });
});

test('paper service cannot install modpack; search/versions kind gating', async () => {
  const paperId = insertService('paper-1214');
  const paperCtx = addons.getInstallerContext(paperId, T0)!;
  await expect(addons.installModpack(paperCtx, {
    projectId: 'projPack', versionId: 'verPack1', actorId: ownerId,
  })).rejects.toMatchObject({ code: 'incompatible' });
  await expect(addons.searchAddons(paperCtx, { source: 'modrinth', kind: 'modpack' }))
    .rejects.toMatchObject({ code: 'incompatible' });

  const { ctx } = fabricCtx();
  routes = [
    (url) => url.includes('/v2/search') ? jsonBytes({
      total_hits: 1,
      hits: [{
        project_id: 'projPack', slug: 'cozy-pack', title: 'Cozy Pack',
        description: 'Cozy', author: 'Team', downloads: 10, follows: 1,
        icon_url: 'https://cdn.modrinth.com/data/projPack/icon.png',
        project_type: 'modpack', display_categories: ['fabric'],
      }],
    }) : null,
    (url) => url.includes('/v2/project/projPack/version')
      ? jsonBytes([packVersion(packZip()), packVersion(packZip(), {
        id: 'verPackOld', loaders: ['forge'],
      })]) : null,
  ];
  const search = await addons.searchAddons(ctx, { source: 'modrinth', kind: 'modpack', query: 'cozy' });
  expect(search.hits[0].kind).toBe('modpack');
  const searchCall = httpCalls.find((u) => u.includes('/v2/search'))!;
  expect(decodeURIComponent(searchCall)).toContain('project_type:modpack');
  const versions = await addons.listAddonVersions(ctx, {
    source: 'modrinth', kind: 'modpack', projectId: 'projPack',
  });
  expect(versions.map((v) => v.versionId)).toEqual(['verPack1']);
  expect(versions[0].fileName).toBe('cozy.mrpack');
  expect(versions[0].installable).toBe(true);
});

test('update replaces pack files, removes dropped files to snapshot, unlinks stale addons', async () => {
  const { serviceId, ctx } = fabricCtx();
  packRoutes(packZip());
  const first = await addons.installModpack(ctx, {
    projectId: 'projPack', versionId: 'verPack1', projectName: 'Cozy Pack', actorId: ownerId,
  });
  // an individually-installed addon that the next pack version overwrites
  addons.ensureAddonTables();
  database().query(`INSERT INTO service_addons
    (id, service_id, source, kind, project_id, project_slug, project_name, version_id,
     version_name, file_name, target_dir, sha256, size_bytes, installed_by, installed_at, updated_at)
    VALUES (?, ?, 'modrinth', 'mod', 'projA', 'a', 'Mod A', 'vA', '1', 'mod-a.jar', 'mods', 'x', 1, ?, ?, ?)`)
    .run(crypto.randomUUID(), serviceId, ownerId, T0, T0);

  // v2: mod-b dropped, mod-a same, config changed
  const index2 = packIndex({ versionId: '2.0.0' });
  index2.files = index2.files.slice(0, 1);
  const zip2 = buildZip([
    { name: 'modrinth.index.json', data: jsonBytes(index2) },
    { name: 'overrides/config/cozy.toml', data: enc('cozy=v2\n') },
  ]);
  routes = [
    (url) => url.includes('/v2/version/verPack2')
      ? jsonBytes(packVersion(zip2, {
        id: 'verPack2', version_number: '2.0.0', date_published: '2026-12-20T00:00:00Z',
      })) : null,
    (url) => url.endsWith('/cozy.mrpack') ? zip2 : null,
    (url) => url.endsWith('/mod-a.jar') ? enc(MOD_A) : null,
  ];
  const updated = await addons.installModpack(ctx, {
    projectId: 'projPack', versionId: 'verPack2', projectName: 'Cozy Pack', actorId: ownerId,
  });
  expect(updated.updated).toBe(true);
  expect(updated.modpack.id).toBe(first.modpack.id);
  expect(updated.modpack.version_name).toBe('2.0.0');
  expect(updated.stats.removedOldFiles).toBe(1); // server.properties (mod-b quarantined as stray jar)
  expect(updated.stats.quarantinedMods).toBe(1);
  expect(fileAt(serviceId, 'mods/mod-b.jar')).toBeUndefined();
  expect(fileAt(serviceId, 'server.properties')).toBeUndefined();
  expect(dec(fileAt(serviceId, `${updated.prevSnapshotPath}/mods/mod-b.jar`))).toBe(MOD_B);
  expect(dec(fileAt(serviceId, 'config/cozy.toml'))).toBe('cozy=v2\n');
  expect(updated.stats.unlinkedAddons).toBe(1);
  expect(addons.listInstalledAddons(serviceId)).toHaveLength(0);
  expect(addons.listModpackFiles(serviceId).map((f) => f.rel_path))
    .toEqual(['config/cozy.toml', 'mods/mod-a.jar']);
  // previous snapshot generation cleaned
  if (first.prevSnapshotPath) {
    expect(pathsOf(serviceId).some((p) => p.startsWith(`${first.prevSnapshotPath}/`))).toBe(false);
  }
});

test('commit failure rolls back journal: old files restored, no record change', async () => {
  const { serviceId, ctx } = fabricCtx();
  fsFiles.set(`${serviceId}:mods/manual.jar`, enc('manual-mod'));
  fsFiles.set(`${serviceId}:config/cozy.toml`, enc('old-config'));
  packRoutes(packZip());
  // Fail the rename of staged mod-b into place (once), after quarantine
  // + mod-a/config already moved.
  renameFailures = [{ fromIncludes: 'staging', toIncludes: 'mods/mod-b.jar' }];
  await expect(addons.installModpack(ctx, {
    projectId: 'projPack', versionId: 'verPack1', actorId: ownerId,
  })).rejects.toMatchObject({ code: 'upstream' });
  renameFailures = [];
  expect(dec(fileAt(serviceId, 'mods/manual.jar'))).toBe('manual-mod');
  expect(dec(fileAt(serviceId, 'config/cozy.toml'))).toBe('old-config');
  expect(fileAt(serviceId, 'mods/mod-a.jar')).toBeUndefined();
  expect(fileAt(serviceId, 'mods/mod-b.jar')).toBeUndefined();
  expect(fileAt(serviceId, 'server.properties')).toBeUndefined();
  expect(pathsOf(serviceId).some((p) => p.includes('staging'))).toBe(false);
  expect(addons.getInstalledModpack(serviceId)).toBeNull();
});

test('remove deletes tracked files, restores snapshot, keeps world, clears record', async () => {
  const { serviceId, ctx } = fabricCtx();
  fsFiles.set(`${serviceId}:mods/manual.jar`, enc('manual-mod'));
  fsFiles.set(`${serviceId}:world/level.dat`, enc('world-data'));
  packRoutes(packZip());
  const installed = await addons.installModpack(ctx, {
    projectId: 'projPack', versionId: 'verPack1', projectName: 'Cozy Pack', actorId: ownerId,
  });
  const removed = await addons.removeModpack(ctx);
  expect(removed.deletedFiles).toBe(4);
  expect(removed.missingFiles).toBe(0);
  expect(fileAt(serviceId, 'mods/mod-a.jar')).toBeUndefined();
  expect(dec(fileAt(serviceId, 'world/level.dat'))).toBe('world-data');
  // M4 (bughunt9): prev snapshot is restored, not orphaned — the
  // quarantined manual mod comes back and the snapshot tree is
  // cleaned up instead of being orphaned.
  expect(removed.restoredFiles).toBe(1);
  expect(removed.prevSnapshotPath).toBeNull();
  expect(dec(fileAt(serviceId, 'mods/manual.jar'))).toBe('manual-mod');
  expect(fileAt(serviceId, 'config/cozy.toml')).toBeUndefined();
  expect(pathsOf(serviceId).some((p) => p.startsWith(`${installed.prevSnapshotPath}/`))).toBe(false);
  expect(addons.getInstalledModpack(serviceId)).toBeNull();
  expect(addons.listModpackFiles(serviceId)).toHaveLength(0);
  await expect(addons.removeModpack(ctx)).rejects.toMatchObject({ code: 'not-found' });
});

test('update check reports newer pack version', async () => {
  const { serviceId, ctx } = fabricCtx();
  packRoutes(packZip());
  await addons.installModpack(ctx, {
    projectId: 'projPack', versionId: 'verPack1', projectName: 'Cozy Pack', actorId: ownerId,
  });
  routes = [(url) => url.includes('/v2/project/projPack/version')
    ? jsonBytes([packVersion(packZip(), {
      id: 'verPack2', version_number: '2.0.0', date_published: '2026-12-20T00:00:00Z',
    })]) : null];
  // Bust the 60s metadata cache from the earlier versions test.
  addons.setModpackDepsForTests({
    fetchHttp: mockFetch as never, throttleMs: 0, now: () => T0, ...fakeFs,
  } as never);
  const info = await addons.checkModpackUpdate(ctx);
  expect(info?.updateAvailable).toBe(true);
  expect(info?.latestVersionName).toBe('2.0.0');
  expect(info?.installId).toBe(addons.getInstalledModpack(serviceId)?.id);
});
