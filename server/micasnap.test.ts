import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * .micasnap round-trip: export a seeded service through the real agent
 * archive code, import into a fresh service through the real agent
 * restore code, and verify files, manifest artifacts, secret absence,
 * tamper/traversal/oversize rejection, and the 7-day window lifecycle.
 */

const dbPath = join(tmpdir(), `micahost-snap-${crypto.randomUUID()}.sqlite`);
const backupDir = mkdtempSync(join(tmpdir(), 'micahost-snap-backups-'));
const workDir = mkdtempSync(join(tmpdir(), 'micahost-snap-work-'));
const originalEnv = { ...process.env };

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let snap: typeof import('./micasnap');
let format: typeof import('./micasnap-format');
let agent: typeof import('../agent/agent');
let accountId: number;
let otherAccountId: number;
let nodeId: string;

const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);
const DAY = 86_400_000;

/** containerId -> server directory on "the node". */
const serverDirs = new Map<string, string>();
let running = true;
const powerCalls: string[] = [];
const installedArtifacts: string[] = [];
const safetyPathsCalls: string[][] = [];

const sha256 = (data: string | Uint8Array) =>
  createHash('sha256').update(data).digest('hex');

function seedFiles(dir: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const target = join(dir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

function readTree(dir: string, rel: string): string | null {
  const target = join(dir, rel);
  return existsSync(target) ? readFileSync(target, 'utf8') : null;
}

function fakeDeps(): import('./micasnap').SnapDeps {
  return {
    archive: async (_node, containerId, paths) => {
      const result = agent.createBackupArchiveWithin(
        serverDirs.get(containerId)!, paths, {});
      return {
        stream: result.stream, included: result.included,
        skipped: result.skipped, entries: result.entries,
      };
    },
    restore: async (_node, containerId, paths, stream, _maxBytes, options) => {
      const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      const result = await agent.restoreBackupArchiveWithin(
        serverDirs.get(containerId)!, bytes, paths,
        { clearPaths: options?.clearPaths });
      return { files: result.files, dirs: result.dirs, bytes: result.bytes };
    },
    inspectRunning: async () => running,
    power: async (_node, containerId, action) => {
      powerCalls.push(`${containerId}:${action}`);
      running = action === 'start';
    },
    consoleCommand: async () => {},
    sleep: async () => {},
    safetyBackup: async (serviceId, ownerId, requestedPaths) => {
      safetyPathsCalls.push([...(requestedPaths ?? [])]);
      /* Real safety path needs the agent HTTP API; emulate the stored
         artifact with the same agent archive code + a backup row. */
      const backups = await import('./service-backups');
      const ctx = database().query<{ docker_container_id: string }, [string]>(
        'SELECT docker_container_id FROM services WHERE id = ?',
      ).get(serviceId)!;
      const paths = requestedPaths?.length ? requestedPaths
        : ['world', 'world_nether', 'world_the_end', 'plugins',
          'server.properties', 'bukkit.yml', 'spigot.yml', 'ops.json',
          'whitelist.json', 'banned-players.json', 'banned-ips.json',
          'usercache.json', 'config'];
      const archive = agent.createBackupArchiveWithin(
        serverDirs.get(ctx.docker_container_id)!, paths, {});
      const bytes = new Uint8Array(await new Response(archive.stream).arrayBuffer());
      const id = crypto.randomUUID();
      const dir = join(backupDir, serviceId);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${id}.tar.gz`), bytes);
      backups.ensureBackupSchema(database());
      database().query(`INSERT INTO service_backups
        (id, service_id, account_id, kind, status, size_bytes, sha256,
         paths_json, included_json, skipped_json, entries, created_at, completed_at)
        VALUES (?, ?, ?, 'pre-restore', 'ready', ?, ?, ?, ?, '[]', ?, ?, ?)`)
        .run(id, serviceId, ownerId, bytes.length, sha256(bytes),
          JSON.stringify(paths), JSON.stringify(archive.included),
          archive.entries, T0, T0);
      return backups.listServiceBackups(serviceId).find((b) => b.id === id)!;
    },
    installAddon: async (ctx, artifact) => {
      installedArtifacts.push(`${artifact.projectId}@${artifact.versionId}`);
      const dir = serverDirs.get(ctx.containerId!)!;
      seedFiles(dir, {
        [`${artifact.targetDir}/${artifact.fileName}`]: `jar-bytes-${artifact.projectId}`,
      });
      const id = crypto.randomUUID();
      database().query(`INSERT INTO service_addons
        (id, service_id, source, kind, project_id, project_slug, project_name,
         version_id, version_name, file_name, target_dir, sha256, size_bytes,
         installed_by, installed_at, updated_at)
        VALUES (?, ?, 'modrinth', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, ctx.serviceId, artifact.kind, artifact.projectId,
          artifact.projectSlug, artifact.projectName, artifact.versionId,
          artifact.versionName, artifact.fileName, artifact.targetDir,
          artifact.sha256, artifact.sizeBytes, ctx.accountId, T0, T0);
      const row = database().query<import('./modpack-installer').InstalledAddon, [string]>(
        'SELECT * FROM service_addons WHERE id = ?').get(id)!;
      return { addon: row };
    },
    installModpack: async () => { throw new Error('no modpack in this test'); },
  };
}

function insertService(opts: {
  status?: string; expiresAt?: number; account?: number; statusNote?: string;
  files?: Record<string, string>; linked?: boolean; productId?: string;
} = {}) {
  const db = database();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  const containerId = `ctr-${serviceId.slice(0, 8)}`;
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, 'Minecraft Paper', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', 1, 72000, 72000, 'active', ?)`)
    .run(orderId, opts.account ?? accountId, opts.productId ?? 'snap-test-product', T0);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, status_note, created_at, expires_at, docker_container_id, infra_node_id, ip_address)
    VALUES (?, ?, ?, 'Minecraft Paper', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', ?, ?, ?, ?, ?, ?, '127.0.0.1')`)
    .run(serviceId, orderId, opts.account ?? accountId,
      opts.status ?? 'active', opts.statusNote ?? null, T0,
      opts.expiresAt ?? T0 + 30 * DAY,
      opts.linked === false ? null : containerId,
      opts.linked === false ? null : nodeId);
  const dir = join(workDir, containerId);
  mkdirSync(dir, { recursive: true });
  serverDirs.set(containerId, dir);
  if (opts.files) seedFiles(dir, opts.files);
  return { serviceId, containerId, dir };
}

const SOURCE_FILES: Record<string, string> = {
  'world/level.dat': 'level-data-v1',
  'world/region/r.0.0.mca': 'region-bytes',
  'world_nether/DIM-1/data.dat': 'nether-data',
  'plugins/Essentials/config.yml': 'essentials-config',
  'plugins/Essentials.jar': 'jar-bytes-essentials',
  'plugins/Unmanaged.jar': 'unmanaged-jar',
  'plugins/forwarding.secret': 'super-secret-value',
  '.env': 'TOKEN=do-not-leak',
  'server.properties': 'level-name=world\nmotd=hello\n',
  'ops.json': '[{"name":"owner"}]',
  'paper-global.yml': 'proxies:\n  velocity:\n    secret: velocity-secret\n',
};

function seedAddonRow(serviceId: string) {
  const installer = database();
  installer.run(`CREATE TABLE IF NOT EXISTS service_addons (
    id TEXT PRIMARY KEY, service_id TEXT NOT NULL, source TEXT NOT NULL,
    kind TEXT NOT NULL, project_id TEXT NOT NULL, project_slug TEXT NOT NULL DEFAULT '',
    project_name TEXT NOT NULL DEFAULT '', version_id TEXT NOT NULL,
    version_name TEXT NOT NULL DEFAULT '', version_published_at INTEGER,
    file_name TEXT NOT NULL, target_dir TEXT NOT NULL, sha256 TEXT NOT NULL,
    size_bytes INTEGER NOT NULL DEFAULT 0, installed_by INTEGER,
    installed_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    last_checked_at INTEGER, icon_url TEXT, color INTEGER,
    artwork_checked_at INTEGER)`);
  installer.query(`INSERT INTO service_addons
    (id, service_id, source, kind, project_id, project_slug, project_name,
     version_id, version_name, file_name, target_dir, sha256, size_bytes,
     installed_by, installed_at, updated_at)
    VALUES (?, ?, 'modrinth', 'plugin', 'essentialsx', 'essentialsx',
     'EssentialsX', 'v2210', '2.21.0', 'Essentials.jar', 'plugins', ?, ?, ?, ?, ?)`)
    .run(crypto.randomUUID(), serviceId, sha256('jar-bytes-essentials'),
      'jar-bytes-essentials'.length, accountId, T0, T0);
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  process.env.MICAHOST_BACKUP_DIR = backupDir;
  delete process.env.MICAHOST_SNAP_MAX_BYTES;
  delete process.env.MICAHOST_SNAP_WINDOW_DELETE;
  ({ database, closeDatabase } = await import('./accounts'));
  snap = await import('./micasnap');
  format = await import('./micasnap-format');
  agent = await import('../agent/agent');
  const db = database();
  accountId = Number(db.query("INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', 'customer')")
    .run('snap-owner@example.test').lastInsertRowid);
  otherAccountId = Number(db.query("INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', 'customer')")
    .run('snap-other@example.test').lastInsertRowid);
  nodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, enabled, created_at, updated_at)
    VALUES (?, 'agent-1', 'mica-agent', 'http://127.0.0.1:9710', 'x', 1, ?, ?)`)
    .run(nodeId, T0, T0);
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, ptero_backups, provision_config, enabled, is_template, updated_at)
    VALUES ('snap-test-product', 'hosting', 'game', 'Minecraft Paper', '2 vCPU', '4 GB', '20 GB', 'game', 72000, '[]', 2, ?, 1, 0, ?)`)
    .run(JSON.stringify({
      eggId: 'minecraft-paper',
      environmentJson: JSON.stringify({ MINECRAFT_VERSION: '1.21.4' }),
    }), T0);
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  rmSync(backupDir, { recursive: true, force: true });
  rmSync(workDir, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

test('export -> import round-trip: files identical, artifacts resolved, secrets absent', async () => {
  const source = insertService({ files: SOURCE_FILES });
  seedAddonRow(source.serviceId);
  running = true;
  const exported = await snap.exportSnapshot(source.serviceId, {
    accountId, now: T0, deps: fakeDeps(),
  });
  expect(exported.fileName).toEndWith('.micasnap');
  const raw = readFileSync(exported.filePath);
  expect(raw.subarray(0, 8).toString('ascii')).toBe('MICASNAP');
  expect(raw.includes('super-secret-value')).toBe(false);
  expect(raw.includes('do-not-leak')).toBe(false);
  expect(raw.includes('velocity-secret')).toBe(false);
  expect(raw.includes('jar-bytes-essentials')).toBe(false);
  expect(raw.includes('unmanaged-jar')).toBe(false);

  const manifest = exported.manifest;
  expect(manifest.egg.id).toBe('minecraft-paper');
  expect(manifest.game).toEqual({ version: '1.21.4', loader: 'paper' });
  expect(manifest.worldIncluded).toBe(true);
  expect(manifest.artifacts).toHaveLength(1);
  expect(manifest.artifacts[0].projectId).toBe('essentialsx');
  expect(manifest.artifacts[0].sha256).toBe(sha256('jar-bytes-essentials'));
  expect(manifest.excluded.unmanagedJars).toContain('Unmanaged.jar');
  expect(manifest.excluded.secretFiles).toBeGreaterThanOrEqual(1);
  // Bughunt48: version identity lives in manifest.game, not in the
  // portable variables (import must never apply it as an override).
  expect(manifest.variables.MINECRAFT_VERSION).toBeUndefined();
  const level = manifest.files.find((f) => f.path === 'world/level.dat');
  expect(level?.sha256).toBe(sha256('level-data-v1'));

  const target = insertService({
    files: { 'world/level.dat': 'old-level', 'plugins/Stale.jar': 'stale' },
  });
  running = true;
  powerCalls.length = 0;
  installedArtifacts.length = 0;
  const imported = await snap.importSnapshot(target.serviceId, exported.filePath, {
    accountId, actorId: accountId, now: T0, deps: fakeDeps(),
  });
  expect(imported.artifactsInstalled).toBe(1);
  expect(installedArtifacts).toEqual(['essentialsx@v2210']);
  expect(imported.wasRunning).toBe(true);
  expect(powerCalls).toContain(`${target.containerId}:stop`);
  expect(readTree(target.dir, 'world/level.dat')).toBe('level-data-v1');
  expect(readTree(target.dir, 'world/region/r.0.0.mca')).toBe('region-bytes');
  expect(readTree(target.dir, 'world_nether/DIM-1/data.dat')).toBe('nether-data');
  expect(readTree(target.dir, 'plugins/Essentials/config.yml')).toBe('essentials-config');
  expect(readTree(target.dir, 'plugins/Essentials.jar')).toBe('jar-bytes-essentialsx');
  expect(readTree(target.dir, 'server.properties')).toContain('motd=hello');
  expect(readTree(target.dir, 'ops.json')).toContain('owner');
  /* Secrets and unmanaged/stale jars never come back. */
  expect(readTree(target.dir, 'plugins/forwarding.secret')).toBeNull();
  expect(readTree(target.dir, '.env')).toBeNull();
  expect(readTree(target.dir, 'plugins/Unmanaged.jar')).toBeNull();
  expect(readTree(target.dir, 'plugins/Stale.jar')).toBeNull();
  expect(imported.preImportBackupId).toBeTruthy();
  rmSync(exported.filePath, { force: true });
});

test('export works while suspended inside the window, not after it', async () => {
  const svc = insertService({
    status: 'suspended',
    statusNote: 'Tự động tạm ngưng do quá hạn gia hạn',
    expiresAt: T0 - 2 * DAY,
    files: { 'world/level.dat': 'suspended-level' },
  });
  const status = snap.getSnapshotStatus(svc.serviceId, T0)!;
  expect(status.window.state).toBe('download');
  expect(status.window.daysLeft).toBe(5);
  expect(status.canExport).toBe(true);
  expect(status.canImport).toBe(false);
  const exported = await snap.exportSnapshot(svc.serviceId, {
    accountId, now: T0, deps: fakeDeps(),
  });
  expect(exported.sizeBytes).toBeGreaterThan(0);
  rmSync(exported.filePath, { force: true });

  const after = T0 + 6 * DAY;
  expect(snap.getSnapshotStatus(svc.serviceId, after)!.window.state).toBe('closed');
  await expect(snap.exportSnapshot(svc.serviceId, {
    accountId, now: after, deps: fakeDeps(),
  })).rejects.toThrow(/hết 7 ngày/);
});

test('export/import are owner-only', async () => {
  const svc = insertService({ files: { 'world/level.dat': 'x' } });
  await expect(snap.exportSnapshot(svc.serviceId, {
    accountId: otherAccountId, now: T0, deps: fakeDeps(),
  })).rejects.toThrow(/tài khoản khác/);
});

test('tampered, traversal and oversize snapshots are rejected untouched', async () => {
  const source = insertService({ files: SOURCE_FILES });
  seedAddonRow(source.serviceId);
  const exported = await snap.exportSnapshot(source.serviceId, {
    accountId, now: T0, deps: fakeDeps(),
  });
  const target = insertService({ files: { 'world/level.dat': 'keep-me' } });

  /* Tamper: flip a payload byte. */
  const tamperedPath = join(workDir, 'tampered.micasnap');
  const bytes = Buffer.from(readFileSync(exported.filePath));
  bytes[bytes.length - 40] ^= 0xff;
  writeFileSync(tamperedPath, bytes);
  await expect(snap.importSnapshot(target.serviceId, tamperedPath, {
    accountId, now: T0, deps: fakeDeps(),
  })).rejects.toThrow(/checksum/);
  expect(readTree(target.dir, 'world/level.dat')).toBe('keep-me');

  /* Traversal: hand-build a payload with ../ entry + matching manifest. */
  const evilDir = join(workDir, 'evil-src');
  seedFiles(evilDir, { 'world/level.dat': 'evil' });
  const evilArchive = agent.createBackupArchiveWithin(evilDir, ['world'], {});
  const evilRaw = join(workDir, 'evil-raw.tar.gz');
  writeFileSync(evilRaw, new Uint8Array(
    await new Response(evilArchive.stream).arrayBuffer()));
  const caps = { ...format.DEFAULT_SNAP_CAPS };
  const filtered = await format.filterTarGz(
    evilRaw, join(workDir, 'evil-payload.tar.gz'), () => true, caps);
  const evilManifest = {
    format: 'micasnap' as const, version: 1 as const,
    createdAt: new Date(T0).toISOString(),
    egg: { id: 'minecraft-paper', category: 'minecraft' },
    game: { version: '1.21.4', loader: 'paper' },
    variables: {}, paths: ['../outside'], includedPaths: [],
    worldIncluded: false,
    files: filtered.entries.map(({ mtimeMs: _m, ...e }) => e),
    artifacts: [], modpack: null,
    excluded: { secretFiles: 0, redactedFiles: 0, unmanagedJars: [] },
    payload: {
      codec: 'tar+gzip' as const, entries: filtered.entries.length,
      totalBytes: filtered.totalBytes,
    },
    service: { panelType: 'game', productName: 'Minecraft Paper' },
  };
  const evilSnap = join(workDir, 'evil.micasnap');
  await format.buildSnapFile(
    join(workDir, 'evil-payload.tar.gz'), evilManifest, evilSnap, caps);
  await expect(snap.importSnapshot(target.serviceId, evilSnap, {
    accountId, now: T0, deps: fakeDeps(),
  })).rejects.toThrow(/không hợp lệ|không an toàn/);
  expect(readTree(target.dir, 'world/level.dat')).toBe('keep-me');

  /* Oversize: cap below the file size. */
  process.env.MICAHOST_SNAP_MAX_BYTES = String(1024 * 1024);
  try {
    const bigPath = join(workDir, 'big.micasnap');
    writeFileSync(bigPath, Buffer.alloc(2 * 1024 * 1024, 1));
    await expect(snap.importSnapshot(target.serviceId, bigPath, {
      accountId, now: T0, deps: fakeDeps(),
    })).rejects.toThrow(/giới hạn dung lượng/);
  } finally {
    delete process.env.MICAHOST_SNAP_MAX_BYTES;
  }
  expect(readTree(target.dir, 'world/level.dat')).toBe('keep-me');
  rmSync(exported.filePath, { force: true });
});

test('payload jar in a hand-built snapshot is rejected', async () => {
  const srcDir = join(workDir, 'jar-src');
  seedFiles(srcDir, {
    'world/level.dat': 'x', 'plugins/Evil.jar': 'evil-jar',
  });
  const archive = agent.createBackupArchiveWithin(srcDir, ['world', 'plugins'], {});
  const rawPath = join(workDir, 'jar-raw.tar.gz');
  writeFileSync(rawPath, new Uint8Array(
    await new Response(archive.stream).arrayBuffer()));
  const caps = { ...format.DEFAULT_SNAP_CAPS };
  const payloadPath = join(workDir, 'jar-payload.tar.gz');
  const filtered = await format.filterTarGz(rawPath, payloadPath, () => true, caps);
  const snapPath = join(workDir, 'jar.micasnap');
  await format.buildSnapFile(payloadPath, {
    format: 'micasnap', version: 1,
    createdAt: new Date(T0).toISOString(),
    egg: { id: 'minecraft-paper', category: 'minecraft' },
    game: { version: '1.21.4', loader: 'paper' },
    variables: {}, paths: ['world', 'plugins'],
    includedPaths: ['world', 'plugins'], worldIncluded: true,
    files: filtered.entries.map(({ mtimeMs: _m, ...e }) => e),
    artifacts: [], modpack: null,
    excluded: { secretFiles: 0, redactedFiles: 0, unmanagedJars: [] },
    payload: {
      codec: 'tar+gzip', entries: filtered.entries.length,
      totalBytes: filtered.totalBytes,
    },
    service: { panelType: 'game', productName: 'Minecraft Paper' },
  }, snapPath, caps);
  const target = insertService({ files: { 'world/level.dat': 'keep-me' } });
  await expect(snap.importSnapshot(target.serviceId, snapPath, {
    accountId, now: T0, deps: fakeDeps(),
  })).rejects.toThrow(/jar/);
  expect(readTree(target.dir, 'world/level.dat')).toBe('keep-me');
  expect(readTree(target.dir, 'plugins/Evil.jar')).toBeNull();
});

test('old snap: server-port của allocation cũ không ghi đè port đích, spark tmp bị loại', async () => {
  /* Hand-built pre-fix snapshot: payload server.properties still
     carries the source allocation (28015) and spark profiler tmp
     files ride along. Import must keep the TARGET port, drop the
     tmp files, and leave world/config intact — not refuse the file. */
  const srcDir = join(workDir, 'old-snap-src');
  seedFiles(srcDir, {
    'world/level.dat': 'old-snap-level',
    'server.properties':
      'level-name=world\nmotd=from-old-snap\nserver-port=28015\n'
      + 'server-ip=10.0.0.9\nquery.port=28017\nrcon.port=28018\n'
      + 'rcon.password=old-secret\nmax-players=40\n',
    'plugins/spark/config.json': '{"enabled":true}',
    'plugins/spark/tmp/profile.tmp': 'spark-scratch',
    'plugins/spark/tmp/nested/data.bin': 'spark-scratch-2',
    'config/spark/tmp/heap.tmp': 'spark-scratch-3',
  });
  const paths = ['world', 'plugins', 'config', 'server.properties'];
  const archive = agent.createBackupArchiveWithin(srcDir, paths, {});
  const rawPath = join(workDir, 'old-snap-raw.tar.gz');
  writeFileSync(rawPath, new Uint8Array(
    await new Response(archive.stream).arrayBuffer()));
  const caps = { ...format.DEFAULT_SNAP_CAPS };
  const payloadPath = join(workDir, 'old-snap-payload.tar.gz');
  const filtered = await format.filterTarGz(rawPath, payloadPath, () => true, caps);
  expect(filtered.entries.some((e) => e.path.includes('spark/tmp'))).toBe(true);
  const snapPath = join(workDir, 'old-snap.micasnap');
  await format.buildSnapFile(payloadPath, {
    format: 'micasnap', version: 1,
    createdAt: new Date(T0).toISOString(),
    egg: { id: 'minecraft-paper', category: 'minecraft' },
    game: { version: '1.21.4', loader: 'paper' },
    variables: {}, paths,
    includedPaths: paths, worldIncluded: true,
    files: filtered.entries.map(({ mtimeMs: _m, ...e }) => e),
    artifacts: [], modpack: null,
    excluded: { secretFiles: 0, redactedFiles: 0, unmanagedJars: [] },
    payload: {
      codec: 'tar+gzip', entries: filtered.entries.length,
      totalBytes: filtered.totalBytes,
    },
    service: { panelType: 'game', productName: 'Minecraft Paper' },
  }, snapPath, caps);

  /* Target allocation listens on 25566 (admin cfg.port), not the
     egg default and not the snap's 28015. */
  database().query(`INSERT OR IGNORE INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, ptero_backups, provision_config, enabled, is_template, updated_at)
    VALUES ('snap-test-product-25566', 'hosting', 'game', 'Minecraft Paper', '2 vCPU', '4 GB', '20 GB', 'game', 72000, '[]', 2, ?, 1, 0, ?)`)
    .run(JSON.stringify({
      eggId: 'minecraft-paper', port: 25566,
      environmentJson: JSON.stringify({ MINECRAFT_VERSION: '1.21.4' }),
    }), T0);
  const target = insertService({
    productId: 'snap-test-product-25566',
    files: {
      'world/level.dat': 'target-level',
      'server.properties': 'level-name=world\nserver-port=25566\n',
    },
  });
  running = false;
  await snap.importSnapshot(target.serviceId, snapPath, {
    accountId, actorId: accountId, now: T0, deps: fakeDeps(),
  });
  const props = readTree(target.dir, 'server.properties')!;
  expect(props).toContain('server-port=25566');
  expect(props).not.toContain('28015');
  expect(props).not.toContain('server-ip');
  expect(props).not.toContain('query.port');
  expect(props).not.toContain('rcon.port');
  expect(props).toContain('motd=from-old-snap');
  expect(props).toContain('max-players=40');
  expect(readTree(target.dir, 'world/level.dat')).toBe('old-snap-level');
  expect(readTree(target.dir, 'plugins/spark/config.json')).toBe('{"enabled":true}');
  expect(readTree(target.dir, 'plugins/spark/tmp/profile.tmp')).toBeNull();
  expect(readTree(target.dir, 'plugins/spark/tmp/nested/data.bin')).toBeNull();
  expect(readTree(target.dir, 'config/spark/tmp/heap.tmp')).toBeNull();
});

test('export strips allocation keys and spark tmp from the payload', async () => {
  const source = insertService({
    files: {
      'world/level.dat': 'export-level',
      'server.properties':
        'level-name=world\nmotd=export-me\nserver-port=28015\nquery.port=28017\n',
      'plugins/spark/config.json': '{"enabled":true}',
      'plugins/spark/tmp/profile.tmp': 'spark-scratch',
    },
  });
  running = false;
  const exported = await snap.exportSnapshot(source.serviceId, {
    accountId, now: T0, deps: fakeDeps(),
  });
  expect(exported.manifest.files.some((f) => f.path.includes('spark/tmp')))
    .toBe(false);
  expect(exported.manifest.files.some(
    (f) => f.path === 'plugins/spark/config.json')).toBe(true);
  const target = insertService({
    files: { 'server.properties': 'level-name=world\nserver-port=25565\n' },
  });
  await snap.importSnapshot(target.serviceId, exported.filePath, {
    accountId, actorId: accountId, now: T0, deps: fakeDeps(),
  });
  const props = readTree(target.dir, 'server.properties')!;
  /* Egg-default target port is re-derived on import even though the
     exported file carried no server-port at all. */
  expect(props).toContain('server-port=25565');
  expect(props).not.toContain('28015');
  expect(props).toContain('motd=export-me');
  expect(readTree(target.dir, 'plugins/spark/tmp/profile.tmp')).toBeNull();
  rmSync(exported.filePath, { force: true });
});

test('artifact failure after write rolls back to the safety backup', async () => {
  const source = insertService({ files: SOURCE_FILES });
  seedAddonRow(source.serviceId);
  const exported = await snap.exportSnapshot(source.serviceId, {
    accountId, now: T0, deps: fakeDeps(),
  });
  const target = insertService({
    files: { 'world/level.dat': 'before-import', 'plugins/Old.jar': 'old' },
  });
  const deps = fakeDeps();
  deps.installAddon = async () => { throw new Error('modrinth down'); };
  await expect(snap.importSnapshot(target.serviceId, exported.filePath, {
    accountId, now: T0, deps,
  })).rejects.toThrow(/đã được khôi phục/);
  expect(readTree(target.dir, 'world/level.dat')).toBe('before-import');
  /* world_nether was absent before the import (not in the safety
     archive) but created by it — rollback must remove it again
     without tripping the agent coverage guard (đợt 20). */
  expect(readTree(target.dir, 'world_nether/DIM-1/data.dat')).toBeNull();
  expect(readTree(target.dir, 'plugins/Old.jar')).toBe('old');
  rmSync(exported.filePath, { force: true });
});

test('window scheduler terminates only expiry-suspended past deadline', () => {
  const past = insertService({
    status: 'suspended',
    statusNote: 'Tự động tạm ngưng do quá hạn gia hạn',
    expiresAt: T0 - 8 * DAY,
  });
  const inside = insertService({
    status: 'suspended',
    statusNote: 'Tự động tạm ngưng do quá hạn gia hạn',
    expiresAt: T0 - 3 * DAY,
  });
  const abuse = insertService({
    status: 'suspended',
    statusNote: 'Tạm ngưng do vi phạm chính sách',
    expiresAt: T0 - 30 * DAY,
  });
  const paid = insertService({ status: 'active', expiresAt: T0 + 10 * DAY });
  const result = snap.runSnapshotWindowTick(T0);
  expect(result.terminated).toBe(1);
  const statusOf = (id: string) => database().query<{ status: string }, [string]>(
    'SELECT status FROM services WHERE id = ?').get(id)!.status;
  expect(statusOf(past.serviceId)).toBe('terminated');
  expect(statusOf(inside.serviceId)).toBe('suspended');
  expect(statusOf(abuse.serviceId)).toBe('suspended');
  expect(statusOf(paid.serviceId)).toBe('active');
  /* Kill switch: no deletion when disabled. */
  process.env.MICAHOST_SNAP_WINDOW_DELETE = '0';
  try {
    expect(snap.runSnapshotWindowTick(T0 + 30 * DAY).terminated).toBe(0);
    expect(statusOf(inside.serviceId)).toBe('suspended');
  } finally {
    delete process.env.MICAHOST_SNAP_WINDOW_DELETE;
  }
});

/* --- Bughunt 17 service-level cases --- */

test('H3 export redacts config secrets and drops secret-segment files', async () => {
  const source = insertService({
    files: {
      'world/level.dat': 'level',
      'server.properties': 'motd=hi\nrcon.password=rcon-secret-value\n',
      'plugins/DiscordSRV/config.yml': 'BotToken: discord-secret-value\n',
      'plugins/DiscordSRV/secrets/db.txt': 'segment-secret-value',
      'config/id_ed25519': 'private-key-value',
      'config/.npmrc': '//registry/:_authToken=npm-secret-value',
    },
  });
  const exported = await snap.exportSnapshot(source.serviceId, {
    accountId, now: T0, deps: fakeDeps(),
  });
  const parsed = await format.parseSnapFile(
    exported.filePath, format.DEFAULT_SNAP_CAPS);
  const payloadPath = join(workDir, 'h3-payload.tar.gz');
  await format.extractSnapPayload(exported.filePath, parsed, payloadPath);
  const { gunzipSync } = await import('node:zlib');
  const text = gunzipSync(readFileSync(payloadPath)).toString('utf8');
  for (const secret of [
    'rcon-secret-value', 'discord-secret-value', 'segment-secret-value',
    'private-key-value', 'npm-secret-value',
  ]) {
    expect(text).not.toContain(secret);
  }
  expect(text).toContain('motd=hi');
  expect(exported.manifest.excluded.redactedFiles).toBeGreaterThanOrEqual(2);
  expect(exported.manifest.files.some(
    (f) => f.path.includes('secrets/'))).toBe(false);
  rmSync(exported.filePath, { force: true });
});

test('M1 inspect failure aborts import before any write', async () => {
  const source = insertService({ files: SOURCE_FILES });
  seedAddonRow(source.serviceId);
  const exported = await snap.exportSnapshot(source.serviceId, {
    accountId, now: T0, deps: fakeDeps(),
  });
  const target = insertService({ files: { 'world/level.dat': 'keep-me' } });
  const deps = fakeDeps();
  deps.inspectRunning = async () => { throw new Error('agent unreachable'); };
  // Bughunt33: raw agent errors stay in logs; customer copy is plain.
  await expect(snap.importSnapshot(target.serviceId, exported.filePath, {
    accountId, now: T0, deps,
  })).rejects.toThrow(/Nhập bản chụp thất bại\. Dữ liệu không đổi/);
  expect(readTree(target.dir, 'world/level.dat')).toBe('keep-me');
  rmSync(exported.filePath, { force: true });
});

test('M2 rollback resurrects modpack row, pack files and addon rows', async () => {
  const source = insertService({ files: SOURCE_FILES });
  seedAddonRow(source.serviceId);
  const exported = await snap.exportSnapshot(source.serviceId, {
    accountId, now: T0, deps: fakeDeps(),
  });
  const target = insertService({
    files: { 'world/level.dat': 'before-import', 'plugins/Old.jar': 'old' },
  });
  seedAddonRow(target.serviceId);
  const installer = await import('./modpack-installer');
  installer.getInstalledModpack(target.serviceId); // ensure tables
  const packId = crypto.randomUUID();
  database().query(`INSERT INTO service_modpacks
    (id, service_id, source, project_id, project_slug, project_name,
     version_id, version_name, pack_file_name, pack_sha256, mc_version,
     loader, loader_version, file_count, total_bytes, prev_snapshot_files,
     installed_by, installed_at, updated_at)
    VALUES (?, ?, 'modrinth', 'packproj', 'pack', 'Pack', 'packv1', '1.0',
     'pack.mrpack', ?, '1.21.4', 'paper', '', 1, 10, '[]', ?, ?, ?)`)
    .run(packId, target.serviceId, sha256('pack'), accountId, T0, T0);
  database().query(`INSERT INTO service_modpack_files
    (modpack_id, service_id, rel_path, origin, sha256, size_bytes)
    VALUES (?, ?, 'plugins/Old.jar', 'index', ?, 3)`)
    .run(packId, target.serviceId, sha256('old'));
  const deps = fakeDeps();
  deps.installAddon = async () => { throw new Error('modrinth down'); };
  await expect(snap.importSnapshot(target.serviceId, exported.filePath, {
    accountId, now: T0, deps,
  })).rejects.toThrow(/đã được khôi phục/);
  expect(readTree(target.dir, 'world/level.dat')).toBe('before-import');
  const pack = installer.getInstalledModpack(target.serviceId);
  expect(pack?.id).toBe(packId);
  expect(installer.listModpackFiles(target.serviceId)).toHaveLength(1);
  expect(installer.listInstalledAddons(target.serviceId)).toHaveLength(1);
  rmSync(exported.filePath, { force: true });
});

test('M3 artifact size mismatch fails import and rolls back', async () => {
  const source = insertService({ files: SOURCE_FILES });
  seedAddonRow(source.serviceId);
  const exported = await snap.exportSnapshot(source.serviceId, {
    accountId, now: T0, deps: fakeDeps(),
  });
  const target = insertService({ files: { 'world/level.dat': 'before-import' } });
  const deps = fakeDeps();
  const realInstall = deps.installAddon;
  deps.installAddon = async (ctx, artifact, actorId) => {
    const result = await realInstall(ctx, artifact, actorId);
    return { addon: { ...result.addon, size_bytes: artifact.sizeBytes + 1 } };
  };
  await expect(snap.importSnapshot(target.serviceId, exported.filePath, {
    accountId, now: T0, deps,
  })).rejects.toThrow(/đã được khôi phục/);
  expect(readTree(target.dir, 'world/level.dat')).toBe('before-import');
  rmSync(exported.filePath, { force: true });
});

/* ------------------------------------------------------------------ */
/* Re-rent flow: upload during provisioning, queue, auto-import       */
/* ------------------------------------------------------------------ */

async function exportFixture(files: Record<string, string> = SOURCE_FILES) {
  const source = insertService({ files });
  seedAddonRow(source.serviceId);
  return snap.exportSnapshot(source.serviceId, {
    accountId, now: T0, deps: fakeDeps(),
  });
}

function setServiceState(
  serviceId: string, status: string,
  containerId: string | null, node: string | null,
) {
  database().query(
    `UPDATE services SET status = ?, docker_container_id = ?,
     infra_node_id = ? WHERE id = ?`,
  ).run(status, containerId, node, serviceId);
}

test('re-rent: preview during provisioning, queue, auto-import when ready', async () => {
  const exported = await exportFixture();
  const target = insertService({
    status: 'provisioning', linked: false,
    files: { 'world/level.dat': 'fresh-world' },
  });
  const status = snap.getSnapshotStatus(target.serviceId, T0)!;
  expect(status.canImport).toBe(false);
  expect(status.canQueueImport).toBe(true);
  expect(status.pendingImport).toBeNull();

  const preview = await snap.previewSnapshotImport(
    target.serviceId, exported.filePath, { accountId, now: T0 });
  expect(preview.ready).toBe(false);
  expect(preview.summary.eggId).toBe('minecraft-paper');
  expect(preview.summary.game).toEqual({ version: '1.21.4', loader: 'paper' });
  expect(preview.summary.worldIncluded).toBe(true);
  expect(preview.summary.fileCount).toBeGreaterThan(0);
  expect(preview.summary.artifacts).toHaveLength(1);
  expect(preview.summary.artifacts[0].name).toBe('EssentialsX');
  expect(preview.summary.unmanagedJars).toContain('Unmanaged.jar');

  /* Copy: submit consumes (moves) the uploaded file. */
  const uploadPath = join(workDir, 'rerent-upload.micasnap');
  writeFileSync(uploadPath, readFileSync(exported.filePath));
  const submitted = await snap.submitSnapshotImport(
    target.serviceId, uploadPath,
    { accountId, fileName: 'old-server.micasnap', now: T0, deps: fakeDeps() });
  expect(submitted.state).toBe('queued');
  if (submitted.state !== 'queued') throw new Error('expected queued');
  expect(submitted.consumedFile).toBe(true);
  expect(existsSync(uploadPath)).toBe(false);
  expect(submitted.pending.status).toBe('queued');
  expect(submitted.pending.fileName).toBe('old-server.micasnap');
  expect(submitted.pending.expiresAt).toBeGreaterThan(T0);
  expect(snap.getSnapshotStatus(target.serviceId, T0)!.pendingImport?.status)
    .toBe('queued');

  /* Runner while still provisioning: waits, target untouched. */
  running = true;
  installedArtifacts.length = 0;
  const waiting = await snap.runPendingSnapshotImports(T0 + 60_000, fakeDeps());
  expect(waiting.ran).toBe(0);
  expect(readTree(target.dir, 'world/level.dat')).toBe('fresh-world');
  expect(snap.getPendingSnapshotImport(target.serviceId, T0)?.status)
    .toBe('queued');

  /* Provisioning finishes: runner imports exactly once. */
  setServiceState(target.serviceId, 'active', target.containerId, nodeId);
  const ran = await snap.runPendingSnapshotImports(T0 + 120_000, fakeDeps());
  expect(ran).toEqual({ ran: 1, done: 1, failed: 0, expired: 0, requeued: 0 });
  expect(readTree(target.dir, 'world/level.dat')).toBe('level-data-v1');
  expect(installedArtifacts).toEqual(['essentialsx@v2210']);
  const done = snap.getPendingSnapshotImport(target.serviceId, T0 + 120_000)!;
  expect(done.status).toBe('done');
  expect(done.preImportBackupId).toBeTruthy();

  /* Second pass: nothing left to run (no double-run). */
  const again = await snap.runPendingSnapshotImports(T0 + 180_000, fakeDeps());
  expect(again.ran).toBe(0);
  expect(installedArtifacts).toEqual(['essentialsx@v2210']);
  rmSync(exported.filePath, { force: true });
});

test('re-rent: double submit same file is idempotent, different file conflicts', async () => {
  const exported = await exportFixture();
  const other = await exportFixture({ ...SOURCE_FILES, 'world/level.dat': 'level-data-v2' });
  const target = insertService({ status: 'pending', linked: false });
  const first = join(workDir, 'dup-1.micasnap');
  writeFileSync(first, readFileSync(exported.filePath));
  const a = await snap.submitSnapshotImport(target.serviceId, first,
    { accountId, now: T0, deps: fakeDeps() });
  expect(a.state).toBe('queued');

  const retry = join(workDir, 'dup-2.micasnap');
  writeFileSync(retry, readFileSync(exported.filePath));
  const b = await snap.submitSnapshotImport(target.serviceId, retry,
    { accountId, now: T0, deps: fakeDeps() });
  expect(b.state).toBe('queued');
  if (a.state === 'queued' && b.state === 'queued') {
    expect(b.pending.id).toBe(a.pending.id);
    expect(b.consumedFile).toBe(false);
  }
  rmSync(retry, { force: true });

  /* A different snapshot (different bytes) cannot replace the queue. */
  const different = join(workDir, 'dup-3.micasnap');
  const bytes = Buffer.from(readFileSync(other.filePath));
  writeFileSync(different, bytes);
  await expect(snap.submitSnapshotImport(target.serviceId, different,
    { accountId, now: T0, deps: fakeDeps() }))
    .rejects.toThrow(/đang chờ nhập/);
  rmSync(different, { force: true });

  /* Cancel frees the slot and deletes the queued file. */
  const cancelled = snap.cancelPendingSnapshotImport(
    target.serviceId, { accountId, now: T0 });
  expect(cancelled.status).toBe('cancelled');
  const third = join(workDir, 'dup-4.micasnap');
  writeFileSync(third, readFileSync(other.filePath));
  const c = await snap.submitSnapshotImport(target.serviceId, third,
    { accountId, now: T0, deps: fakeDeps() });
  expect(c.state).toBe('queued');
  snap.cancelPendingSnapshotImport(target.serviceId, { accountId, now: T0 });
  rmSync(exported.filePath, { force: true });
  rmSync(other.filePath, { force: true });
});

test('re-rent: egg/version mismatch blocks at preview with plain reason', async () => {
  const exported = await exportFixture();
  /* Same egg but a different Minecraft version in the product config:
     artifacts cannot reinstall, so preview must block before queue. */
  const db = database();
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, ptero_backups, provision_config, enabled, is_template, updated_at)
    VALUES ('snap-test-product-1210', 'hosting', 'game', 'Minecraft Paper 1.21.0', '2 vCPU', '4 GB', '20 GB', 'game', 72000, '[]', 2, ?, 1, 0, ?)
    ON CONFLICT(id) DO NOTHING`)
    .run(JSON.stringify({
      eggId: 'minecraft-paper',
      environmentJson: JSON.stringify({ MINECRAFT_VERSION: '1.21.0' }),
    }), T0);
  const target = insertService({ status: 'provisioning', linked: false });
  db.query(`UPDATE orders SET product_id = 'snap-test-product-1210'
    WHERE id = (SELECT order_id FROM services WHERE id = ?)`)
    .run(target.serviceId);
  await expect(snap.previewSnapshotImport(
    target.serviceId, exported.filePath, { accountId, now: T0 }))
    .rejects.toThrow(/không khớp bản chụp \(1\.21\.4\/paper; server này 1\.21\.0\/paper\)/);
  await expect(snap.submitSnapshotImport(
    target.serviceId, exported.filePath, { accountId, now: T0, deps: fakeDeps() }))
    .rejects.toThrow(/không khớp/);
  expect(snap.getPendingSnapshotImport(target.serviceId, T0)).toBeNull();
  rmSync(exported.filePath, { force: true });
});

test('re-rent: provisioning failure and queue expiry fail plainly, file removed', async () => {
  const exported = await exportFixture();
  const failedSvc = insertService({ status: 'provisioning', linked: false });
  const up1 = join(workDir, 'fail-1.micasnap');
  writeFileSync(up1, readFileSync(exported.filePath));
  await snap.submitSnapshotImport(failedSvc.serviceId, up1,
    { accountId, now: T0, deps: fakeDeps() });
  setServiceState(failedSvc.serviceId, 'failed', null, null);
  const counts = await snap.runPendingSnapshotImports(T0 + 60_000, fakeDeps());
  expect(counts.failed).toBe(1);
  const failed = snap.getPendingSnapshotImport(failedSvc.serviceId, T0 + 60_000)!;
  expect(failed.status).toBe('failed');
  expect(failed.error).toContain('cấp phát chưa thành công');
  expect(failed.error).toContain('hỗ trợ');

  const expiringSvc = insertService({ status: 'provisioning', linked: false });
  const up2 = join(workDir, 'fail-2.micasnap');
  writeFileSync(up2, readFileSync(exported.filePath));
  const queued = await snap.submitSnapshotImport(expiringSvc.serviceId, up2,
    { accountId, now: T0, deps: fakeDeps() });
  if (queued.state !== 'queued') throw new Error('expected queued');
  const after = queued.pending.expiresAt + 1;
  const expiredCounts = await snap.runPendingSnapshotImports(after, fakeDeps());
  expect(expiredCounts.expired).toBe(1);
  const expiredRow = snap.getPendingSnapshotImport(expiringSvc.serviceId, after)!;
  expect(expiredRow.status).toBe('expired');
  expect(expiredRow.error).toContain('hết hạn chờ');
  rmSync(exported.filePath, { force: true });
});

test('re-rent: ready service imports immediately; no service, no free creation', async () => {
  const exported = await exportFixture();
  const target = insertService({
    files: { 'world/level.dat': 'fresh-world' },
  });
  running = false;
  const submitted = await snap.submitSnapshotImport(
    target.serviceId, exported.filePath,
    { accountId, now: T0, deps: fakeDeps() });
  expect(submitted.state).toBe('imported');
  expect(readTree(target.dir, 'world/level.dat')).toBe('level-data-v1');
  expect(snap.getPendingSnapshotImport(target.serviceId, T0)).toBeNull();

  /* Unknown/unpaid service id: nothing is created for the upload. */
  const ghostId = crypto.randomUUID();
  await expect(snap.previewSnapshotImport(
    ghostId, exported.filePath, { accountId, now: T0 }))
    .rejects.toThrow(/Không tìm thấy dịch vụ/);
  await expect(snap.submitSnapshotImport(
    ghostId, exported.filePath, { accountId, now: T0, deps: fakeDeps() }))
    .rejects.toThrow(/Không tìm thấy dịch vụ/);
  const ghost = database().query<{ n: number }, [string]>(
    'SELECT COUNT(*) AS n FROM services WHERE id = ?').get(ghostId);
  expect(ghost?.n).toBe(0);

  /* Another account cannot queue onto someone else's new service. */
  const foreign = insertService({ status: 'provisioning', linked: false });
  await expect(snap.submitSnapshotImport(
    foreign.serviceId, exported.filePath,
    { accountId: otherAccountId, now: T0, deps: fakeDeps() }))
    .rejects.toThrow(/tài khoản khác/);
  expect(snap.getPendingSnapshotImport(foreign.serviceId, T0)).toBeNull();
  rmSync(exported.filePath, { force: true });
});

test('re-rent: import failure after ready rolls back and records support path', async () => {
  const exported = await exportFixture();
  const target = insertService({
    status: 'provisioning', linked: false,
    files: { 'world/level.dat': 'before-import' },
  });
  const uploadPath = join(workDir, 'rollback-upload.micasnap');
  writeFileSync(uploadPath, readFileSync(exported.filePath));
  await snap.submitSnapshotImport(target.serviceId, uploadPath,
    { accountId, now: T0, deps: fakeDeps() });
  setServiceState(target.serviceId, 'active', target.containerId, nodeId);
  running = false;
  const deps = fakeDeps();
  deps.installAddon = async () => { throw new Error('modrinth down'); };
  const counts = await snap.runPendingSnapshotImports(T0 + 60_000, deps);
  expect(counts).toEqual({ ran: 1, done: 0, failed: 1, expired: 0, requeued: 0 });
  expect(readTree(target.dir, 'world/level.dat')).toBe('before-import');
  const failed = snap.getPendingSnapshotImport(target.serviceId, T0 + 60_000)!;
  expect(failed.status).toBe('failed');
  expect(failed.error).toContain('đã được khôi phục');
  expect(failed.error).toContain('liên hệ hỗ trợ');
  rmSync(exported.filePath, { force: true });
});

/* ------------------------------------------------------------------ */
/* Bughunt 18: pending queue races / TTL / caps / TOCTOU              */
/* ------------------------------------------------------------------ */

function insertPendingRow(serviceId: string, over: {
  createdAt?: number; expiresAt?: number; status?: string;
} = {}) {
  snap.ensurePendingImportSchema();
  const id = crypto.randomUUID();
  database().query(`INSERT INTO snap_pending_imports
    (id, service_id, account_id, file_path, file_name, size_bytes, sha256,
     summary_json, status, created_at, expires_at)
    VALUES (?, ?, ?, ?, 'x.micasnap', 10, 'deadbeef', '{}', ?, ?, ?)`)
    .run(id, serviceId, otherAccountId, join(workDir, `pending-${id}.micasnap`),
      over.status ?? 'queued', over.createdAt ?? T0,
      over.expiresAt ?? T0 + 72 * 3_600_000);
  return id;
}

async function queueOnProvisioning(exportedPath: string, name: string) {
  const target = insertService({
    status: 'provisioning', linked: false,
    files: { 'world/level.dat': 'fresh-world' },
  });
  const uploadPath = join(workDir, name);
  writeFileSync(uploadPath, readFileSync(exportedPath));
  const submitted = await snap.submitSnapshotImport(target.serviceId, uploadPath,
    { accountId, now: T0, deps: fakeDeps() });
  expect(submitted.state).toBe('queued');
  return target;
}

test('hunt18: stuck queues do not block ready/expired rows behind them', async () => {
  const exported = await exportFixture();
  const stuckIds: string[] = [];
  for (let i = 0; i < 20; i += 1) {
    const svc = insertService({ status: 'provisioning', linked: false });
    stuckIds.push(insertPendingRow(svc.serviceId, { createdAt: T0 + i }));
  }
  const expiringSvc = insertService({ status: 'provisioning', linked: false });
  const expiredId = insertPendingRow(expiringSvc.serviceId,
    { createdAt: T0 + 30, expiresAt: T0 + 1_000 });
  const target = await queueOnProvisioning(exported.filePath, 'h18-head.micasnap');
  setServiceState(target.serviceId, 'active', target.containerId, nodeId);
  running = false;
  try {
    const counts = await snap.runPendingSnapshotImports(T0 + 120_000, fakeDeps());
    expect(counts.done).toBe(1);
    expect(counts.expired).toBe(1);
    expect(snap.getPendingSnapshotImport(target.serviceId, T0)?.status).toBe('done');
    expect(snap.getPendingSnapshotImport(expiringSvc.serviceId, T0)?.status)
      .toBe('expired');
  } finally {
    database().query('DELETE FROM snap_pending_imports WHERE id IN ('
      + [...stuckIds, expiredId].map(() => '?').join(',') + ')')
      .run(...stuckIds, expiredId);
    try {
      snap.cancelPendingSnapshotImport(target.serviceId, { accountId, now: T0 });
    } catch { /* already done */ }
  }
  rmSync(exported.filePath, { force: true });
});

test('hunt18: concurrent runner cannot overwrite a done row with expired', async () => {
  const exported = await exportFixture();
  const a = await queueOnProvisioning(exported.filePath, 'h18-race-a.micasnap');
  const b = await queueOnProvisioning(exported.filePath, 'h18-race-b.micasnap');
  setServiceState(a.serviceId, 'active', a.containerId, nodeId);
  setServiceState(b.serviceId, 'active', b.containerId, nodeId);
  /* A expires far later than B; runner1's clock is past B's TTL. */
  database().query(
    'UPDATE snap_pending_imports SET expires_at = ? WHERE service_id = ?',
  ).run(T0 + 10 * DAY, a.serviceId);
  /* B's TTL passes while runner1 is busy importing A (its clock
     advances with real elapsed time), after runner2 already did B. */
  database().query(
    'UPDATE snap_pending_imports SET expires_at = ? WHERE service_id = ?',
  ).run(T0 + 30_200, b.serviceId);
  running = false;
  let releaseA!: () => void;
  const gate = new Promise<void>((r) => { releaseA = r; });
  const depsA = fakeDeps();
  const realInstall = depsA.installAddon;
  depsA.installAddon = async (ctx, artifact, actorId) => {
    if (ctx.serviceId === a.serviceId) await gate;
    return realInstall(ctx, artifact, actorId);
  };
  const runner1 = snap.runPendingSnapshotImports(T0 + 30_000, depsA);
  /* Let runner1 claim+block on A, then runner2 (earlier clock) does B. */
  await new Promise((r) => setTimeout(r, 50));
  const counts2 = await snap.runPendingSnapshotImports(T0 + 29_000, fakeDeps());
  await new Promise((r) => setTimeout(r, 300));
  expect(counts2.done).toBe(1);
  expect(snap.getPendingSnapshotImport(b.serviceId, T0)?.status).toBe('done');
  releaseA();
  const counts1 = await runner1;
  expect(counts1.expired).toBe(0);
  expect(snap.getPendingSnapshotImport(b.serviceId, T0)?.status).toBe('done');
  expect(snap.getPendingSnapshotImport(a.serviceId, T0)?.status).toBe('done');
  rmSync(exported.filePath, { force: true });
});

test('hunt18: transient restore-lock conflict requeues instead of failing', async () => {
  const exported = await exportFixture();
  const target = await queueOnProvisioning(exported.filePath, 'h18-busy.micasnap');
  setServiceState(target.serviceId, 'active', target.containerId, nodeId);
  running = false;
  const locks = await import('./service-locks');
  expect(locks.acquireRestoreLock(target.serviceId)).toBe(true);
  try {
    const counts = await snap.runPendingSnapshotImports(T0 + 60_000, fakeDeps());
    expect(counts.failed).toBe(0);
    expect(snap.getPendingSnapshotImport(target.serviceId, T0)?.status)
      .toBe('queued');
    expect(readTree(target.dir, 'world/level.dat')).toBe('fresh-world');
  } finally {
    locks.releaseRestoreLock(target.serviceId);
  }
  // Bughunt22: requeue backs off 10 minutes instead of re-parsing the
  // whole snap on every 60s tick while the restore lock is held.
  const skipped = await snap.runPendingSnapshotImports(T0 + 120_000, fakeDeps());
  expect(skipped.ran).toBe(0);
  const counts = await snap.runPendingSnapshotImports(T0 + 12 * 60_000, fakeDeps());
  expect(counts.done).toBe(1);
  expect(readTree(target.dir, 'world/level.dat')).toBe('level-data-v1');
  rmSync(exported.filePath, { force: true });
});

test('hunt18: pending file swapped after queue is rejected by sha', async () => {
  const exported = await exportFixture();
  const other = await exportFixture(
    { ...SOURCE_FILES, 'world/level.dat': 'swapped-world' });
  const target = await queueOnProvisioning(exported.filePath, 'h18-swap.micasnap');
  const row = database().query<{ file_path: string }, [string]>(
    'SELECT file_path FROM snap_pending_imports WHERE service_id = ?',
  ).get(target.serviceId)!;
  writeFileSync(row.file_path, readFileSync(other.filePath));
  setServiceState(target.serviceId, 'active', target.containerId, nodeId);
  running = false;
  const counts = await snap.runPendingSnapshotImports(T0 + 60_000, fakeDeps());
  expect(counts.done).toBe(0);
  expect(counts.failed).toBe(1);
  const failed = snap.getPendingSnapshotImport(target.serviceId, T0)!;
  expect(failed.status).toBe('failed');
  expect(failed.error).toMatch(/không khớp|checksum/i);
  expect(readTree(target.dir, 'world/level.dat')).toBe('fresh-world');
  rmSync(exported.filePath, { force: true });
  rmSync(other.filePath, { force: true });
});

test('hunt18: service transferred mid-queue fails plainly, untouched', async () => {
  const exported = await exportFixture();
  const target = await queueOnProvisioning(exported.filePath, 'h18-xfer.micasnap');
  database().query('UPDATE services SET account_id = ? WHERE id = ?')
    .run(otherAccountId, target.serviceId);
  database().query('UPDATE orders SET account_id = ? WHERE id = '
    + '(SELECT order_id FROM services WHERE id = ?)')
    .run(otherAccountId, target.serviceId);
  setServiceState(target.serviceId, 'active', target.containerId, nodeId);
  running = false;
  const counts = await snap.runPendingSnapshotImports(T0 + 60_000, fakeDeps());
  expect(counts.done).toBe(0);
  const failed = snap.getPendingSnapshotImport(target.serviceId, T0)!;
  expect(failed.status).toBe('failed');
  expect(failed.error).toMatch(/chuyển|đổi tài khoản/);
  expect(readTree(target.dir, 'world/level.dat')).toBe('fresh-world');
  rmSync(exported.filePath, { force: true });
});

test('hunt18: parallel submits cannot exceed the per-account cap', async () => {
  database().query(
    "DELETE FROM snap_pending_imports WHERE account_id = ? AND status IN ('queued', 'running')",
  ).run(accountId);
  const exported = await exportFixture();
  const targets = Array.from({ length: 5 }, () =>
    insertService({ status: 'provisioning', linked: false }));
  const results = await Promise.allSettled(targets.map((target, i) => {
    const uploadPath = join(workDir, `h18-cap-${i}.micasnap`);
    writeFileSync(uploadPath, readFileSync(exported.filePath));
    return snap.submitSnapshotImport(target.serviceId, uploadPath,
      { accountId, now: T0, deps: fakeDeps() });
  }));
  const queued = results.filter((r) => r.status === 'fulfilled');
  const rejected = results.filter((r) => r.status === 'rejected');
  expect(queued).toHaveLength(3);
  expect(rejected).toHaveLength(2);
  for (const target of targets) {
    try {
      snap.cancelPendingSnapshotImport(target.serviceId, { accountId, now: T0 });
    } catch { /* quota-rejected targets have nothing to cancel */ }
  }
  rmSync(exported.filePath, { force: true });
});

test('hunt18: global pending byte cap refuses queueing (disk fill)', async () => {
  database().query(
    "DELETE FROM snap_pending_imports WHERE account_id = ? AND status IN ('queued', 'running')",
  ).run(accountId);
  const exported = await exportFixture();
  const target = insertService({ status: 'provisioning', linked: false });
  const uploadPath = join(workDir, 'h18-global-cap.micasnap');
  writeFileSync(uploadPath, readFileSync(exported.filePath));
  process.env.MICAHOST_SNAP_PENDING_MAX_BYTES = '1';
  try {
    await expect(snap.submitSnapshotImport(target.serviceId, uploadPath,
      { accountId, now: T0, deps: fakeDeps() }))
      .rejects.toThrow(/giới hạn|hạn mức|đầy/);
    expect(snap.getPendingSnapshotImport(target.serviceId, T0)).toBeNull();
  } finally {
    delete process.env.MICAHOST_SNAP_PENDING_MAX_BYTES;
    rmSync(uploadPath, { force: true });
  }
  rmSync(exported.filePath, { force: true });
});

test('A1/A3/A4: import keeps target paths absent from snap, safety covers manifest+support, prunes after lock', async () => {
  const source = insertService({
    files: {
      'world/level.dat': 'source-level',
      'plugins/X/config.yml': 'x: 1\n',
      'server.properties': 'level-name=world\nmotd=source\n',
    },
  });
  running = false;
  const exported = await snap.exportSnapshot(source.serviceId, {
    accountId, now: T0, deps: fakeDeps(),
  });
  expect(exported.manifest.paths).toContain('world_nether');
  expect(exported.manifest.includedPaths).not.toContain('world_nether');
  const target = insertService({
    files: {
      'world/level.dat': 'target-level',
      'world_nether/DIM-1/data.dat': 'target-nether-keep',
      'world_the_end/DIM1/data.dat': 'target-end-keep',
      'server.properties': 'level-name=world\nserver-port=25565\n',
      'ops.json': '[{"name":"target-op"}]',
    },
  });
  const backups = await import('./service-backups');
  backups.ensureBackupSchema(database());
  for (let i = 0; i < 5; i++) {
    database().query(`INSERT INTO service_backups
      (id, service_id, account_id, kind, status, size_bytes, created_at)
      VALUES (?, ?, ?, 'pre-restore', 'ready', 10, ?)`)
      .run(crypto.randomUUID(), target.serviceId, accountId, T0 - (5 - i) * 3_600_000);
  }
  safetyPathsCalls.length = 0;
  const result = await snap.importSnapshot(target.serviceId, exported.filePath, {
    accountId, actorId: accountId, now: T0, deps: fakeDeps(),
  });
  // A3: dimensions the source never had are not wiped on the target.
  expect(readTree(target.dir, 'world/level.dat')).toBe('source-level');
  expect(readTree(target.dir, 'world_nether/DIM-1/data.dat')).toBe('target-nether-keep');
  expect(readTree(target.dir, 'world_the_end/DIM1/data.dat')).toBe('target-end-keep');
  // A4: safety copy was asked to cover manifest + support paths,
  // including root configs outside the egg backup paths.
  expect(safetyPathsCalls.length).toBe(1);
  expect(safetyPathsCalls[0]).toContain('server.properties');
  expect(safetyPathsCalls[0]).toContain('ops.json');
  expect(safetyPathsCalls[0]).toContain('world_nether');
  // A1: retention pruned after the restore lock was released.
  const pre = backups.listServiceBackups(target.serviceId)
    .filter((b) => b.kind === 'pre-restore' && b.status === 'ready');
  expect(pre.length).toBe(3);
  expect(pre.map((b) => b.id)).toContain(result.preImportBackupId);
  rmSync(exported.filePath, { force: true });
});

test('B1: pax header length counts bytes for multibyte paths', () => {
  const name = `world/${'ữ'.repeat(50)}.dat`;
  expect(Buffer.byteLength(name)).toBeGreaterThan(100);
  const [, data] = format.paxPathHeaderChunks(name);
  const declared = Number.parseInt(data.toString('utf8'), 10);
  const record = data.subarray(0, declared).toString('utf8');
  expect(record).toBe(`${declared} path=${name}\n`);
  expect(Buffer.byteLength(record)).toBe(declared);
});

test('B2: redaction covers FiveM set, minified JSON, .bak/.old, pass=, YAML list, XML single quotes', () => {
  const fivem = format.redactSnapConfigText('server.cfg',
    'set sv_licenseKey "cfxk_secret123"\n'
    + 'set mysql_connection_string "mysql://u:p@h/db"\n'
    + 'setr steam_webApiKey steam-secret\n'
    + 'set sv_hostname "My Server"');
  expect(fivem?.text).not.toContain('cfxk_secret123');
  expect(fivem?.text).not.toContain('mysql://u:p@');
  expect(fivem?.text).not.toContain('steam-secret');
  expect(fivem?.text).toContain('My Server');

  const json = format.redactSnapConfigText('config.json',
    '{"token":"json-secret","nested":{"password":"nested-secret"},'
    + '"arr":[{"api_key":"key-secret"}],"name":"keep","port":25565}');
  expect(json?.text).not.toContain('json-secret');
  expect(json?.text).not.toContain('nested-secret');
  expect(json?.text).not.toContain('key-secret');
  expect(json?.text).toContain('"name":"keep"');
  expect(json?.text).toContain('"port":25565');
  expect(json?.redactions).toBe(3);

  for (const path of ['plugins/X/config.yml.bak', 'server.properties.old']) {
    const copy = format.redactSnapConfigText(path,
      'token: copy-secret\nrcon.password=copy-secret-2\nmotd=keep');
    expect(copy?.text).not.toContain('copy-secret');
    expect(copy?.text).toContain('motd=keep');
  }
  expect(format.isSecretSnapPath('.envrc')).toBe(true);
  expect(format.isSecretSnapPath('config/.envrc')).toBe(true);
  expect(format.isSecretSnapPath('velocity.toml.bak')).toBe(true);
  expect(format.isSecretSnapPath('forwarding.secret.old')).toBe(true);
  expect(format.isSecretSnapPath('world/level.dat')).toBe(false);

  const yaml = format.redactSnapConfigText('config.yml',
    'items:\n  - token: list-secret\n  - name: keep\n'
    + 'pass=db-pass-secret\npassphrase: phrase-secret');
  expect(yaml?.text).not.toContain('list-secret');
  expect(yaml?.text).not.toContain('db-pass-secret');
  expect(yaml?.text).not.toContain('phrase-secret');
  expect(yaml?.text).toContain('- name: keep');

  const xml = format.redactSnapConfigText('myserver.xml',
    "<property name='ServerPassword' value='xml-secret'/>\n"
    + "<property name='ServerName' value='Keep Me'/>");
  expect(xml?.text).not.toContain('xml-secret');
  expect(xml?.text).toContain('Keep Me');
});

test('B6: integer variable max below 10 bounds the value', () => {
  expect(snap.variableValueAllowed('required|integer|min:1|max:8', '8')).toBe(true);
  expect(snap.variableValueAllowed('required|integer|min:1|max:8', '9')).toBe(false);
  expect(snap.variableValueAllowed('required|integer|min:1|max:8', '99999')).toBe(false);
  expect(snap.variableValueAllowed('required|integer|min:1024|max:65535', '25565')).toBe(true);
  expect(snap.variableValueAllowed('required|integer|min:1024|max:65535', '70000')).toBe(false);
});

test('đợt23: streamToFile write error rejects instead of unhandled error/hang', async () => {
  const target = join(workDir, 'missing-dir', 'payload.bin');
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(64 * 1024).fill(1));
      controller.enqueue(new Uint8Array(64 * 1024).fill(2));
      controller.close();
    },
  });
  await expect(snap.streamToFile(stream, target, 1024 * 1024)).rejects.toThrow();
  expect(existsSync(target)).toBe(false);
});
