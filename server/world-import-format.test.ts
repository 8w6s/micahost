import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import {
  existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, gzipSync } from 'node:zlib';
import {
  DEFAULT_WORLD_ZIP_CAPS, WorldImportError, convertWorldZipToTarGz,
  crc32, scanWorldZip, type WorldZipCaps,
} from './world-import-format';
import { scanTarGz } from './micasnap-format';

/**
 * Crafted-zip tests for world import: layouts (root / folder /
 * Bukkit dimensions / whole-server), traversal, symlink, bomb,
 * duplicates, jar/script/secret refusal, bedrock refusal, CRC and
 * header lies, zip64, and the zip -> tar.gz conversion round-trip
 * through the real agent restore.
 */

const workDir = mkdtempSync(join(tmpdir(), 'micahost-worldzip-'));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

let seq = 0;
const zipPath = () => join(workDir, `case-${++seq}.zip`);

interface FixtureEntry {
  name: string;
  data?: Buffer | string;
  method?: number;
  /** Unix mode (type bits included); default file 0o100644. */
  mode?: number;
  flags?: number;
  /** Lie in the central directory. */
  cdSize?: number;
  cdCrc?: number;
  cdName?: string;
  zip64?: boolean;
  dataDescriptor?: boolean;
}

function buildZip(entries: FixtureEntry[], opts: { zip64Eocd?: boolean } = {}): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data)
      ? entry.data : Buffer.from(entry.data ?? '');
    const method = entry.method ?? (data.length ? 8 : 0);
    const compressed = method === 8 ? deflateRawSync(data) : data;
    const crc = crc32(data);
    const name = Buffer.from(entry.name, 'utf8');
    const flags = (entry.flags ?? 0) | 0x800
      | (entry.dataDescriptor ? 0x8 : 0);
    const mode = entry.mode
      ?? (entry.name.endsWith('/') ? 0o040755 : 0o100644);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(entry.zip64 ? 45 : 20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(entry.dataDescriptor ? 0 : crc, 14);
    local.writeUInt32LE(entry.dataDescriptor ? 0
      : entry.zip64 ? 0xffffffff : compressed.length, 18);
    local.writeUInt32LE(entry.dataDescriptor ? 0
      : entry.zip64 ? 0xffffffff : data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const descriptor = entry.dataDescriptor
      ? (() => {
          const d = Buffer.alloc(16);
          d.writeUInt32LE(0x08074b50, 0);
          d.writeUInt32LE(crc, 4);
          d.writeUInt32LE(compressed.length, 8);
          d.writeUInt32LE(data.length, 12);
          return d;
        })()
      : Buffer.alloc(0);
    locals.push(local, name, compressed, descriptor);

    const cdName = Buffer.from(entry.cdName ?? entry.name, 'utf8');
    let extra = Buffer.alloc(0);
    if (entry.zip64) {
      extra = Buffer.alloc(4 + 24);
      extra.writeUInt16LE(0x0001, 0);
      extra.writeUInt16LE(24, 2);
      extra.writeBigUInt64LE(BigInt(data.length), 4);
      extra.writeBigUInt64LE(BigInt(compressed.length), 12);
      extra.writeBigUInt64LE(BigInt(offset), 20);
    }
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4); // made by Unix
    central.writeUInt16LE(entry.zip64 ? 45 : 20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(entry.cdCrc ?? crc, 16);
    central.writeUInt32LE(entry.zip64 ? 0xffffffff : compressed.length, 20);
    central.writeUInt32LE(entry.zip64
      ? 0xffffffff : entry.cdSize ?? data.length, 24);
    central.writeUInt16LE(cdName.length, 28);
    central.writeUInt16LE(extra.length, 30);
    central.writeUInt32LE((mode << 16) >>> 0, 38);
    central.writeUInt32LE(entry.zip64 ? 0xffffffff : offset, 42);
    centrals.push(central, cdName, extra);
    offset += local.length + name.length + compressed.length + descriptor.length;
  }
  const cd = Buffer.concat(centrals);
  const body = Buffer.concat([...locals, cd]);
  if (opts.zip64Eocd) {
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50, 0);
    record.writeBigUInt64LE(BigInt(44), 4);
    record.writeUInt16LE(45, 12);
    record.writeUInt16LE(45, 14);
    record.writeBigUInt64LE(BigInt(entries.length), 24);
    record.writeBigUInt64LE(BigInt(entries.length), 32);
    record.writeBigUInt64LE(BigInt(cd.length), 40);
    record.writeBigUInt64LE(BigInt(offset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeBigUInt64LE(BigInt(body.length), 8);
    locator.writeUInt32LE(1, 16);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0xffff, 8);
    eocd.writeUInt16LE(0xffff, 10);
    eocd.writeUInt32LE(0xffffffff, 12);
    eocd.writeUInt32LE(0xffffffff, 16);
    return Buffer.concat([body, record, locator, eocd]);
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([body, eocd]);
}

/** Minimal NBT level.dat: Data{LevelName, DataVersion, LastPlayed,
 *  Version{Name}} gzipped like a real Java world. */
function levelDat(name = 'My World', version = '1.21.4'): Buffer {
  const str = (value: string) => {
    const bytes = Buffer.from(value, 'utf8');
    const head = Buffer.alloc(2);
    head.writeUInt16BE(bytes.length, 0);
    return Buffer.concat([head, bytes]);
  };
  const named = (type: number, tagName: string, payload: Buffer) =>
    Buffer.concat([Buffer.from([type]), str(tagName), payload]);
  const int = (value: number) => {
    const b = Buffer.alloc(4);
    b.writeInt32BE(value, 0);
    return b;
  };
  const long = (value: bigint) => {
    const b = Buffer.alloc(8);
    b.writeBigInt64BE(value, 0);
    return b;
  };
  const compound = (...children: Buffer[]) =>
    Buffer.concat([...children, Buffer.from([0])]);
  const data = compound(
    named(8, 'LevelName', str(name)),
    named(3, 'DataVersion', int(4189)),
    named(4, 'LastPlayed', long(BigInt(Date.UTC(2026, 0, 10)))),
    named(10, 'Version', compound(named(8, 'Name', str(version)))),
  );
  return gzipSync(named(10, '', compound(named(10, 'Data', data))));
}

const caps: WorldZipCaps = { ...DEFAULT_WORLD_ZIP_CAPS };

async function scan(entries: FixtureEntry[], target = 'world', useCaps = caps) {
  const path = zipPath();
  writeFileSync(path, buildZip(entries));
  return { path, plan: await scanWorldZip(path, useCaps, target) };
}

async function scanError(
  entries: FixtureEntry[] | Buffer, target = 'world', useCaps = caps,
): Promise<WorldImportError> {
  const path = zipPath();
  writeFileSync(path, Buffer.isBuffer(entries) ? entries : buildZip(entries));
  try {
    await scanWorldZip(path, useCaps, target);
  } catch (error) {
    expect(error).toBeInstanceOf(WorldImportError);
    return error as WorldImportError;
  }
  throw new Error('scan unexpectedly succeeded');
}

test('folder layout with Bukkit dimensions + ignored server files', async () => {
  const { plan } = await scan([
    { name: 'world/level.dat', data: levelDat() },
    { name: 'world/region/r.0.0.mca', data: Buffer.alloc(4096, 7) },
    { name: 'world/playerdata/abc.dat', data: 'player' },
    { name: 'world/datapacks/cool.zip', data: 'datapack-bytes' },
    { name: 'world/session.lock', data: 'lock' },
    { name: 'world_nether/level.dat', data: levelDat('nether') },
    { name: 'world_nether/DIM-1/region/r.0.0.mca', data: 'nether-region' },
    { name: 'world_the_end/DIM1/data.dat', data: 'end-data' },
    { name: 'plugins/Essentials.jar', data: 'jar-bytes' },
    { name: 'server.properties', data: 'level-name=world' },
    { name: '__MACOSX/world/._level.dat', data: 'junk' },
  ]);
  const s = plan.summary;
  expect(s.layout).toBe('folder');
  expect(s.sourceName).toBe('world');
  expect(s.targetPaths).toEqual(['world', 'world_nether', 'world_the_end']);
  expect(s.dimensions).toEqual({ nether: true, end: true, dimInside: false });
  expect(s.levelName).toBe('My World');
  expect(s.minecraftVersion).toBe('1.21.4');
  expect(s.dataVersion).toBe(4189);
  expect(s.lastPlayedAt).toBe(Date.UTC(2026, 0, 10));
  expect(s.regionFiles).toBe(2);
  expect(s.playerFiles).toBe(1);
  expect(s.datapacks).toBe(1);
  expect(s.ignoredTopLevel).toContain('plugins');
  expect(s.ignoredTopLevel).toContain('server.properties');
  const targets = plan.entries.map((e) => e.targetPath);
  expect(targets).toContain('world/level.dat');
  expect(targets).toContain('world/datapacks/cool.zip');
  expect(targets).not.toContain('world/session.lock');
  expect(targets.some((t) => t.includes('Essentials'))).toBe(false);
});

test('root layout imports only known world names, renames to target', async () => {
  const { plan } = await scan([
    { name: 'level.dat', data: levelDat('Rooty') },
    { name: 'region/r.0.0.mca', data: 'region' },
    { name: 'DIM-1/data.dat', data: 'dim' },
    { name: 'world_nether/DIM-1/data.dat', data: 'nether' },
    { name: 'plugins/Foo.jar', data: 'jar' },
    { name: 'paper.jar', data: 'server-jar' },
    { name: 'start.sh', data: '#!/bin/sh' },
  ], 'survival');
  const s = plan.summary;
  expect(s.layout).toBe('root');
  expect(s.targetPaths).toEqual(['survival', 'survival_nether']);
  expect(s.dimensions.dimInside).toBe(true);
  const targets = plan.entries.map((e) => e.targetPath);
  expect(targets).toContain('survival/level.dat');
  expect(targets).toContain('survival/DIM-1/data.dat');
  expect(targets).toContain('survival_nether/DIM-1/data.dat');
  expect(targets.some((t) => t.includes('.jar') || t.includes('.sh'))).toBe(false);
});

test('singleplayer folder renamed; nested whole-server zip picks world', async () => {
  const single = await scan([
    { name: 'My Save/level.dat', data: levelDat() },
    { name: 'My Save/region/r.0.0.mca', data: 'r' },
    { name: 'My Save/DIM1/data.dat', data: 'end' },
  ]);
  expect(single.plan.summary.sourceName).toBe('My Save');
  expect(single.plan.entries.map((e) => e.targetPath))
    .toContain('world/DIM1/data.dat');

  const nested = await scan([
    { name: 'backup-2026/world/level.dat', data: levelDat() },
    { name: 'backup-2026/world/region/r.0.0.mca', data: 'r' },
    { name: 'backup-2026/plugins/Foo.jar', data: 'jar' },
    { name: 'backup-2026/world_nether/DIM-1/data.dat', data: 'n' },
  ]);
  expect(nested.plan.summary.targetPaths).toEqual(['world', 'world_nether']);
});

test('ambiguous multiple worlds refused; named target wins with warning', async () => {
  const error = await scanError([
    { name: 'alpha/level.dat', data: levelDat() },
    { name: 'beta/level.dat', data: levelDat() },
  ]);
  expect(error.code).toBe('invalid');
  expect(error.message).toContain('nhiều world');

  const { plan } = await scan([
    { name: 'world/level.dat', data: levelDat() },
    { name: 'old-world/level.dat', data: levelDat() },
  ]);
  expect(plan.summary.otherWorlds).toEqual(['old-world']);
  expect(plan.summary.warnings).toContain('other-worlds');
});

test('no level.dat / nether-only / bedrock refused plainly', async () => {
  expect((await scanError([{ name: 'readme.txt', data: 'hi' }])).code)
    .toBe('no-world');
  expect((await scanError([
    { name: 'world_nether/level.dat', data: levelDat() },
  ])).code).toBe('no-world');
  const bedrock = await scanError([
    { name: 'MyWorld/level.dat', data: Buffer.from([10, 0, 0, 0, 1, 2, 3, 4]) },
    { name: 'MyWorld/db/000001.log', data: 'ldb' },
    { name: 'MyWorld/levelname.txt', data: 'MyWorld' },
  ]);
  expect(bedrock.code).toBe('bedrock');
  expect(bedrock.message).toContain('Bedrock');
  const corrupt = await scanError([
    { name: 'world/level.dat', data: 'not-gzip' },
  ]);
  expect(corrupt.code).toBe('invalid');
});

test('traversal, absolute, symlink, special, encrypted refused anywhere', async () => {
  const base = [{ name: 'world/level.dat', data: levelDat() }];
  for (const evil of [
    { name: '../evil.txt', data: 'x' },
    { name: 'world/../../evil.txt', data: 'x' },
    { name: '..\\evil.txt', data: 'x' },
    { name: '/etc/passwd', data: 'x' },
    { name: 'C:/windows/evil.txt', data: 'x' },
    { name: 'world/link', data: '/etc', mode: 0o120777 },
    { name: 'plugins/link', data: '/etc', mode: 0o120777 },
    { name: 'world/fifo', data: '', mode: 0o010644 },
    { name: 'world/secret.dat', data: 'x', flags: 0x1 },
  ]) {
    const error = await scanError([...base, evil]);
    expect(error.code).toBe('invalid');
  }
});

test('duplicates, case collisions, file-under-file refused', async () => {
  const base = [{ name: 'world/level.dat', data: levelDat() }];
  expect((await scanError([...base,
    { name: 'world/region/r.0.0.mca', data: 'a' },
    { name: 'world/region/r.0.0.mca', data: 'b' },
  ])).message).toContain('trùng lặp');
  expect((await scanError([...base,
    { name: 'world/Data/x.dat', data: 'a' },
    { name: 'world/data/y.dat', data: 'b' },
  ])).code).toBe('invalid');
  expect((await scanError([...base,
    { name: 'world/region', data: 'file-not-dir' },
    { name: 'world/region/r.0.0.mca', data: 'b' },
  ])).code).toBe('invalid');
});

test('jar/script/executable/secret inside world refused; ignored outside', async () => {
  const base = [{ name: 'world/level.dat', data: levelDat() }];
  for (const evil of [
    { name: 'world/evil.jar', data: 'jar' },
    { name: 'world/datapacks/evil.jar', data: 'jar' },
    { name: 'world/run.sh', data: '#!/bin/sh' },
    { name: 'world/tool.exe', data: 'MZ' },
    { name: 'world/.env', data: 'TOKEN=x' },
  ]) {
    expect((await scanError([...base, evil])).code).toBe('invalid');
  }
  /* Same files outside the world are ignored, not imported. */
  const { plan } = await scan([...base,
    { name: 'plugins/Foo.jar', data: 'jar' },
    { name: 'start.sh', data: '#!/bin/sh' },
  ]);
  expect(plan.summary.ignoredCount).toBe(2);
});

test('unsupported compression method refused for imported entries', async () => {
  const error = await scanError([
    { name: 'world/level.dat', data: levelDat() },
    { name: 'world/region/r.0.0.mca', data: 'raw', method: 12 },
  ]);
  expect(error.message).toContain('cách nén');
});

test('caps: entries, total bytes, ratio bomb, file size', async () => {
  const base = [{ name: 'world/level.dat', data: levelDat() }];
  expect((await scanError([...base,
    { name: 'world/a.dat', data: 'a' },
    { name: 'world/b.dat', data: 'b' },
  ], 'world', { ...caps, maxEntries: 2 })).code).toBe('too-large');

  expect((await scanError([...base,
    { name: 'world/region/r.0.0.mca', data: Buffer.alloc(2 * 1024 * 1024, 3) },
  ], 'world', { ...caps, maxTotalBytes: 1024 * 1024 })).code).toBe('too-large');

  /* One hyper-compressible file: ratio bomb guard. */
  const bomb = await scanError([...base,
    { name: 'world/region/r.0.0.mca', data: Buffer.alloc(64 * 1024 * 1024, 0) },
  ]);
  expect(bomb.code).toBe('too-large');
  expect(bomb.message).toContain('zip bomb');

  const path = zipPath();
  writeFileSync(path, buildZip(base));
  await expect(scanWorldZip(path, { ...caps, maxFileBytes: 10 }, 'world'))
    .rejects.toThrow(/vượt quá giới hạn/);
});

test('header lies: CD name/size/crc mismatch and truncation refused', async () => {
  expect((await scanError([
    { name: 'world/level.dat', data: levelDat(), cdName: 'world/other.dat' },
  ])).code).toBe('invalid');
  expect((await scanError([
    { name: 'world/level.dat', data: levelDat(), cdSize: 12345 },
  ])).code).toBe('invalid');

  const good = buildZip([{ name: 'world/level.dat', data: levelDat() }]);
  expect((await scanError(good.subarray(0, good.length - 30))).code)
    .toBe('invalid');
  expect((await scanError(Buffer.from('not a zip at all, just text'))).code)
    .toBe('invalid');
});

test('zip64 entries + zip64 EOCD and data descriptors scan fine', async () => {
  const path = zipPath();
  writeFileSync(path, buildZip([
    { name: 'world/level.dat', data: levelDat(), zip64: true },
    { name: 'world/region/r.0.0.mca', data: 'region', dataDescriptor: true },
  ], { zip64Eocd: true }));
  const plan = await scanWorldZip(path, caps, 'world');
  expect(plan.summary.fileCount).toBe(2);
  expect(plan.summary.levelName).toBe('My World');
});

test('conversion round-trip through agent restore; CRC lie fails first', async () => {
  const agent = await import('../agent/agent');
  const { path, plan } = await scan([
    { name: 'world/level.dat', data: levelDat() },
    { name: 'world/region/r.0.0.mca', data: Buffer.alloc(8192, 9) },
    { name: 'world/playerdata/abc.dat', data: 'player-bytes' },
    { name: 'world/empty.dat', data: '' },
    { name: 'world_nether/DIM-1/data.dat', data: 'nether-bytes' },
    { name: 'plugins/Foo.jar', data: 'jar' },
  ]);
  const tarPath = join(workDir, 'converted.tar.gz');
  const progress: number[] = [];
  const converted = await convertWorldZipToTarGz(
    path, plan, tarPath, caps, (done) => progress.push(done));
  expect(converted.files).toBe(5);
  expect(progress.at(-1)).toBe(5);

  const scanned = await scanTarGz(tarPath, {
    maxFileBytes: 1024 ** 3, maxManifestBytes: 1024,
    maxEntries: 1000, maxTotalBytes: 1024 ** 3, maxDepth: 64,
  });
  expect(scanned.entries.map((e) => e.path)).toContain('world/level.dat');
  expect(scanned.entries.some((e) => e.path.includes('.jar'))).toBe(false);
  expect(scanned.entries.filter((e) => e.type === 'file')
    .every((e) => (e.mode & 0o111) === 0)).toBe(true);

  /* Real agent restore into a server dir with a stale world: the
     imported paths replace, untouched paths stay. */
  const serverDir = join(workDir, 'server');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(join(serverDir, 'world', 'region'), { recursive: true });
  mkdirSync(join(serverDir, 'plugins'), { recursive: true });
  writeFileSync(join(serverDir, 'world', 'stale.dat'), 'stale');
  writeFileSync(join(serverDir, 'plugins', 'Keep.jar'), 'keep');
  const result = await agent.restoreBackupArchiveWithin(
    serverDir, readFileSync(tarPath), plan.summary.targetPaths, {});
  expect(result.files).toBe(5);
  expect(existsSync(join(serverDir, 'world', 'stale.dat'))).toBe(false);
  expect(readFileSync(join(serverDir, 'world', 'playerdata', 'abc.dat'), 'utf8'))
    .toBe('player-bytes');
  expect(readFileSync(join(serverDir, 'world_nether', 'DIM-1', 'data.dat'), 'utf8'))
    .toBe('nether-bytes');
  expect(readFileSync(join(serverDir, 'plugins', 'Keep.jar'), 'utf8')).toBe('keep');

  /* CRC lie in CD (local header carries the same lie via descriptor
     path): scan passes structure, conversion must refuse. */
  const liePath = zipPath();
  const region = Buffer.from('region-bytes-here');
  writeFileSync(liePath, buildZip([
    { name: 'world/level.dat', data: levelDat() },
    {
      name: 'world/region/r.0.0.mca', data: region,
      cdCrc: (crc32(region) ^ 0xff) >>> 0, dataDescriptor: true,
    },
  ]));
  const liePlan = await scanWorldZip(liePath, caps, 'world');
  await expect(convertWorldZipToTarGz(
    liePath, liePlan, join(workDir, 'lie.tar.gz'), caps))
    .rejects.toThrow(/checksum/);
});

/* --- bughunt20 adversarial regressions --- */

test('bughunt20: scan of 50k entries is not quadratic', async () => {
  const entries: FixtureEntry[] = [{ name: 'world/level.dat', data: levelDat() }];
  for (let i = 0; i < 50_000; i += 1) {
    entries.push({ name: `world/region/f${i}.dat`, data: 'x' });
  }
  const started = Date.now();
  const { plan } = await scan(entries);
  expect(plan.summary.fileCount).toBe(50_001);
  /* Pre-fix structural check iterated every seen path per file
     (~40s+ at this size, blocking the panel event loop). */
  expect(Date.now() - started).toBeLessThan(15_000);
});

test('bughunt20: empty dimension sibling does not wipe existing nether', async () => {
  const { plan } = await scan([
    { name: 'world/level.dat', data: levelDat() },
    { name: 'world/region/r.0.0.mca', data: 'r' },
    { name: 'world_nether/', data: '' },
    { name: 'world_the_end/session.lock', data: 'lock' },
  ]);
  expect(plan.summary.targetPaths).toEqual(['world']);
  expect(plan.summary.dimensions.nether).toBe(false);
  expect(plan.summary.dimensions.end).toBe(false);
});

test('bughunt20: session.lock directory subtree is dropped', async () => {
  const { plan } = await scan([
    { name: 'world/level.dat', data: levelDat() },
    { name: 'world/session.lock/evil.dat', data: 'x' },
    { name: 'world/region/r.0.0.mca', data: 'r' },
  ]);
  expect(plan.entries.map((e) => e.targetPath)
    .some((t) => t.includes('session.lock'))).toBe(false);
  expect(plan.summary.warnings).toContain('session-lock');
});

test('bughunt20: segment >255 bytes and target depth >64 refused at scan', async () => {
  const base = [{ name: 'world/level.dat', data: levelDat() }];
  expect((await scanError([...base,
    { name: `world/${'a'.repeat(256)}.dat`, data: 'x' },
  ])).code).toBe('invalid');
  expect((await scanError([...base,
    { name: `world/${'é'.repeat(130)}.dat`, data: 'x' },
  ])).code).toBe('invalid');
  /* Root layout: source depth 64 becomes target depth 65, past the
     agent restore depth cap — must fail at preview, not after stop. */
  const deep = await scanError([
    { name: 'level.dat', data: levelDat() },
    { name: `region/${'a/'.repeat(62)}b.dat`, data: 'x' },
  ]);
  expect(deep.code).toBe('too-large');
});

test('bughunt20: synthesized tar dirs count against the entry cap', async () => {
  const error = await scanError([
    { name: 'world/level.dat', data: levelDat() },
    { name: 'world/a/b/c/d/e/f.dat', data: 'x' },
    { name: 'world/g/h/i/j/k.dat', data: 'x' },
  ], 'world', { ...caps, maxEntries: 10 });
  expect(error.code).toBe('too-large');
});

test('bughunt20: corrupt deflate level.dat is a typed invalid error', async () => {
  const path = zipPath();
  const entries = [{ name: 'world/level.dat', data: levelDat() }];
  const zip = buildZip(entries);
  /* Flip bytes inside the deflate payload (after local header+name). */
  const nameAt = zip.indexOf('world/level.dat');
  const dataAt = nameAt + 'world/level.dat'.length;
  zip[dataAt] = 0xff; zip[dataAt + 1] = 0xff; zip[dataAt + 2] = 0xff;
  writeFileSync(path, zip);
  const error = await scanWorldZip(path, caps, 'world')
    .then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(WorldImportError);
  expect((error as WorldImportError).code).toBe('invalid');
});

test('bughunt20: oversized level.dat refused before inflating into RAM', async () => {
  const error = await scanError([
    { name: 'world/level.dat', data: Buffer.alloc(65 * 1024 * 1024, 0) },
  ]);
  expect(error.code).toBe('too-large');
});

test('bughunt20: conversion output stream error rejects, never crashes', async () => {
  const { path, plan } = await scan([
    { name: 'world/level.dat', data: levelDat() },
    { name: 'world/region/r.0.0.mca', data: Buffer.alloc(8192, 9) },
  ]);
  await expect(convertWorldZipToTarGz(
    path, plan, join(workDir, 'missing-dir', 'out.tar.gz'), caps))
    .rejects.toBeInstanceOf(WorldImportError);
});
