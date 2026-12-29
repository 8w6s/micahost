import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';

/**
 * Bughunt9 regression tests: modpack installer H1/H2, M1-M7 and the
 * low clusters (loader-file selection, update downgrade, ignored zip
 * entries, zip differentials, checkout fingerprint, agent quota
 * cache / token-next expiry). Fake FS mirrors real rename semantics
 * (destination refused) and recursive directory delete.
 */
const dbPath = join(tmpdir(), `micahost-bughunt9-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
const T0 = Date.UTC(2026, 11, 26, 3, 0, 0);

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let addons: typeof import('./modpack-installer');
let ownerId: number;
let nodeId: string;

const sha512 = (b: string | Uint8Array) => createHash('sha512').update(b).digest('hex');
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b?: Uint8Array) => (b ? new TextDecoder().decode(b) : undefined);

/* ---------------- zip fixture builder ---------------- */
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
  flags?: number;
  nameBytes?: Uint8Array;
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
    const name = entry.nameBytes ?? enc(entry.name);
    const flags = entry.flags ?? 0x800;
    const compressed = deflateRawSync(entry.data);
    const crc = crc32(entry.data);
    const local = cat(
      u32(0x04034b50), u16(20), u16(flags), u16(8), u16(0), u16(0),
      u32(crc), u32(compressed.length), u32(entry.data.length),
      u16(name.length), u16(0), name, compressed,
    );
    central.push(cat(
      u32(0x02014b50), u16((3 << 8) | 20), u16(20), u16(flags), u16(8),
      u16(0), u16(0), u32(crc), u32(compressed.length), u32(entry.data.length),
      u16(name.length), u16(0), u16(0), u16(0), u16(0),
      u32((0o100644 << 16) >>> 0), u32(offset), name,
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
let listFailDirs = new Set<string>();
let listTruncatedDirs = new Set<string>();
let deleteCalls: string[] = [];
let renameActive = 0;
let renameMaxActive = 0;
let renameDelayMs = 0;
const fakeFs = {
  ensureDir: async () => {},
  listFiles: async (ctx: FakeCtx, dir: string) => {
    if (listFailDirs.has(dir)) throw new Error('node hiccup');
    const prefix = `${ctx.serviceId}:${dir ? `${dir}/` : ''}`;
    const entries: Array<{ name: string; size: number }> = [];
    const directories = new Set<string>();
    for (const [path, bytes] of fsFiles) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      if (rest.includes('/')) directories.add(rest.split('/')[0]);
      else entries.push({ name: rest, size: bytes.length });
    }
    return { entries, truncated: listTruncatedDirs.has(dir), directories: [...directories] };
  },
  readFile: async (ctx: FakeCtx, relPath: string) => {
    const bytes = fsFiles.get(fsKey(ctx, relPath));
    if (!bytes) throw new Error('no such file');
    return new TextDecoder().decode(bytes);
  },
  writeFile: async (ctx: FakeCtx, relPath: string, bytes: Uint8Array) => {
    fsFiles.set(fsKey(ctx, relPath), bytes);
  },
  renameFile: async (ctx: FakeCtx, from: string, to: string, opts?: { replace?: boolean }) => {
    renameActive += 1;
    renameMaxActive = Math.max(renameMaxActive, renameActive);
    try {
      if (renameDelayMs) await new Promise((r) => setTimeout(r, renameDelayMs));
      const bytes = fsFiles.get(fsKey(ctx, from));
      if (!bytes) throw new Error('rename source missing');
      if (fsFiles.has(fsKey(ctx, to)) && !opts?.replace) {
        throw new Error('destination already exists');
      }
      fsFiles.delete(fsKey(ctx, from));
      fsFiles.set(fsKey(ctx, to), bytes);
    } finally {
      renameActive -= 1;
    }
  },
  deleteFile: async (ctx: FakeCtx, relPath: string) => {
    deleteCalls.push(relPath);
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

/* ---------------- mock upstream ---------------- */
const httpCalls: string[] = [];
type Route = (url: string, deadlineAt?: number) =>
  Uint8Array | Promise<Uint8Array | null> | null;
let routes: Route[] = [];
const jsonBytes = (value: unknown) => enc(JSON.stringify(value));
const mockFetch = async (
  url: string, _cap: number, allowedHosts?: ReadonlySet<string>, deadlineAt?: number,
) => {
  httpCalls.push(url);
  if (allowedHosts) {
    const { assertAllowedArtifactHost } = await import('./egg-recipes');
    assertAllowedArtifactHost(url, allowedHosts);
  }
  for (const route of routes) {
    const hit = await route(url, deadlineAt);
    if (hit) return hit;
  }
  throw new Error(`HTTP 404 for ${url}`);
};

/* ---------------- pack fixtures ---------------- */
const MOD_A = 'mod-a-jar-bytes';
const MOD_B = 'mod-b-jar-bytes!!';
function packIndex(overrides: Record<string, unknown> = {}) {
  return {
    formatVersion: 1,
    game: 'minecraft',
    versionId: '1.0.0',
    name: 'Cozy Pack',
    files: [
      {
        path: 'mods/mod-a.jar',
        hashes: { sha512: sha512(MOD_A) },
        env: { client: 'required', server: 'required' },
        downloads: ['https://cdn.modrinth.com/data/projA/versions/vA/mod-a.jar'],
        fileSize: MOD_A.length,
      },
      {
        path: 'mods/mod-b.jar',
        hashes: { sha512: sha512(MOD_B) },
        env: { client: 'required', server: 'required' },
        downloads: ['https://cdn.modrinth.com/data/projB/versions/vB/mod-b.jar'],
        fileSize: MOD_B.length,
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
const installPack = (ctx: never, over: Record<string, unknown> = {}) =>
  addons.installModpack(ctx, {
    projectId: 'projPack', versionId: 'verPack1',
    projectName: 'Cozy Pack', actorId: ownerId, ...over,
  } as never);
const resetDeps = (extra: Record<string, unknown> = {}) =>
  addons.setModpackDepsForTests({
    fetchHttp: mockFetch as never, throttleMs: 0, now: () => T0, ...fakeFs, ...extra,
  } as never);

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  addons = await import('./modpack-installer');
  const db = database();
  ownerId = Number(db.query("INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', 'customer')")
    .run('bughunt9@example.test').lastInsertRowid);
  nodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, enabled, created_at, updated_at)
    VALUES (?, 'agent-1', 'mica-agent', 'http://127.0.0.1:9710', 'x', 1, ?, ?)`)
    .run(nodeId, T0, T0);
  insertProduct('modded-fabric', { eggId: 'minecraft-modded', env: 'MINECRAFT_VERSION=1.21.1\nLOADER=fabric' });
  insertProduct('paper-1211', { eggId: 'minecraft-paper', env: 'MINECRAFT_VERSION=1.21.1' });
  resetDeps();
});
afterAll(() => {
  addons.setModpackDepsForTests(null);
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

/* ---------------- M7 / L1 / L4 / L3 pure ---------------- */

test('M7: safePackPath blocks dotfiles, proxy/JVM config, case-variant tops', () => {
  const p = (raw: string) => addons.safePackPath(raw, { index: false });
  expect(p('.env')).toBeNull();
  expect(p('config/.env')).toBeNull();
  expect(p('.git/config')).toBeNull();
  expect(p('velocity.toml')).toBeNull();
  expect(p('forwarding.secret')).toBeNull();
  expect(p('user_jvm_args.txt')).toBeNull();
  expect(p('paper-global.yml')).toBeNull();
  expect(p('Mods/foo.jar')).toBeNull();
  expect(p('CONFIG/foo.toml')).toBeNull();
  expect(p('World/datapacks/x.zip')).toBeNull();
  expect(p('mods/ lead.jar')).toBeNull();
  expect(p('mods/foo.jar')).toBe('mods/foo.jar');
  expect(p('config/cozy.toml')).toBe('config/cozy.toml');
  expect(p('server.properties')).toBe('server.properties');
  expect(p('world/datapacks/x.zip')).toBe('world/datapacks/x.zip');
});

test('L1: loader-file selection residuals', () => {
  const { profile } = addons.resolveInstallerProfile('minecraft-modded',
    { MINECRAFT_VERSION: '1.21.1', LOADER: 'fabric' });
  const sel = (version: unknown, kind: 'mod' | 'datapack') =>
    addons.selectModrinthFile(version as never, profile!, kind);
  // Single foreign-loader file is blocked, not installed.
  expect(sel({
    loaders: ['fabric', 'forge'],
    files: [{ filename: 'coolmod-forge-1.0.jar', primary: true, size: 10 }],
  }, 'mod').blockedReason).toBe('loader-file');
  expect(sel({
    loaders: ['fabric'],
    files: [{ filename: 'coolmod-forge-1.0.jar', primary: true, size: 10 }],
  }, 'mod').blockedReason).toBe('loader-file');
  // fabric-api main jar wins over its sources jar.
  const api = sel({
    loaders: ['fabric'],
    files: [
      { filename: 'fabric-api-0.100.jar', primary: false, size: 10 },
      { filename: 'fabric-api-0.100-sources.jar', primary: true, size: 10 },
    ],
  }, 'mod');
  expect(api.blockedReason).toBeNull();
  expect(api.file?.filename).toBe('fabric-api-0.100.jar');
  // Datapack: non-zip primary does not block the valid zip.
  const dp = sel({
    loaders: ['datapack'],
    files: [
      { filename: 'pack.jar', primary: true, size: 10 },
      { filename: 'pack.zip', primary: false, size: 10 },
    ],
  }, 'datapack');
  expect(dp.blockedReason).toBeNull();
  expect(dp.file?.filename).toBe('pack.zip');
});

test('L4: zip parser differentials refused', () => {
  const profile = addons.resolveInstallerProfile('minecraft-modded',
    { MINECRAFT_VERSION: '1.21.1', LOADER: 'fabric' }).profile!;
  const code = (zip: Uint8Array) => {
    try { addons.parseMrpack(zip, profile); return 'ok'; }
    catch (e) { return (e as { code?: string }).code; }
  };
  const good = packZip();
  expect(code(good)).toBe('ok');
  // Local-header name differs from central directory (same length).
  const localMismatch = good.slice();
  const nameAt = 30; // first local header name
  localMismatch[nameAt] = 'X'.charCodeAt(0);
  expect(code(localMismatch)).toBe('invalid-pack');
  // Multi-disk EOCD.
  const multiDisk = good.slice();
  multiDisk[multiDisk.length - 22 + 4] = 1;
  expect(code(multiDisk)).toBe('invalid-pack');
  // Central directory size shrunk (CD extends past declared size).
  const cdShrunk = good.slice();
  const eocd = cdShrunk.length - 22;
  cdShrunk[eocd + 12] = Math.max(0, cdShrunk[eocd + 12] - 10);
  expect(code(cdShrunk)).toBe('invalid-pack');
  // Prepended data.
  const prepended = new Uint8Array(good.length + 4);
  prepended.set(good, 4);
  expect(code(prepended)).toBe('invalid-pack');
  // Non-UTF8-flagged non-ASCII entry name.
  const legacy = buildZip([
    { name: 'modrinth.index.json', data: jsonBytes(packIndex()) },
    {
      name: 'overrides/config/café.toml', data: enc('x'), flags: 0,
      nameBytes: new Uint8Array([...enc('overrides/config/caf'), 0xe9, ...enc('.toml')]),
    },
  ]);
  expect(code(legacy)).toBe('invalid-pack');
});

test('L3: ignored zip entries are counted and named, client-overrides separate', () => {
  const profile = addons.resolveInstallerProfile('minecraft-modded',
    { MINECRAFT_VERSION: '1.21.1', LOADER: 'fabric' }).profile!;
  const plan = addons.parseMrpack(packZip(packIndex(), [
    { name: 'Overrides/config/capital.toml', data: enc('x') },
    { name: 'random.txt', data: enc('x') },
    { name: 'client-overrides/options.txt', data: enc('x') },
  ]), profile);
  expect(plan.ignoredEntries).toBe(2);
  expect(plan.ignoredEntryPaths).toContain('Overrides/config/capital.toml');
  expect(plan.clientOverrideFiles).toBe(1);
  // M7 through parse: overrides/.env refuses the pack.
  expect(() => addons.parseMrpack(packZip(packIndex(), [
    { name: 'overrides/.env', data: enc('SECRET=1') },
  ]), profile)).toThrow();
});

test('H1: disk budget math credits replaced files, counts snapshot generations', () => {
  const budget = addons.modpackDiskBudget({
    diskBytes: 100, planBytes: 60, snapshotBytes: 30,
    oldSnapshotBytes: 20, untouchedAddonBytes: 5,
  });
  expect(budget.steadyBytes).toBe(95);
  expect(budget.peakBytes).toBe(115);
  expect(budget.ok).toBe(false);
  expect(addons.modpackDiskBudget({
    diskBytes: null, planBytes: 10 ** 12, snapshotBytes: 0,
    oldSnapshotBytes: 0, untouchedAddonBytes: 0,
  }).ok).toBe(true);
});

test('L8: checkout fingerprint cannot collide via crafted coupon', async () => {
  const { checkoutFingerprint } = await import('../src/lib/flow-defaults');
  const a = checkoutFingerprint({ coupon: 'X&wallet=1', wallet: '0' });
  const b = checkoutFingerprint({ coupon: 'X', wallet: '1' });
  expect(a).not.toBe(b);
});

test('agent: quota cache deltas/TTL and token-next fail-closed expiry', async () => {
  const agent = await import('../agent/agent');
  const cache = new agent.DiskUsageCache(10_000, 2);
  cache.setWalked('srv', 1000, 0);
  expect(cache.get('srv', 100)).toBe(1000);
  cache.applyWrite('srv', 500);
  expect(cache.get('srv', 200)).toBe(1500);
  cache.applyWrite('srv', -200);
  expect(cache.get('srv', 300)).toBeNull(); // write budget spent -> re-walk
  cache.setWalked('srv', 1300, 0);
  expect(cache.get('srv', 20_000)).toBeNull(); // TTL expired
  cache.invalidate('srv');
  expect(cache.get('srv', 0)).toBeNull();

  const now = Date.UTC(2026, 11, 26);
  expect(agent.tokenNextLiveAt('x'.repeat(40), '', now)).toBe(false);
  expect(agent.tokenNextLiveAt('x'.repeat(40), 'not-a-date', now)).toBe(false);
  expect(agent.tokenNextLiveAt('x'.repeat(40),
    new Date(now - 1000).toISOString(), now)).toBe(false);
  expect(agent.tokenNextLiveAt('x'.repeat(40),
    new Date(now + 1000).toISOString(), now)).toBe(true);
  expect(agent.tokenNextLiveAt('', new Date(now + 1000).toISOString(), now)).toBe(false);
});

test('M6: docker listing truncation propagates', async () => {
  const { listDockerFiles } = await import('./docker');
  const originalFetch = globalThis.fetch;
  const lsLine = '-rw-r--r-- 1 root root 1234 2026-12-26 00:00:00.000000000 +0000 mod-file-name.jar\n';
  const execCmds = new Map<string, string[]>();
  let execSeq = 0;
  globalThis.fetch = (async (url: string, init?: { body?: string }) => {
    const body = init?.body ? JSON.parse(init.body) as { Cmd?: string[] } : {};
    if (String(url).endsWith('/exec')) {
      const id = `exec${++execSeq}`;
      execCmds.set(id, body.Cmd ?? []);
      return new Response(JSON.stringify({ Id: id }), { status: 201 });
    }
    if (String(url).includes('/exec/') && String(url).endsWith('/start')) {
      const id = String(url).split('/exec/')[1].split('/')[0];
      // Guard + ls now run in ONE exec script (TOCTOU fold), so the
      // single exec returns the listing directly.
      const output = lsLine.repeat(4000); // > 256KB
      return new Response(output, { status: 200 });
    }
    return new Response('{}', { status: 200 });
  }) as never;
  try {
    const node = {
      id: 'n1', name: 'docker-1', driver: 'docker',
      endpoint: 'https://docker.test', auth_token: '',
    } as never;
    const result = await listDockerFiles(node, 'ctr', '/app/mods', { confineRoot: '/app' });
    expect(result.truncated).toBe(true);
    expect(result.entries.length).toBeGreaterThan(0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

/* ---------------- H1 / H2 / M1 integration ---------------- */

test('H1: pack refused on disk budget before index downloads (and before body)', async () => {
  const { serviceId, ctx } = fabricCtx();
  database().query("UPDATE services SET disk = '5 MB' WHERE id = ?").run(serviceId);
  const bigIndex = packIndex();
  (bigIndex.files as Array<Record<string, unknown>>)[0].fileSize = 10 * 1024 * 1024;
  packRoutes(packZip(bigIndex));
  httpCalls.length = 0;
  const err = await installPack(ctx as never).then(() => null, (e: unknown) => e);
  expect(err).toMatchObject({ code: 'disk-limit' });
  expect(httpCalls.some((u) => u.endsWith('/mod-a.jar'))).toBe(false);
  expect(addons.getInstalledModpack(serviceId)).toBeNull();

  // Pack body alone larger than the disk: refused before body fetch.
  // Bughunt52: disk parses like provisioning (1 MB floor), so the
  // declared pack size must exceed a real 1 MB plan disk.
  const tiny = fabricCtx();
  database().query("UPDATE services SET disk = '1 MB' WHERE id = ?")
    .run(tiny.serviceId);
  const tinyZip = packZip();
  packRoutes(tinyZip, { files: [{
    url: 'https://cdn.modrinth.com/data/projPack/versions/verPack1/cozy.mrpack',
    filename: 'cozy.mrpack', primary: true, size: 2 * 1024 * 1024,
    hashes: { sha512: sha512(tinyZip) },
  }] });
  httpCalls.length = 0;
  const ctx2 = addons.getInstallerContext(tiny.serviceId, T0)!;
  const err2 = await installPack(ctx2 as never).then(() => null, (e: unknown) => e);
  expect(err2).toMatchObject({ code: 'disk-limit' });
  expect(httpCalls.some((u) => u.endsWith('/cozy.mrpack'))).toBe(false);
});

test('H2: commit moves run bounded-parallel; staging cleanup is one recursive delete', async () => {
  const { serviceId, ctx } = fabricCtx();
  fsFiles.set(`${serviceId}:mods/manual.jar`, enc('manual'));
  fsFiles.set(`${serviceId}:config/cozy.toml`, enc('old'));
  packRoutes(packZip());
  deleteCalls = [];
  renameMaxActive = 0;
  renameDelayMs = 20;
  try {
    await installPack(ctx as never);
  } finally {
    renameDelayMs = 0;
  }
  expect(renameMaxActive).toBeGreaterThan(1);
  const stagingDeletes = deleteCalls.filter((p) => p.includes('staging'));
  expect(stagingDeletes).toHaveLength(1);
  expect(stagingDeletes[0]).toMatch(/^\.mica-modpack-staging-[a-z0-9]{8}$/);
  expect(pathsOf(serviceId).some((p) => p.includes('staging'))).toBe(false);
});

test('M1: listing failure / truncation / directory target abort before anything moves', async () => {
  const { serviceId, ctx } = fabricCtx();
  fsFiles.set(`${serviceId}:mods/manual.jar`, enc('manual'));
  packRoutes(packZip());
  listFailDirs = new Set(['config']);
  const err = await installPack(ctx as never).then(() => null, (e: unknown) => e);
  listFailDirs = new Set();
  expect(err).toMatchObject({ code: 'upstream' });
  expect(dec(fileAt(serviceId, 'mods/manual.jar'))).toBe('manual');
  expect(fileAt(serviceId, 'mods/mod-a.jar')).toBeUndefined();
  expect(addons.getInstalledModpack(serviceId)).toBeNull();

  listTruncatedDirs = new Set(['config']);
  const err2 = await installPack(ctx as never).then(() => null, (e: unknown) => e);
  listTruncatedDirs = new Set();
  expect(err2).toMatchObject({ code: 'upstream' });
  expect(dec(fileAt(serviceId, 'mods/manual.jar'))).toBe('manual');

  // Target occupied by a directory: clear error naming the path.
  const other = fabricCtx();
  fsFiles.set(`${other.serviceId}:config/cozy.toml/inner.txt`, enc('x'));
  packRoutes(packZip());
  const err3 = await installPack(other.ctx as never).then(() => null, (e: unknown) => e);
  expect(err3).toMatchObject({ code: 'upstream', detail: { path: 'config/cozy.toml' } });
  expect(addons.getInstalledModpack(other.serviceId)).toBeNull();
});

/* ---------------- M2 / M3 concurrency ---------------- */

test('M2: pack lane leaves reserved slots for single-addon installs', async () => {
  const { serviceId, ctx } = fabricCtx();
  let releaseDownloads!: () => void;
  const gate = new Promise<void>((resolve) => { releaseDownloads = resolve; });
  let packDownloadsInFlight = 0;
  const zip = packZip();
  routes = [
    (url) => url.includes('/v2/version/verPack') ? jsonBytes(packVersion(zip)) : null,
    (url) => url.endsWith('/cozy.mrpack') ? zip : null,
    async (url) => {
      if (url.endsWith('/mod-a.jar') || url.endsWith('/mod-b.jar')) {
        packDownloadsInFlight += 1;
        await gate;
        return enc(url.endsWith('/mod-a.jar') ? MOD_A : MOD_B);
      }
      return null;
    },
    (url) => url.includes('/v2/version/verSingle') ? jsonBytes({
      id: 'verSingle', project_id: 'projSingle', name: 'Single',
      version_number: '1.0', version_type: 'release',
      date_published: '2026-12-01T00:00:00Z', downloads: 1,
      game_versions: ['1.21.1'], loaders: ['paper'], dependencies: [],
      files: [{
        url: 'https://cdn.modrinth.com/data/projSingle/versions/verSingle/Single.jar',
        filename: 'Single.jar', primary: true, size: 'single-jar'.length,
        hashes: { sha512: sha512('single-jar') },
      }],
    }) : null,
    (url) => url.endsWith('/Single.jar') ? enc('single-jar') : null,
  ];
  const packPromise = installPack(ctx as never);
  // Wait until both pack downloads hold pack-lane slots.
  for (let i = 0; i < 100 && packDownloadsInFlight < 2; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(packDownloadsInFlight).toBe(2);
  expect(addons.isServiceInstallBusy(serviceId)).toBe(true); // L5 state
  const paperId = insertService('paper-1211');
  const single = await addons.installAddon(
    addons.getInstallerContext(paperId, T0)!, {
      source: 'modrinth', kind: 'plugin', projectId: 'projSingle',
      versionId: 'verSingle', actorId: ownerId,
    });
  expect(single.addon.file_name).toBe('Single.jar');
  releaseDownloads();
  await packPromise;
  expect(addons.isServiceInstallBusy(serviceId)).toBe(false);
});

test('M3: queued remove times out busy; stale remove cannot delete newer pack; retry no-ops', async () => {
  const { serviceId, ctx } = fabricCtx();
  fsFiles.set(`${serviceId}:mods/manual.jar`, enc('manual'));
  const zip = packZip();
  let releaseGate!: () => void;
  let gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  routes = [
    (url) => url.includes('/v2/version/verPack') ? jsonBytes(packVersion(zip)) : null,
    (url) => url.endsWith('/cozy.mrpack') ? zip : null,
    async (url) => {
      if (url.endsWith('/mod-a.jar')) { await gate; return enc(MOD_A); }
      if (url.endsWith('/mod-b.jar')) return enc(MOD_B);
      return null;
    },
  ];
  resetDeps({ installLockWaitMs: 150 });
  try {
    const first = installPack(ctx as never);
    const queuedRemove = addons.removeModpack(ctx)
      .then(() => null, (e: unknown) => e);
    const removeErr = await queuedRemove;
    expect(removeErr).toMatchObject({ code: 'busy' });
    releaseGate();
    const installed = await first;
    expect(dec(fileAt(serviceId, 'mods/mod-a.jar'))).toBe(MOD_A);

    // Retry that queues behind an in-flight install of the same pack
    // (proxy-timeout shape) no-ops instead of reinstalling.
    const retrySvc = fabricCtx();
    fsFiles.set(`${retrySvc.serviceId}:mods/manual.jar`, enc('manual'));
    gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    resetDeps({ installLockWaitMs: 10_000 });
    const firstRetry = installPack(retrySvc.ctx as never);
    const retry = installPack(retrySvc.ctx as never)
      .then((r) => ({ ok: r }), (e: unknown) => ({ err: e }));
    await new Promise((r) => setTimeout(r, 50));
    releaseGate();
    const installedRetry = await firstRetry;
    const retryResult = await retry;
    // Retry queued behind the original: no-op, snapshot preserved.
    expect('ok' in retryResult).toBe(true);
    if ('ok' in retryResult) {
      expect(retryResult.ok.stats.downloadedFiles).toBe(0);
      expect(retryResult.ok.warning).toContain('không cài lại');
      expect(retryResult.ok.prevSnapshotPath).toBe(installedRetry.prevSnapshotPath);
    }
    expect(dec(fileAt(retrySvc.serviceId,
      `${installedRetry.prevSnapshotPath}/mods/manual.jar`))).toBe('manual');

    // Stale-intent remove: confirmed against v1, queued behind v2.
    const v1 = addons.getInstalledModpack(serviceId)!;
    gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    routes = [
      (url) => url.includes('/v2/version/verPack2')
        ? jsonBytes(packVersion(zip, {
          id: 'verPack2', version_number: '2.0.0',
          date_published: '2026-12-20T00:00:00Z',
        })) : null,
      (url) => url.endsWith('/cozy.mrpack') ? zip : null,
      async (url) => {
        if (url.endsWith('/mod-a.jar')) { await gate; return enc(MOD_A); }
        if (url.endsWith('/mod-b.jar')) return enc(MOD_B);
        return null;
      },
    ];
    resetDeps({ installLockWaitMs: 10_000 });
    const update = installPack(ctx as never, { versionId: 'verPack2' });
    const staleRemove = addons.removeModpack(ctx, {
      expectedPackId: v1.id, expectedVersionId: v1.version_id,
    }).then(() => null, (e: unknown) => e);
    await new Promise((r) => setTimeout(r, 50));
    releaseGate();
    await update;
    const staleErr = await staleRemove;
    expect(staleErr).toMatchObject({ code: 'busy' });
    expect(addons.getInstalledModpack(serviceId)?.version_id).toBe('verPack2');
    expect(dec(fileAt(serviceId, 'mods/mod-a.jar'))).toBe(MOD_A);
  } finally {
    resetDeps();
  }
});

/* ---------------- M4 / M5 / L2 ---------------- */

test('M4: remove keeps user-modified files, restores snapshot, retains conflicted snapshot', async () => {
  const { serviceId, ctx } = fabricCtx();
  fsFiles.set(`${serviceId}:mods/manual.jar`, enc('manual'));
  fsFiles.set(`${serviceId}:config/cozy.toml`, enc('old-config'));
  packRoutes(packZip());
  const installed = await installPack(ctx as never);
  // User edits pack config after install (size changes).
  fsFiles.set(`${serviceId}:config/cozy.toml`, enc('cozy=user-edited-longer\n'));
  const removed = await addons.removeModpack(ctx, {
    expectedPackId: installed.modpack.id,
    expectedVersionId: installed.modpack.version_id,
  });
  expect(removed.keptModifiedFiles).toEqual(['config/cozy.toml']);
  expect(dec(fileAt(serviceId, 'config/cozy.toml'))).toBe('cozy=user-edited-longer\n');
  expect(dec(fileAt(serviceId, 'mods/manual.jar'))).toBe('manual');
  // Old config could not be restored over the kept file: snapshot
  // retained and reported instead of orphaned silently.
  expect(removed.unrestoredSnapshotFiles).toEqual(['config/cozy.toml']);
  expect(removed.prevSnapshotPath).toBe(installed.prevSnapshotPath);
  expect(dec(fileAt(serviceId, `${installed.prevSnapshotPath}/config/cozy.toml`)))
    .toBe('old-config');
  expect(addons.getInstalledModpack(serviceId)).toBeNull();
});

test('M5: single-addon install cannot overwrite pack files; extra mod warns; removedOld unlinks', async () => {
  const { serviceId, ctx } = fabricCtx();
  packRoutes(packZip());
  await installPack(ctx as never);
  const modVersion = (id: string, projectId: string, fileName: string, bytes: string) => ({
    id, project_id: projectId, name: projectId, version_number: '1.0',
    version_type: 'release', date_published: '2026-12-01T00:00:00Z',
    downloads: 1, game_versions: ['1.21.1'], loaders: ['fabric'],
    dependencies: [],
    files: [{
      url: `https://cdn.modrinth.com/data/${projectId}/versions/${id}/${fileName}`,
      filename: fileName, primary: true, size: bytes.length,
      hashes: { sha512: sha512(bytes) },
    }],
  });
  routes = [
    (url) => url.includes('/v2/version/verModA')
      ? jsonBytes(modVersion('verModA', 'projModA', 'mod-a.jar', 'evil-a')) : null,
    (url) => url.endsWith('/mod-a.jar') ? enc('evil-a') : null,
    (url) => url.includes('/v2/version/verExtra')
      ? jsonBytes(modVersion('verExtra', 'projExtra', 'extra.jar', 'extra-jar')) : null,
    (url) => url.endsWith('/extra.jar') ? enc('extra-jar') : null,
  ];
  const clash = await addons.installAddon(ctx, {
    source: 'modrinth', kind: 'mod', projectId: 'projModA',
    versionId: 'verModA', overwrite: true, actorId: ownerId,
  }).then(() => null, (e: unknown) => e);
  expect(clash).toMatchObject({ code: 'file-exists', detail: { path: 'mods/mod-a.jar' } });
  expect(dec(fileAt(serviceId, 'mods/mod-a.jar'))).toBe(MOD_A);

  const extra = await addons.installAddon(ctx, {
    source: 'modrinth', kind: 'mod', projectId: 'projExtra',
    versionId: 'verExtra', actorId: ownerId,
  });
  expect(extra.warning).toContain('modpack');

  // Addon row pointing at a removed-old pack path gets unlinked on update.
  database().query(`INSERT INTO service_addons
    (id, service_id, source, kind, project_id, project_slug, project_name, version_id,
     version_name, file_name, target_dir, sha256, size_bytes, installed_by, installed_at, updated_at)
    VALUES (?, ?, 'modrinth', 'mod', 'projCfg', 'cfg', 'Cfg', 'v1', '1', 'cozy.toml', 'config', 'x', 1, ?, ?, ?)`)
    .run(crypto.randomUUID(), serviceId, ownerId, T0, T0);
  const index2 = packIndex({ versionId: '2.0.0' });
  const zip2 = buildZip([
    { name: 'modrinth.index.json', data: jsonBytes(index2) },
  ]);
  routes = [
    (url) => url.includes('/v2/version/verPack2')
      ? jsonBytes(packVersion(zip2, {
        id: 'verPack2', version_number: '2.0.0',
        date_published: '2026-12-20T00:00:00Z',
      })) : null,
    (url) => url.endsWith('/cozy.mrpack') ? zip2 : null,
    (url) => url.endsWith('/mod-a.jar') ? enc(MOD_A) : null,
    (url) => url.endsWith('/mod-b.jar') ? enc(MOD_B) : null,
  ];
  const updated = await installPack(ctx as never, { versionId: 'verPack2' });
  expect(updated.stats.removedOldFiles).toBeGreaterThanOrEqual(1);
  expect(addons.listInstalledAddons(serviceId)
    .some((row) => row.project_id === 'projCfg')).toBe(false);
  // Extra mod was quarantined + unlinked by the pack update.
  expect(addons.listInstalledAddons(serviceId)
    .some((row) => row.project_id === 'projExtra')).toBe(false);
  expect(fileAt(serviceId, 'mods/extra.jar')).toBeUndefined();
});

test('L2: pack update check needs both dates and gates suspended services', async () => {
  const { serviceId, ctx } = fabricCtx();
  packRoutes(packZip());
  await installPack(ctx as never);
  database().query('UPDATE service_modpacks SET version_published_at = NULL WHERE service_id = ?')
    .run(serviceId);
  routes = [(url) => url.includes('/v2/project/projPack/version')
    ? jsonBytes([packVersion(packZip(), {
      id: 'verPackOld', version_number: '0.9.0',
      date_published: '2026-11-01T00:00:00Z',
    })]) : null];
  resetDeps(); // bust metadata cache
  const info = await addons.checkModpackUpdate(ctx);
  expect(info?.updateAvailable).toBe(false);

  database().query("UPDATE services SET status = 'suspended' WHERE id = ?")
    .run(serviceId);
  httpCalls.length = 0;
  const err = await addons.checkModpackUpdate(ctx).then(() => null, (e: unknown) => e);
  expect(err).toMatchObject({ code: 'inactive' });
  expect(httpCalls).toHaveLength(0);
  database().query("UPDATE services SET status = 'active' WHERE id = ?")
    .run(serviceId);
});

test('L9: docker stopped-container error maps to not-running', async () => {
  const { serviceId, ctx } = fabricCtx();
  packRoutes(packZip());
  const stopped = Object.assign(
    new Error('container abc is not running'), { status: 409 });
  resetDeps({
    ensureDir: async () => { throw stopped; },
    listFiles: async () => { throw stopped; },
  });
  try {
    const err = await installPack(ctx as never).then(() => null, (e: unknown) => e);
    expect(err).toMatchObject({ code: 'not-running' });
    expect(addons.getInstalledModpack(serviceId)).toBeNull();
  } finally {
    resetDeps();
  }
});
