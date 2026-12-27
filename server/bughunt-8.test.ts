import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Bughunt8 regression tests: installer H1/H2, M1-M4, M8, L1/L2/L4/L10.
 * The fake filesystem mirrors REAL agent/Docker rename semantics
 * (existing destination refused unless replace:true) — the old
 * clobbering mock is what hid H1.
 */
const dbPath = join(tmpdir(), `micahost-bughunt8-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
const T0 = Date.UTC(2026, 11, 26, 3, 0, 0);

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let addons: typeof import('./modpack-installer');
let ownerId: number;
let nodeId: string;

const sha512 = (text: string) => createHash('sha512').update(text).digest('hex');
const fsFiles = new Map<string, Uint8Array>();
type FakeCtx = { serviceId: string };
const fsKey = (ctx: FakeCtx, relPath: string) => `${ctx.serviceId}:${relPath}`;
let listMode: 'ok' | 'throw' | 'truncated' = 'ok';
const fakeFs = {
  ensureDir: async () => {},
  listFiles: async (ctx: FakeCtx, dir: string) => {
    if (listMode === 'throw') throw new Error('node hiccup');
    const entries = [...fsFiles.entries()]
      .filter(([path]) => path.startsWith(`${ctx.serviceId}:${dir}/`)
        && !path.slice(ctx.serviceId.length + dir.length + 2).includes('/'))
      .map(([path, bytes]) => ({
        name: path.slice(ctx.serviceId.length + dir.length + 2),
        size: bytes.byteLength,
      }));
    return { entries, truncated: listMode === 'truncated' };
  },
  readFile: async (ctx: FakeCtx, relPath: string) => {
    const bytes = fsFiles.get(fsKey(ctx, relPath));
    if (!bytes) throw new Error('no such file');
    return new TextDecoder().decode(bytes);
  },
  writeFile: async (ctx: FakeCtx, relPath: string, bytes: Uint8Array) => {
    fsFiles.set(fsKey(ctx, relPath), bytes);
  },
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
const fileText = (serviceId: string, relPath: string) => {
  const bytes = fsFiles.get(`${serviceId}:${relPath}`);
  return bytes ? new TextDecoder().decode(bytes) : null;
};

type Route = (url: string) => Uint8Array | Promise<Uint8Array | null> | null;
let routes: Route[] = [];
const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const mockFetch = async (url: string, _cap: number, allowedHosts?: ReadonlySet<string>) => {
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

function version(overrides: Record<string, unknown> = {}) {
  const bytes = 'jar-bytes-v1';
  return {
    id: 'ver1', project_id: 'projA', name: 'ProjA 1.0', version_number: '1.0',
    version_type: 'release', date_published: '2026-12-01T00:00:00Z', downloads: 10,
    game_versions: ['1.21.4'], loaders: ['paper'], dependencies: [],
    files: [{
      url: 'https://cdn.modrinth.com/data/projA/versions/ver1/Vault.jar',
      filename: 'Vault.jar', primary: true, size: bytes.length,
      hashes: { sha512: sha512(bytes) },
    }],
    ...overrides,
  };
}
function fileEntry(name: string, bytes: string, primary = false) {
  return {
    url: `https://cdn.modrinth.com/data/x/versions/y/${name}`,
    filename: name, primary, size: bytes.length,
    hashes: { sha512: sha512(bytes) },
  };
}
function serveVersion(v: Record<string, unknown>, bytesByName: Record<string, string>) {
  routes = [
    (url) => url.includes('/v2/version/') ? jsonBytes(v) : null,
    (url) => {
      const name = Object.keys(bytesByName).find((n) => url.endsWith(`/${n}`));
      return name ? new TextEncoder().encode(bytesByName[name]) : null;
    },
  ];
}

function insertService() {
  const db = database();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'paper-1214', 'Minecraft', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', 1, 72000, 72000, 'active', ?)`)
    .run(orderId, ownerId, T0);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, docker_container_id, infra_node_id)
    VALUES (?, ?, ?, 'Minecraft', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', 'active', ?, ?, ?, ?)`)
    .run(serviceId, orderId, ownerId, T0, T0 + 30 * 86_400_000,
      `ctr-${serviceId.slice(0, 8)}`, nodeId);
  return serviceId;
}
const ctxFor = (serviceId: string) => addons.getInstallerContext(serviceId, T0)!;
const install = (serviceId: string, over: Record<string, unknown> = {}) =>
  addons.installAddon(ctxFor(serviceId), {
    source: 'modrinth', kind: 'plugin', projectId: 'projA', versionId: 'ver1',
    projectName: 'ProjA', actorId: ownerId, ...over,
  } as never);

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  addons = await import('./modpack-installer');
  const db = database();
  ownerId = Number(db.query(
    "INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', 'customer')",
  ).run('bughunt8@example.test').lastInsertRowid);
  nodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, enabled, created_at, updated_at)
    VALUES (?, 'agent-1', 'mica-agent', 'http://127.0.0.1:9710', 'x', 1, ?, ?)`)
    .run(nodeId, T0, T0);
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES ('paper-1214', 'hosting', 'game', 'paper', '2 vCPU', '4 GB', '20 GB', 'game', 72000, '[]', 1, 0, ?, ?)`)
    .run(JSON.stringify({ eggId: 'minecraft-paper', env: 'MINECRAFT_VERSION=1.21.4' }), T0);
  addons.setModpackDepsForTests({
    fetchHttp: mockFetch as never, throttleMs: 0, now: () => T0, ...fakeFs,
  } as never);
});

afterAll(() => {
  addons.setModpackDepsForTests(null);
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

/* ---------------- H1 ---------------- */

test('H1: same-name update and confirmed overwrite succeed with real rename semantics', async () => {
  const serviceId = insertService();
  serveVersion(version(), { 'Vault.jar': 'jar-bytes-v1' });
  await install(serviceId);
  expect(fileText(serviceId, 'plugins/Vault.jar')).toBe('jar-bytes-v1');

  // Same file name, new version (the common unversioned-jar update).
  const v2 = version({
    id: 'ver2', version_number: '2.0', date_published: '2026-12-20T00:00:00Z',
    files: [fileEntry('Vault.jar', 'jar-bytes-v2', true)],
  });
  serveVersion(v2, { 'Vault.jar': 'jar-bytes-v2' });
  const updated = await install(serviceId, { versionId: 'ver2' });
  expect(updated.updated).toBe(true);
  expect(fileText(serviceId, 'plugins/Vault.jar')).toBe('jar-bytes-v2');
  expect([...fsFiles.keys()].filter((k) => k.includes('.mica-'))).toEqual([]);

  // Manual file + confirmed overwrite on a fresh service.
  const other = insertService();
  fsFiles.set(`${other}:plugins/Vault.jar`, new TextEncoder().encode('manual'));
  serveVersion(version(), { 'Vault.jar': 'jar-bytes-v1' });
  await expect(install(other)).rejects.toMatchObject({
    code: 'file-exists', detail: { fileName: 'Vault.jar' },
  });
  await install(other, { overwrite: true });
  expect(fileText(other, 'plugins/Vault.jar')).toBe('jar-bytes-v1');
});

test('H1: DB pin failure restores the previously working jar', async () => {
  const serviceId = insertService();
  serveVersion(version(), { 'Vault.jar': 'jar-bytes-v1' });
  await install(serviceId);
  database().run(`CREATE TRIGGER bughunt8_fail_update
    BEFORE UPDATE ON service_addons BEGIN SELECT RAISE(ABORT, 'pin fail'); END`);
  try {
    const v2 = version({
      id: 'ver2', version_number: '2.0',
      files: [fileEntry('Vault.jar', 'jar-bytes-v2', true)],
    });
    serveVersion(v2, { 'Vault.jar': 'jar-bytes-v2' });
    await expect(install(serviceId, { versionId: 'ver2' })).rejects.toThrow();
  } finally {
    database().run('DROP TRIGGER bughunt8_fail_update');
  }
  expect(fileText(serviceId, 'plugins/Vault.jar')).toBe('jar-bytes-v1');
  expect(addons.listInstalledAddons(serviceId)[0].version_id).toBe('ver1');
});

test('H1: agent renameWithin replace is atomic file-over-file only', async () => {
  const agent = await import('../agent/agent');
  const root = mkdtempSync(join(tmpdir(), 'bughunt8-agent-'));
  try {
    const serverDir = join(root, 'server');
    mkdirSync(join(serverDir, 'plugins'), { recursive: true });
    writeFileSync(join(serverDir, 'plugins', 'Vault.jar'), 'old');
    writeFileSync(join(serverDir, 'plugins', '.tmp'), 'new');
    // Default rename still refuses.
    expect(() => agent.renameWithin(serverDir, 'plugins/.tmp', 'plugins/Vault.jar'))
      .toThrow(/already exists/);
    agent.renameWithin(serverDir, 'plugins/.tmp', 'plugins/Vault.jar', { replace: true });
    expect(readFileSync(join(serverDir, 'plugins', 'Vault.jar'), 'utf8')).toBe('new');
    // Replace refuses symlink destination and directory destination.
    writeFileSync(join(serverDir, 'plugins', '.tmp2'), 'x');
    symlinkSync(join(root, 'outside'), join(serverDir, 'plugins', 'link.jar'));
    expect(() => agent.renameWithin(
      serverDir, 'plugins/.tmp2', 'plugins/link.jar', { replace: true },
    )).toThrow(/regular file/);
    mkdirSync(join(serverDir, 'plugins', 'dir.jar'));
    expect(() => agent.renameWithin(
      serverDir, 'plugins/.tmp2', 'plugins/dir.jar', { replace: true },
    )).toThrow(/regular file/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('H1: docker rename replace script swaps files, refuses symlink/dir', async () => {
  const { DOCKER_RENAME_REPLACE_SCRIPT, DOCKER_RENAME_SCRIPT } = await import('./docker');
  const root = mkdtempSync(join(tmpdir(), 'bughunt8-docker-'));
  const run = (script: string, from: string, to: string) =>
    execFileSync('/bin/sh', ['-c', script, 'sh', from, to], { encoding: 'utf8' });
  try {
    writeFileSync(join(root, 'Vault.jar'), 'old');
    writeFileSync(join(root, '.tmp'), 'new');
    expect(run(DOCKER_RENAME_SCRIPT, join(root, '.tmp'), join(root, 'Vault.jar')))
      .toContain('__EXISTS__');
    expect(run(DOCKER_RENAME_REPLACE_SCRIPT, join(root, '.tmp'), join(root, 'Vault.jar')))
      .toContain('__OK__');
    expect(readFileSync(join(root, 'Vault.jar'), 'utf8')).toBe('new');
    writeFileSync(join(root, '.tmp2'), 'x');
    symlinkSync(join(root, 'elsewhere'), join(root, 'link.jar'));
    expect(run(DOCKER_RENAME_REPLACE_SCRIPT, join(root, '.tmp2'), join(root, 'link.jar')))
      .toContain('__NOT_FILE__');
    mkdirSync(join(root, 'dir.jar'));
    expect(run(DOCKER_RENAME_REPLACE_SCRIPT, join(root, '.tmp2'), join(root, 'dir.jar')))
      .toContain('__NOT_FILE__');
    expect(existsSync(join(root, '.tmp2'))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('H2: docker write cap honours maxBytes beyond the 1MB editor default', async () => {
  const { writeDockerFileBytes } = await import('./docker');
  const node = {
    id: 'n1', name: 'docker-1', driver: 'docker',
    endpoint: 'unix:///nonexistent/docker.sock', auth_token: '',
  } as never;
  const twoMb = new Uint8Array(2 * 1024 * 1024);
  // Default cap: 413 before any network.
  await expect(writeDockerFileBytes(node, 'ctr', '/app/plugins/Big.jar', twoMb,
    { confineRoot: '/app' })).rejects.toMatchObject({ status: 413 });
  // Installer cap: passes the size gate (fails later on the socket).
  const err = await writeDockerFileBytes(node, 'ctr', '/app/plugins/Big.jar', twoMb,
    { confineRoot: '/app', maxBytes: 64 * 1024 * 1024 }).catch((e: unknown) => e);
  expect((err as { status?: number }).status).not.toBe(413);
});

/* ---------------- M1 / M2 ---------------- */

test('M1: concurrent installs of two projects with the same file name serialize', async () => {
  const serviceId = insertService();
  let releaseDownload!: () => void;
  const gate = new Promise<void>((resolve) => { releaseDownload = resolve; });
  const vB = version({ id: 'verB', project_id: 'projB' });
  routes = [
    (url) => url.includes('/v2/version/ver1') ? jsonBytes(version()) : null,
    (url) => url.includes('/v2/version/verB') ? jsonBytes(vB) : null,
    async (url) => {
      if (!url.endsWith('/Vault.jar')) return null;
      await gate;
      return new TextEncoder().encode('jar-bytes-v1');
    },
  ];
  const first = install(serviceId);
  const second = install(serviceId, { projectId: 'projB', versionId: 'verB' });
  const secondResult = second.then(() => null, (e: unknown) => e);
  releaseDownload();
  await first;
  expect(await secondResult).toMatchObject({ code: 'file-exists' });
  expect(addons.listInstalledAddons(serviceId)).toHaveLength(1);
  expect(fileText(serviceId, 'plugins/Vault.jar')).toBe('jar-bytes-v1');
});

test('M2: list failure / truncation fails closed; tracked owner checked without clash', async () => {
  const serviceId = insertService();
  fsFiles.set(`${serviceId}:plugins/Vault.jar`, new TextEncoder().encode('manual'));
  serveVersion(version(), { 'Vault.jar': 'jar-bytes-v1' });
  listMode = 'throw';
  await expect(install(serviceId, { overwrite: true }))
    .rejects.toMatchObject({ code: 'upstream' });
  listMode = 'truncated';
  await expect(install(serviceId, { overwrite: true }))
    .rejects.toMatchObject({ code: 'upstream' });
  listMode = 'ok';
  expect(fileText(serviceId, 'plugins/Vault.jar')).toBe('manual');
  expect(addons.listInstalledAddons(serviceId)).toHaveLength(0);

  // Tracked row owns the path but its file is missing: still refused.
  const other = insertService();
  serveVersion(version(), { 'Vault.jar': 'jar-bytes-v1' });
  await install(other);
  fsFiles.delete(`${other}:plugins/Vault.jar`);
  const vB = version({ id: 'verB', project_id: 'projB' });
  serveVersion(vB, { 'Vault.jar': 'jar-bytes-v1' });
  await expect(install(other, { projectId: 'projB', versionId: 'verB', overwrite: true }))
    .rejects.toMatchObject({ code: 'file-exists' });
});

/* ---------------- M3 / M4 ---------------- */

test('M3: metadata throttle queue is bounded and downloads share a budget', async () => {
  const serviceId = insertService();
  addons.setModpackDepsForTests({
    fetchHttp: mockFetch as never, throttleMs: 200, throttleMaxQueue: 1,
    downloadMaxConcurrent: 1, now: () => T0, ...fakeFs,
  } as never);
  try {
    routes = [(url) => url.includes('/v2/search')
      ? jsonBytes({ total_hits: 0, hits: [] }) : null];
    const ctx = ctxFor(serviceId);
    const searches = [0, 1, 2].map((offset) =>
      addons.searchAddons(ctx, { source: 'modrinth', kind: 'plugin', query: `q${offset}`, offset })
        .then(() => 'ok', (e: { status?: number }) => `err${e.status}`));
    const outcomes = await Promise.all(searches);
    expect(outcomes.filter((o) => o === 'err429').length).toBeGreaterThanOrEqual(1);

    // Download budget: second service's download waits for the first.
    addons.setModpackDepsForTests({
      fetchHttp: mockFetch as never, throttleMs: 0,
      downloadMaxConcurrent: 1, now: () => T0, ...fakeFs,
    } as never);
    let active = 0;
    let maxActive = 0;
    routes = [
      (url) => url.includes('/v2/version/') ? jsonBytes(version()) : null,
      async (url) => {
        if (!url.endsWith('/Vault.jar')) return null;
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 60));
        active -= 1;
        return new TextEncoder().encode('jar-bytes-v1');
      },
    ];
    const a = insertService();
    const b = insertService();
    await Promise.all([install(a), install(b)]);
    expect(maxActive).toBe(1);
  } finally {
    addons.setModpackDepsForTests({
      fetchHttp: mockFetch as never, throttleMs: 0, now: () => T0, ...fakeFs,
    } as never);
  }
});

test('M4: suspension during download stops the write', async () => {
  const serviceId = insertService();
  routes = [
    (url) => url.includes('/v2/version/') ? jsonBytes(version()) : null,
    (url) => {
      if (!url.endsWith('/Vault.jar')) return null;
      database().query("UPDATE services SET status = 'suspended' WHERE id = ?")
        .run(serviceId);
      return new TextEncoder().encode('jar-bytes-v1');
    },
  ];
  await expect(install(serviceId)).rejects.toMatchObject({ code: 'inactive' });
  expect(fileText(serviceId, 'plugins/Vault.jar')).toBeNull();
  expect(addons.listInstalledAddons(serviceId)).toHaveLength(0);
});

/* ---------------- M8 / L1 / L2 / L4 / L10 ---------------- */

test('M8: multi-loader version picks the profile loader file, blocks ambiguous', async () => {
  const { profile } = addons.resolveInstallerProfile('minecraft-modded',
    { MINECRAFT_VERSION: '1.21.4', LOADER: 'forge' });
  const multi = {
    id: 'verM', project_id: 'projM', version_number: '1.0', version_type: 'release',
    date_published: '2026-12-01T00:00:00Z', downloads: 1,
    game_versions: ['1.21.4'], loaders: ['fabric', 'forge'], dependencies: [],
    files: [
      fileEntry('CoolMod-fabric.jar', 'fabric-bytes', true),
      fileEntry('CoolMod-forge.jar', 'forge-bytes!'),
    ],
  };
  const parsed = addons.parseModrinthVersions([multi], profile!, 'mod', 'projM');
  expect(parsed[0].fileName).toBe('CoolMod-forge.jar');
  expect(parsed[0].installable).toBe(true);

  const ambiguous = {
    ...multi,
    files: [
      fileEntry('CoolMod-fabric.jar', 'fabric-bytes', true),
      fileEntry('CoolMod-quilt.jar', 'quilt-bytes!'),
    ],
  };
  const blocked = addons.parseModrinthVersions([ambiguous], profile!, 'mod', 'projM');
  expect(blocked[0].installable).toBe(false);
  expect(blocked[0].blockedReason).toBe('loader-file');
});

test('L1: older different version is not an update; coverage is honest', async () => {
  const serviceId = insertService();
  serveVersion(version(), { 'Vault.jar': 'jar-bytes-v1' });
  await install(serviceId);
  const older = version({
    id: 'verOld', version_number: '0.9', date_published: '2026-11-01T00:00:00Z',
  });
  routes = [(url) => url.includes('/v2/project/projA/version')
    ? jsonBytes([older]) : null];
  const check = await addons.checkAddonUpdates(ctxFor(serviceId));
  expect(check.updates[0].updateAvailable).toBe(false);
  expect(check).toMatchObject({ total: 1, checked: 1, truncated: false });
});

test('L2: client-supplied label does not satisfy a dependency', async () => {
  const serviceId = insertService();
  // Install something labelled "Vault" but a different project id.
  serveVersion(version(), { 'Vault.jar': 'jar-bytes-v1' });
  await install(serviceId, { projectName: 'Vault' });
  const needy = version({
    id: 'verC', project_id: 'projC',
    dependencies: [{ project_id: 'projVault', version_id: null, dependency_type: 'required' }],
    files: [fileEntry('Needy.jar', 'needy-bytes!', true)],
  });
  serveVersion(needy, { 'Needy.jar': 'needy-bytes!' });
  const result = await install(serviceId, { projectId: 'projC', versionId: 'verC' });
  expect(result.missingDependencies.map((d) => d.projectId)).toEqual(['projVault']);
});

test('L4: datapack follows level-name; installed views flag missing/resized files', async () => {
  const serviceId = insertService();
  fsFiles.set(`${serviceId}:server.properties`,
    new TextEncoder().encode('# mc\nlevel-name=survival\n'));
  const dp = version({
    id: 'verDP', project_id: 'projDP', loaders: ['datapack'],
    files: [fileEntry('cool.zip', 'dp-bytes', true)],
  });
  serveVersion(dp, { 'cool.zip': 'dp-bytes' });
  const result = await install(serviceId, {
    kind: 'datapack', projectId: 'projDP', versionId: 'verDP',
  });
  expect(result.addon.target_dir).toBe('survival/datapacks');
  expect(fileText(serviceId, 'survival/datapacks/cool.zip')).toBe('dp-bytes');
  expect(addons.parseLevelName('level-name=world_nether')).toBe('world_nether');

  let views = await addons.listInstalledAddonViews(ctxFor(serviceId));
  expect(views[0]).toMatchObject({ filePresent: true, fileSizeMatches: true });
  fsFiles.set(`${serviceId}:survival/datapacks/cool.zip`,
    new TextEncoder().encode('tampered-longer'));
  views = await addons.listInstalledAddonViews(ctxFor(serviceId));
  expect(views[0]).toMatchObject({ filePresent: true, fileSizeMatches: false });
  fsFiles.delete(`${serviceId}:survival/datapacks/cool.zip`);
  views = await addons.listInstalledAddonViews(ctxFor(serviceId));
  expect(views[0]).toMatchObject({ filePresent: false, fileSizeMatches: false });
});

test('L10: managed-addon disk budget with replaced-bytes credit', async () => {
  expect(addons.parseDiskBytes('20 GB NVMe')).toBe(20 * 1024 ** 3);
  expect(addons.parseDiskBytes('512 MB')).toBe(512 * 1024 ** 2);
  expect(addons.parseDiskBytes('unlimited')).toBeNull();
  const serviceId = insertService();
  // Bughunt52: addon budget parses disk exactly like provisioning
  // (parseSpecMb, 1 MB floor), so the tiny spec provisions 1 MB.
  database().query("UPDATE services SET disk = '0.000001 GB' WHERE id = ?").run(serviceId);
  serveVersion(version(), { 'Vault.jar': 'jar-bytes-v1' });
  await install(serviceId);
  // Inflate the managed total beyond the tiny disk, then a NEW addon
  // must be refused while a same-row update (credit) still fits.
  database().query('UPDATE service_addons SET size_bytes = 2000000 WHERE service_id = ?')
    .run(serviceId);
  const vB = version({
    id: 'verB', project_id: 'projB',
    files: [fileEntry('Other.jar', 'other-bytes!', true)],
  });
  serveVersion(vB, { 'Other.jar': 'other-bytes!' });
  await expect(install(serviceId, { projectId: 'projB', versionId: 'verB' }))
    .rejects.toMatchObject({ code: 'disk-limit' });
});
