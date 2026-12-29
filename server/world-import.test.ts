import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { crc32 } from './world-import-format';

/**
 * World .zip import wiring: preview/import against a seeded service
 * through the real agent archive/restore code — world replaced,
 * plugins untouched, safety backup + rollback, corrupt zip leaves
 * the server running and untouched, owner/active/egg guards.
 */

const dbPath = join(tmpdir(), `micahost-world-${crypto.randomUUID()}.sqlite`);
const backupDir = mkdtempSync(join(tmpdir(), 'micahost-world-backups-'));
const workDir = mkdtempSync(join(tmpdir(), 'micahost-world-work-'));
const originalEnv = { ...process.env };

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let world: typeof import('./world-import');
let agent: typeof import('../agent/agent');
let accountId: number;
let otherAccountId: number;
let nodeId: string;

const T0 = Date.UTC(2026, 0, 15, 12, 0, 0);
const DAY = 86_400_000;
const serverDirs = new Map<string, string>();
let running = true;
const powerCalls: string[] = [];
let failRestoreAfterWrite = false;

const sha256 = (data: Uint8Array) =>
  createHash('sha256').update(data).digest('hex');

function seedFiles(dir: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const target = join(dir, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}
const readTree = (dir: string, rel: string) => {
  const target = join(dir, rel);
  return existsSync(target) ? readFileSync(target, 'utf8') : null;
};

function levelDat(name = 'Imported World'): Buffer {
  const str = (value: string) => {
    const bytes = Buffer.from(value, 'utf8');
    const head = Buffer.alloc(2);
    head.writeUInt16BE(bytes.length, 0);
    return Buffer.concat([head, bytes]);
  };
  const named = (type: number, tagName: string, payload: Buffer) =>
    Buffer.concat([Buffer.from([type]), str(tagName), payload]);
  const compound = (...children: Buffer[]) =>
    Buffer.concat([...children, Buffer.from([0])]);
  return gzipSync(named(10, '', compound(named(10, 'Data', compound(
    named(8, 'LevelName', str(name)),
  )))));
}

function buildZip(entries: Array<{ name: string; data: Buffer | string }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data)
      ? entry.data : Buffer.from(entry.data);
    const compressed = data.length ? deflateRawSync(data) : data;
    const method = data.length ? 8 : 0;
    const name = Buffer.from(entry.name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

let zipSeq = 0;
function writeZip(entries: Array<{ name: string; data: Buffer | string }>) {
  const path = join(workDir, `upload-${++zipSeq}.zip`);
  writeFileSync(path, buildZip(entries));
  return path;
}

function fakeDeps(): import('./world-import').WorldImportDeps {
  return {
    restore: async (_node, containerId, paths, stream, _maxBytes, options) => {
      const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      const result = await agent.restoreBackupArchiveWithin(
        serverDirs.get(containerId)!, bytes, paths,
        { clearPaths: options?.clearPaths });
      if (failRestoreAfterWrite && paths.some((p) => p.startsWith('world'))) {
        failRestoreAfterWrite = false;
        throw new Error('node died mid-restore');
      }
      return { files: result.files, dirs: result.dirs, bytes: result.bytes };
    },
    inspectRunning: async () => running,
    power: async (_node, containerId, action) => {
      powerCalls.push(`${containerId}:${action}`);
      running = action === 'start';
    },
    readServerProperties: async (_node, containerId) =>
      readTree(serverDirs.get(containerId)!, 'server.properties'),
    safetyBackup: async (serviceId, ownerId, paths) => {
      const backups = await import('./service-backups');
      const ctx = database().query<{ docker_container_id: string }, [string]>(
        'SELECT docker_container_id FROM services WHERE id = ?',
      ).get(serviceId)!;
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
  };
}

function insertService(opts: {
  status?: string; expiresAt?: number; account?: number;
  eggId?: string; files?: Record<string, string>;
} = {}) {
  const db = database();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  const containerId = `ctr-${serviceId.slice(0, 8)}`;
  const productId = `world-test-${opts.eggId ?? 'minecraft-paper'}`;
  db.query(`INSERT OR IGNORE INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, ptero_backups, provision_config, enabled, is_template, updated_at)
    VALUES (?, 'hosting', 'game', 'Minecraft', '2 vCPU', '4 GB', '20 GB', 'game', 72000, '[]', 2, ?, 1, 0, ?)`)
    .run(productId, JSON.stringify({ eggId: opts.eggId ?? 'minecraft-paper' }), T0);
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, 'Minecraft', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', 1, 72000, 72000, 'active', ?)`)
    .run(orderId, opts.account ?? accountId, productId, T0);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, docker_container_id, infra_node_id, ip_address)
    VALUES (?, ?, ?, 'Minecraft', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', ?, ?, ?, ?, ?, '127.0.0.1')`)
    .run(serviceId, orderId, opts.account ?? accountId,
      opts.status ?? 'active', T0, opts.expiresAt ?? T0 + 30 * DAY,
      containerId, nodeId);
  const dir = join(workDir, containerId);
  mkdirSync(dir, { recursive: true });
  serverDirs.set(containerId, dir);
  if (opts.files) seedFiles(dir, opts.files);
  return { serviceId, containerId, dir };
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  process.env.MICAHOST_BACKUP_DIR = backupDir;
  delete process.env.MICAHOST_WORLD_IMPORT_MAX_BYTES;
  ({ database, closeDatabase } = await import('./accounts'));
  world = await import('./world-import');
  agent = await import('../agent/agent');
  const db = database();
  accountId = Number(db.query(
    "INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', 'customer')")
    .run('world-owner@example.test').lastInsertRowid);
  otherAccountId = Number(db.query(
    "INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', 'customer')")
    .run('world-other@example.test').lastInsertRowid);
  nodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, enabled, created_at, updated_at)
    VALUES (?, 'agent-1', 'mica-agent', 'http://127.0.0.1:9710', 'x', 1, ?, ?)`)
    .run(nodeId, T0, T0);
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) {
    rmSync(`${dbPath}${suffix}`, { force: true });
  }
  rmSync(backupDir, { recursive: true, force: true });
  rmSync(workDir, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

const OLD_FILES = {
  'world/level.dat': 'old-level',
  'world/region/r.0.0.mca': 'old-region',
  'world/stale.dat': 'stale',
  'world_nether/DIM-1/data.dat': 'old-nether',
  'plugins/Keep.jar': 'keep-jar',
  'server.properties': 'level-name=world\nmotd=hi\n',
};

test('preview + import replaces world only, safety backup taken, server stopped', async () => {
  const svc = insertService({ files: OLD_FILES });
  const zip = writeZip([
    { name: 'MyWorld/level.dat', data: levelDat() },
    { name: 'MyWorld/region/r.0.0.mca', data: 'new-region' },
    { name: 'MyWorld/playerdata/abc.dat', data: 'player' },
    { name: 'MyWorld_nether/DIM-1/data.dat', data: 'new-nether' },
    { name: 'plugins/Evil.jar', data: 'evil' },
  ]);
  running = true;
  powerCalls.length = 0;
  const preview = await world.previewWorldImport(svc.serviceId, zip, {
    accountId, now: T0, deps: fakeDeps(),
  });
  expect(preview.summary.levelName).toBe('Imported World');
  expect(preview.summary.targetPaths).toEqual(['world', 'world_nether']);
  expect(preview.summary.ignoredTopLevel).toContain('plugins');
  /* Preview touches nothing. */
  expect(readTree(svc.dir, 'world/stale.dat')).toBe('stale');
  expect(running).toBe(true);

  const result = await world.importWorldZip(svc.serviceId, zip, {
    accountId, actorId: accountId, now: T0, deps: fakeDeps(),
    fileName: 'aternos-world.zip',
  });
  expect(result.wasRunning).toBe(true);
  expect(powerCalls).toContain(`${svc.containerId}:stop`);
  expect(running).toBe(false);
  expect(result.preImportBackupId).toBeTruthy();
  expect(readTree(svc.dir, 'world/region/r.0.0.mca')).toBe('new-region');
  expect(readTree(svc.dir, 'world/playerdata/abc.dat')).toBe('player');
  expect(readTree(svc.dir, 'world/stale.dat')).toBeNull();
  expect(readTree(svc.dir, 'world_nether/DIM-1/data.dat')).toBe('new-nether');
  /* Plugins and config are not part of a world import. */
  expect(readTree(svc.dir, 'plugins/Keep.jar')).toBe('keep-jar');
  expect(readTree(svc.dir, 'plugins/Evil.jar')).toBeNull();
  expect(readTree(svc.dir, 'server.properties')).toContain('motd=hi');
  /* Safety backup row exists with the replaced paths. */
  const backups = await import('./service-backups');
  const safety = backups.listServiceBackups(svc.serviceId)
    .find((b) => b.id === result.preImportBackupId)!;
  expect(safety.kind).toBe('pre-restore');
  expect(safety.paths).toContain('world');
});

test('custom level-name target is used and covered by safety paths', async () => {
  const svc = insertService({
    files: {
      ...OLD_FILES,
      'server.properties': 'level-name=survival\n',
      'survival/level.dat': 'old-survival',
      'survival/stale.dat': 'stale-survival',
    },
  });
  const zip = writeZip([
    { name: 'level.dat', data: levelDat() },
    { name: 'region/r.0.0.mca', data: 'root-region' },
  ]);
  running = false;
  const result = await world.importWorldZip(svc.serviceId, zip, {
    accountId, now: T0, deps: fakeDeps(),
  });
  expect(result.targetPaths).toEqual(['survival']);
  expect(readTree(svc.dir, 'survival/region/r.0.0.mca')).toBe('root-region');
  expect(readTree(svc.dir, 'survival/stale.dat')).toBeNull();
  expect(readTree(svc.dir, 'world/stale.dat')).toBe('stale');
  const backups = await import('./service-backups');
  const safety = backups.listServiceBackups(svc.serviceId)
    .find((b) => b.id === result.preImportBackupId)!;
  expect(safety.paths).toContain('survival');
  expect(world.levelNameFromProperties('level-name=../evil')).toBe('world');
  expect(world.levelNameFromProperties(null)).toBe('world');
});

test('corrupt/crafted zip fails before safety backup or stop', async () => {
  const svc = insertService({ files: OLD_FILES });
  const zip = writeZip([
    { name: 'world/level.dat', data: levelDat() },
    { name: 'world/evil.jar', data: 'jar' },
  ]);
  running = true;
  powerCalls.length = 0;
  await expect(world.importWorldZip(svc.serviceId, zip, {
    accountId, now: T0, deps: fakeDeps(),
  })).rejects.toThrow(/jar\/script/);
  expect(running).toBe(true);
  expect(powerCalls).toEqual([]);
  expect(readTree(svc.dir, 'world/stale.dat')).toBe('stale');
  const backups = await import('./service-backups');
  expect(backups.listServiceBackups(svc.serviceId)).toHaveLength(0);
});

test('restore failure after write rolls back to the safety backup', async () => {
  const svc = insertService({ files: OLD_FILES });
  const zip = writeZip([
    { name: 'world/level.dat', data: levelDat() },
    { name: 'world/region/r.0.0.mca', data: 'new-region' },
  ]);
  running = true;
  failRestoreAfterWrite = true;
  await expect(world.importWorldZip(svc.serviceId, zip, {
    accountId, now: T0, deps: fakeDeps(),
  })).rejects.toThrow(/đã được khôi phục/);
  expect(readTree(svc.dir, 'world/region/r.0.0.mca')).toBe('old-region');
  expect(readTree(svc.dir, 'world/stale.dat')).toBe('stale');
  expect(readTree(svc.dir, 'plugins/Keep.jar')).toBe('keep-jar');
});

test('guards: owner-only, suspended, bedrock egg, non-minecraft egg', async () => {
  const svc = insertService({ files: OLD_FILES });
  const zip = writeZip([{ name: 'world/level.dat', data: levelDat() }]);
  await expect(world.previewWorldImport(svc.serviceId, zip, {
    accountId: otherAccountId, now: T0, deps: fakeDeps(),
  })).rejects.toThrow(/tài khoản khác/);

  const suspended = insertService({ status: 'suspended', files: OLD_FILES });
  await expect(world.importWorldZip(suspended.serviceId, zip, {
    accountId, now: T0, deps: fakeDeps(),
  })).rejects.toThrow(/đang hoạt động/);
  expect(world.getWorldImportStatus(suspended.serviceId, T0)?.canImport)
    .toBe(false);

  const bedrock = insertService({
    eggId: 'minecraft-bedrock', files: OLD_FILES,
  });
  const bedrockStatus = world.getWorldImportStatus(bedrock.serviceId, T0)!;
  expect(bedrockStatus.supported).toBe(false);
  expect(bedrockStatus.reason).toBe('bedrock');
  await expect(world.previewWorldImport(bedrock.serviceId, zip, {
    accountId, now: T0, deps: fakeDeps(),
  })).rejects.toThrow(/Bedrock/);

  const status = world.getWorldImportStatus(svc.serviceId, T0)!;
  expect(status.supported).toBe(true);
  expect(status.canImport).toBe(true);
});

test('receiveWorldUpload streams with cap and rejects empty', async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
      controller.close();
    },
  });
  const path = await world.receiveWorldUpload(body);
  expect(readFileSync(path)).toEqual(Buffer.from([1, 2, 3]));
  world.discardWorldUpload(path);
  expect(existsSync(path)).toBe(false);

  const empty = new ReadableStream<Uint8Array>({
    start(controller) { controller.close(); },
  });
  await expect(world.receiveWorldUpload(empty)).rejects.toThrow(/rỗng/);
  await expect(world.receiveWorldUpload(null)).rejects.toThrow(/Chưa nhận/);
});

/* --- bughunt20 adversarial regressions --- */

test('bughunt20: level-name parsing follows Java properties, reserved names refused', () => {
  const parse = world.levelNameFromProperties;
  /* Duplicate keys: Java Properties keeps the last value. */
  expect(parse('level-name=world\nlevel-name=survival\n')).toBe('survival');
  expect(parse('level-name=survival\nlevel-name=world\n')).toBe('world');
  /* ':' and whitespace separators are valid properties syntax. */
  expect(parse('level-name: survival\n')).toBe('survival');
  expect(parse('level-name survival\n')).toBe('survival');
  expect(parse('#level-name=evil\nlevel-name=survival\n')).toBe('survival');
  /* A level-name colliding with server files/dirs must never become
     the import target (it would replace plugins/config itself). */
  for (const reserved of [
    'plugins', 'mods', 'config', 'logs', 'libraries', 'versions',
    'cache', 'resourcepacks', 'worlds', 'server.properties',
    'eula.txt', 'bukkit.yml', 'ops.json', 'world.', 'CON',
  ]) {
    expect(parse(`level-name=${reserved}\n`)).toBe('world');
  }
  expect(parse('level-name=my.world\n')).toBe('my.world');
  expect(parse('level-name=survival-2\n')).toBe('survival-2');
});

test('bughunt20: safety backup covers only the replaced target paths', async () => {
  const svc = insertService({ files: OLD_FILES });
  const zip = writeZip([
    { name: 'MyWorld/level.dat', data: levelDat() },
    { name: 'MyWorld/region/r.0.0.mca', data: 'new-region' },
  ]);
  running = false;
  const result = await world.importWorldZip(svc.serviceId, zip, {
    accountId, now: T0, deps: fakeDeps(),
  });
  const backups = await import('./service-backups');
  const safety = backups.listServiceBackups(svc.serviceId)
    .find((b) => b.id === result.preImportBackupId)!;
  /* Import replaces only world/ — archiving plugins too widens the
     rollback blast radius and the panel-disk footprint. */
  expect(safety.paths).toEqual(['world']);
  expect(readTree(svc.dir, 'plugins/Keep.jar')).toBe('keep-jar');
});

test('bughunt20: level-name change during conversion aborts untouched', async () => {
  const svc = insertService({
    files: {
      ...OLD_FILES,
      'server.properties': 'level-name=survival\n',
      'survival/level.dat': 'old-survival',
      'survival/stale.dat': 'stale-survival',
    },
  });
  const zip = writeZip([
    { name: 'level.dat', data: levelDat() },
    { name: 'region/r.0.0.mca', data: 'root-region' },
  ]);
  running = true;
  powerCalls.length = 0;
  const deps = fakeDeps();
  let reads = 0;
  deps.readServerProperties = async () => {
    reads += 1;
    return reads === 1 ? 'level-name=survival\n' : 'level-name=world\n';
  };
  await expect(world.importWorldZip(svc.serviceId, zip, {
    accountId, now: T0, deps,
  })).rejects.toThrow(/level-name/);
  expect(readTree(svc.dir, 'survival/stale.dat')).toBe('stale-survival');
  expect(readTree(svc.dir, 'world/stale.dat')).toBe('stale');
  expect(running).toBe(true);
  expect(powerCalls).toEqual([]);
  const backups = await import('./service-backups');
  expect(backups.listServiceBackups(svc.serviceId)).toHaveLength(0);
});

test('bughunt20: world import total cap defaults to agent ceiling, env-overridable', () => {
  delete process.env.MICAHOST_WORLD_IMPORT_MAX_TOTAL_BYTES;
  expect(world.worldImportConfig().maxTotalBytes).toBe(32 * 1024 ** 3);
  process.env.MICAHOST_WORLD_IMPORT_MAX_TOTAL_BYTES = String(64 * 1024 ** 3);
  try {
    expect(world.worldImportConfig().maxTotalBytes).toBe(64 * 1024 ** 3);
  } finally {
    delete process.env.MICAHOST_WORLD_IMPORT_MAX_TOTAL_BYTES;
  }
});

test('bughunt20: concurrent import for same service conflicts, preview still reads', async () => {
  const svc = insertService({ files: OLD_FILES });
  const zip = writeZip([
    { name: 'world/level.dat', data: levelDat() },
    { name: 'world/region/r.0.0.mca', data: 'new-region' },
  ]);
  running = false;
  const deps = fakeDeps();
  let reads = 0;
  deps.readServerProperties = async () => {
    reads += 1;
    if (reads === 1) await new Promise((r) => setTimeout(r, 250));
    return 'level-name=world\n';
  };
  const first = world.importWorldZip(svc.serviceId, zip, {
    accountId, now: T0, deps,
  });
  await expect(world.importWorldZip(svc.serviceId, zip, {
    accountId, now: T0, deps: fakeDeps(),
  })).rejects.toThrow(/Đang có một lượt nhập world/);
  const preview = await world.previewWorldImport(svc.serviceId, zip, {
    accountId, now: T0, deps: fakeDeps(),
  });
  expect(preview.summary.targetPaths).toEqual(['world']);
  const result = await first;
  expect(result.targetPaths).toEqual(['world']);
  expect(readTree(svc.dir, 'world/region/r.0.0.mca')).toBe('new-region');
});

test('A1: world import prunes pre-restore safety copies after releasing the lock', async () => {
  const svc = insertService({ files: OLD_FILES });
  const backups = await import('./service-backups');
  backups.ensureBackupSchema(database());
  for (let i = 0; i < 5; i++) {
    database().query(`INSERT INTO service_backups
      (id, service_id, account_id, kind, status, size_bytes, created_at)
      VALUES (?, ?, ?, 'pre-restore', 'ready', 10, ?)`)
      .run(crypto.randomUUID(), svc.serviceId, accountId, T0 - (5 - i) * 3_600_000);
  }
  const zip = writeZip([
    { name: 'world/level.dat', data: levelDat() },
    { name: 'world/region/r.0.0.mca', data: 'prune-region' },
  ]);
  running = false;
  const result = await world.importWorldZip(svc.serviceId, zip, {
    accountId, now: T0, deps: fakeDeps(),
  });
  const pre = backups.listServiceBackups(svc.serviceId)
    .filter((b) => b.kind === 'pre-restore' && b.status === 'ready');
  expect(pre.length).toBe(3);
  expect(pre.map((b) => b.id)).toContain(result.preImportBackupId);
});
