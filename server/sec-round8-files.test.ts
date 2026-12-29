import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, gzipSync } from 'node:zlib';

/**
 * Security round 8 (uploads/downloads/archives + image/media):
 * - Docker archive read must not return partial/wrong-file content;
 * - Docker staging rename enforces editor version / create-only;
 * - upload names refuse bidi/reserved/trailing-dot spoofing and
 *   unicode-fold duplicates inside one batch;
 * - tar filter stream errors reject instead of crashing the panel;
 * - pax records that change extraction semantics are refused;
 * - nested datapack/resourcepack zips (world import + .micasnap)
 *   are scanned for inner zip bombs / traversal;
 * - Modrinth image proxy: SVG dimension/unit bypasses, active SVG
 *   content beyond <script>, animated-frame decode bombs, poisoned
 *   legacy cache rows, and a bounded upstream fetch queue.
 */

const workDir = mkdtempSync(join(tmpdir(), 'micahost-sec8-'));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));
let seq = 0;
const tmp = (suffix: string) => join(workDir, `case-${++seq}${suffix}`);
const enc = new TextEncoder();
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

/* ---------------- Docker archive read ---------------- */

test('parseTarFirstFile refuses truncated and non-regular first entries', async () => {
  const { buildTarArchive, parseTarFirstFile } = await import('./docker');
  const full = buildTarArchive('config.yml', enc.encode('a'.repeat(1000)));
  // Header declares 1000 bytes, body carries 100: partial content
  // must not reach the editor (saving it would truncate the file).
  expect(parseTarFirstFile(full.subarray(0, 512 + 100))).toBeNull();
  expect(parseTarFirstFile(full)?.length).toBe(1000);

  const tarEntry = (name: string, data: Buffer, type: string) => {
    const h = Buffer.alloc(512);
    h.write(name, 0, 'utf8');
    const oct = (off: number, len: number, v: number) =>
      h.write(v.toString(8).padStart(len - 1, '0'), off, 'ascii');
    oct(100, 8, 0o644); oct(124, 12, data.length); oct(136, 12, 0);
    h.fill(0x20, 148, 156); h.write(type, 156, 'ascii');
    h.write('ustar\0', 257, 'ascii');
    let sum = 0; for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0'), 148, 'ascii');
    const pad = Buffer.alloc((512 - (data.length % 512)) % 512);
    return Buffer.concat([h, data, pad]);
  };
  // A symlink/hardlink first entry must not yield the NEXT file.
  for (const type of ['1', '2', '3', '4', '6', '7']) {
    const archive = Buffer.concat([
      tarEntry('link.yml', Buffer.alloc(0), type),
      tarEntry('other.yml', Buffer.from('WRONG'), '0'),
      Buffer.alloc(1024),
    ]);
    expect(parseTarFirstFile(archive)).toBeNull();
  }
});

/* ---------------- Docker rename precondition ---------------- */

test('docker rename-replace script enforces expected version + create-only', async () => {
  const { DOCKER_RENAME_REPLACE_SCRIPT } = await import('./docker');
  const root = mkdtempSync(join(workDir, 'rename-'));
  const run = (from: string, to: string, expected = '', createOnly = '') => {
    try {
      return execFileSync('/bin/sh',
        ['-c', DOCKER_RENAME_REPLACE_SCRIPT, 'sh', from, to, root, expected, createOnly],
        { encoding: 'utf8' });
    } catch (error) {
      return String((error as { stdout?: string }).stdout ?? '');
    }
  };
  writeFileSync(join(root, 'config.yml'), 'v2-important');
  writeFileSync(join(root, '.tmp1'), 'stale-edit');
  // Stale version: refused, destination untouched, staging kept.
  expect(run(join(root, '.tmp1'), join(root, 'config.yml'), sha('v1')))
    .toContain('__STALE__');
  expect(readFileSync(join(root, 'config.yml'), 'utf8')).toBe('v2-important');
  // Matching version: swaps.
  expect(run(join(root, '.tmp1'), join(root, 'config.yml'), sha('v2-important')))
    .toContain('__OK__');
  expect(readFileSync(join(root, 'config.yml'), 'utf8')).toBe('stale-edit');
  // Create-only over an existing file: refused.
  writeFileSync(join(root, '.tmp2'), '');
  expect(run(join(root, '.tmp2'), join(root, 'config.yml'), '', '1'))
    .toContain('__EXISTS__');
  expect(readFileSync(join(root, 'config.yml'), 'utf8')).toBe('stale-edit');
  // Expected version but destination deleted meanwhile: stale, no resurrect.
  writeFileSync(join(root, '.tmp3'), 'edit');
  expect(run(join(root, '.tmp3'), join(root, 'gone.yml'), sha('x')))
    .toContain('__STALE__');
  expect(existsSync(join(root, 'gone.yml'))).toBe(false);
});

/* ---------------- upload names ---------------- */

test('upload file names refuse spoofing shapes; fold key catches unicode dupes', async () => {
  const { validateUploadFileName, uploadNameFoldKey } = await import('./upload-name');
  expect(validateUploadFileName('plugin.jar')).toBe('plugin.jar');
  expect(validateUploadFileName('cấu hình.yml')).toBe('cấu hình.yml');
  for (const bad of [
    'evil\u202egnp.jar', // bidi override spoof
    'evil\u200b.jar', // zero-width
    'CON', 'con.txt', 'aux.yml', 'lpt1', // Windows reserved
    'file.txt ', 'file.txt.', ' file.txt', // trailing/leading trim tricks
    '.mica-tmp-deadbeef', // panel staging namespace
    'a/b.jar', 'a\\b.jar', '..', '.', '',
  ]) {
    expect(validateUploadFileName(bad)).toBeNull();
  }
  // NFC vs NFD spellings of the same visible name fold together.
  expect(uploadNameFoldKey('cấu.yml')).toBe(uploadNameFoldKey('ca\u0302\u0301u.yml'));
  expect(uploadNameFoldKey('Config.YML')).toBe(uploadNameFoldKey('config.yml'));
});

/* ---------------- tar filter / pax ---------------- */

function tarEntry(name: string, data: Buffer, type = '0'): Buffer {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0, 'utf8');
  const oct = (off: number, len: number, v: number) =>
    h.write(v.toString(8).padStart(len - 1, '0'), off, 'ascii');
  oct(100, 8, 0o644); oct(108, 8, 0); oct(116, 8, 0);
  oct(124, 12, data.length); oct(136, 12, 0);
  h.fill(0x20, 148, 156); h.write(type, 156, 'ascii');
  h.write('ustar\0', 257, 'ascii'); h.write('00', 263, 'ascii');
  let sum = 0; for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0'), 148, 'ascii');
  h[154] = 0; h[155] = 0x20;
  const pad = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([h, data, pad]);
}
function paxEntry(records: string[]): Buffer {
  const body = records.map((r) => {
    const rec = ` ${r}\n`;
    const bytes = Buffer.byteLength(rec);
    let len = bytes + String(bytes).length;
    while (String(len).length + bytes !== len) len = String(len).length + bytes;
    return `${len}${rec}`;
  }).join('');
  return tarEntry('pax-header', Buffer.from(body), 'x');
}
const tarGz = (...parts: Buffer[]) =>
  gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));

test('filterTarGz rejects on output stream error instead of crashing', async () => {
  const { filterTarGz, DEFAULT_SNAP_CAPS } = await import('./micasnap-format');
  const input = tmp('.tar.gz');
  writeFileSync(input, tarGz(tarEntry('world/level.dat', Buffer.from('lvl'))));
  // Output inside a directory that does not exist: the write stream
  // errors asynchronously (ENOSPC class). It must reject the promise,
  // not emit an unhandled 'error' that kills the panel process.
  await expect(filterTarGz(input, join(workDir, 'no-such-dir', 'out.tar.gz'),
    () => true, DEFAULT_SNAP_CAPS)).rejects.toThrow();
});

test('snap scan refuses pax records that change extraction semantics', async () => {
  const { scanTarGz, DEFAULT_SNAP_CAPS } = await import('./micasnap-format');
  for (const record of ['size=999999', 'linkpath=/etc/passwd', 'GNU.sparse.major=1']) {
    const input = tmp('.tar.gz');
    writeFileSync(input, tarGz(
      paxEntry(['path=world/level.dat', record]),
      tarEntry('world/level.dat', Buffer.from('tiny')),
    ));
    await expect(scanTarGz(input, DEFAULT_SNAP_CAPS)).rejects.toThrow();
  }
});

/* ---------------- nested datapack zip ---------------- */

interface ZipFixture { name: string; data: Buffer | string; mode?: number }
function buildZip(entries: ZipFixture[], crc32: (b: Uint8Array) => number): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const method = data.length ? 8 : 0;
    const compressed = method === 8 ? deflateRawSync(data) : data;
    const crc = crc32(data);
    const name = Buffer.from(entry.name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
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
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(((entry.mode ?? 0o100644) << 16) >>> 0, 38);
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

function levelDat(): Buffer {
  const str = (value: string) => {
    const bytes = Buffer.from(value, 'utf8');
    const head = Buffer.alloc(2);
    head.writeUInt16BE(bytes.length, 0);
    return Buffer.concat([head, bytes]);
  };
  const named = (type: number, tagName: string, payload: Buffer) =>
    Buffer.concat([Buffer.from([type]), str(tagName), payload]);
  const int = (value: number) => {
    const b = Buffer.alloc(4); b.writeInt32BE(value, 0); return b;
  };
  const compound = (...children: Buffer[]) =>
    Buffer.concat([...children, Buffer.from([0])]);
  const data = compound(named(8, 'LevelName', str('W')), named(3, 'DataVersion', int(4189)));
  return gzipSync(named(10, '', compound(named(10, 'Data', data))));
}

test('world import scans nested datapack zips for inner bombs/traversal', async () => {
  const { scanWorldZip, DEFAULT_WORLD_ZIP_CAPS, crc32 } =
    await import('./world-import-format');
  // Inner zip: 300MB of zeros deflates to ~300KB. The outer world zip
  // only sees a small datapack file; Minecraft would inflate the
  // inner archive on load.
  const innerBomb = buildZip(
    [{ name: 'data/x/functions/big.mcfunction', data: Buffer.alloc(300 * 1024 * 1024) }],
    crc32);
  const bombPath = tmp('.zip');
  writeFileSync(bombPath, buildZip([
    { name: 'world/level.dat', data: levelDat() },
    { name: 'world/datapacks/evil.zip', data: innerBomb },
  ], crc32));
  await expect(scanWorldZip(bombPath, DEFAULT_WORLD_ZIP_CAPS, 'world'))
    .rejects.toThrow();

  const innerTraversal = buildZip(
    [{ name: '../evil.mcfunction', data: 'say hi' }], crc32);
  const travPath = tmp('.zip');
  writeFileSync(travPath, buildZip([
    { name: 'world/level.dat', data: levelDat() },
    { name: 'world/datapacks/evil.zip', data: innerTraversal },
  ], crc32));
  await expect(scanWorldZip(travPath, DEFAULT_WORLD_ZIP_CAPS, 'world'))
    .rejects.toThrow();

  // A normal small datapack still imports.
  const innerGood = buildZip([
    { name: 'pack.mcmeta', data: '{"pack":{"pack_format":48,"description":"x"}}' },
    { name: 'data/x/functions/hello.mcfunction', data: 'say hello' },
  ], crc32);
  const goodPath = tmp('.zip');
  writeFileSync(goodPath, buildZip([
    { name: 'world/level.dat', data: levelDat() },
    { name: 'world/datapacks/good.zip', data: innerGood },
  ], crc32));
  const plan = await scanWorldZip(goodPath, DEFAULT_WORLD_ZIP_CAPS, 'world');
  expect(plan.summary.datapacks).toBe(1);
});

test('micasnap scan scans nested datapack/resourcepack zips', async () => {
  const { scanTarGz, DEFAULT_SNAP_CAPS } = await import('./micasnap-format');
  const { crc32 } = await import('./world-import-format');
  const innerBomb = buildZip(
    [{ name: 'assets/x/textures/big.png', data: Buffer.alloc(300 * 1024 * 1024) }],
    crc32);
  const input = tmp('.tar.gz');
  writeFileSync(input, tarGz(
    tarEntry('resourcepacks/evil.zip', innerBomb),
  ));
  await expect(scanTarGz(input, DEFAULT_SNAP_CAPS)).rejects.toThrow();
});

/* ---------------- Modrinth images: SVG + frames ---------------- */

test('SVG dimension parsing cannot be bypassed with units/notation', async () => {
  const { parseImageDimensions } = await import('./modrinth-images');
  const dims = (svg: string) => parseImageDimensions(enc.encode(svg), 'image/svg+xml');
  // Scientific notation and physical units are real SVG lengths.
  expect(dims('<svg width="1e6" height="1e6"></svg>'))
    .toEqual({ width: 1_000_000, height: 1_000_000 });
  const cm = dims('<svg width="100000cm" height="100000cm"></svg>');
  expect(cm!.width).toBeGreaterThan(1_000_000);
  expect(dims('<svg width=" 999999" height="999999 "></svg>'))
    .toEqual({ width: 999999, height: 999999 });
  // One declared dimension + viewBox aspect derives the other.
  const oneSide = dims('<svg width="999999" viewBox="0 0 10 10"></svg>');
  expect(oneSide!.width).toBe(999999);
  expect(oneSide!.height).toBe(999999);
  // Percentage-only with a huge viewBox still declares a huge canvas.
  const pct = dims('<svg width="100%" height="100%" viewBox="0 0 999999 999999"></svg>');
  expect(pct!.width).toBe(999999);
  // Ordinary icon still parses.
  expect(dims('<svg width="96" height="96" viewBox="0 0 96 96"></svg>'))
    .toEqual({ width: 96, height: 96 });
});

test('SVG active content beyond script tags is detected', async () => {
  const { svgHasActiveContent } = await import('./modrinth-images');
  const active = (svg: string) => svgHasActiveContent(enc.encode(svg));
  expect(active('<svg><animate onbegin="alert(1)"/></svg>')).toBe(true);
  expect(active('<svg><a href="https://evil.example/"><rect/></a></svg>')).toBe(true);
  expect(active('<svg><image href="https://evil.example/x.png"/></svg>')).toBe(true);
  expect(active('<svg><use href="https://evil.example/s.svg#x"/></svg>')).toBe(true);
  expect(active('<svg><style>@import url(https://evil.example/x.css);</style></svg>')).toBe(true);
  expect(active('<svg><set attributeName="href" to="javascript:alert(1)"/></svg>')).toBe(true);
  expect(active('<svg><foreignObject><div>hi</div></foreignObject></svg>')).toBe(true);
  // Plain artwork with internal fragment refs stays allowed.
  expect(active('<svg><defs><path id="p" d="M0 0h10"/></defs><use href="#p"/></svg>'))
    .toBe(false);
});

test('animated frame counts are parsed for GIF/APNG/WebP', async () => {
  const { countAnimatedFrames } = await import('./modrinth-images');
  // GIF89a, 2x2 logical screen, N graphic-control + image blocks.
  const gifFrame = Buffer.from([
    0x21, 0xf9, 4, 0, 10, 0, 0, 0, // GCE
    0x2c, 0, 0, 0, 0, 2, 0, 2, 0, 0, // image descriptor
    2, 2, 0x44, 0x01, 0, // LZW min code + sub-block + terminator
  ]);
  const gif = Buffer.concat([
    Buffer.from('GIF89a'), Buffer.from([2, 0, 2, 0, 0, 0, 0]),
    ...Array.from({ length: 7 }, () => gifFrame),
    Buffer.from([0x3b]),
  ]);
  expect(countAnimatedFrames(gif, 'image/gif')).toBe(7);

  // PNG with acTL declaring 5000 frames.
  const pngChunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'ascii');
    return Buffer.concat([head, data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(96, 0); ihdr.writeUInt32BE(96, 4);
  const actl = Buffer.alloc(8);
  actl.writeUInt32BE(5000, 0); actl.writeUInt32BE(0, 4);
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr), pngChunk('acTL', actl), pngChunk('IEND', Buffer.alloc(0)),
  ]);
  expect(countAnimatedFrames(png, 'image/png')).toBe(5000);

  // WebP VP8X + ANIM + 3 ANMF chunks.
  const webpChunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.write(type, 0, 'ascii');
    head.writeUInt32LE(data.length, 4);
    return Buffer.concat([head, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
  };
  const vp8x = Buffer.alloc(10);
  vp8x[0] = 0x02; // animation flag
  const webpBody = Buffer.concat([
    Buffer.from('WEBP'), webpChunk('VP8X', vp8x), webpChunk('ANIM', Buffer.alloc(6)),
    webpChunk('ANMF', Buffer.alloc(16)), webpChunk('ANMF', Buffer.alloc(16)),
    webpChunk('ANMF', Buffer.alloc(16)),
  ]);
  const riff = Buffer.alloc(8);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(webpBody.length, 4);
  expect(countAnimatedFrames(Buffer.concat([riff, webpBody]), 'image/webp')).toBe(3);
  // Static images report 1 (or 0) frame, never a bomb.
  expect(countAnimatedFrames(png.subarray(0, 33), 'image/png')).toBeLessThanOrEqual(1);
});

/* ---------------- Modrinth images: cache + queue ---------------- */

const dbPath = join(workDir, 'images.sqlite');
const originalDbPath = process.env.MICAHOST_DB;
let images: typeof import('./modrinth-images');
let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  images = await import('./modrinth-images');
  images.ensureModrinthImageCacheSchema();
});
afterAll(() => {
  images?.setModrinthImageDepsForTests(null);
  closeDatabase?.();
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

const PNG_96 = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
  0, 0, 0, 96, 0, 0, 0, 96, 8, 6, 0, 0, 0,
]);

test('poisoned legacy cache row is not served; it refetches', async () => {
  const url = `https://cdn.modrinth.com/data/projLP/${'b'.repeat(40)}_96.png`;
  const urlHash = createHash('sha256').update(url).digest('hex');
  const now = Date.now();
  // Legacy row stored before dimension/active checks existed:
  // an SVG with script, labelled image/svg+xml, still unexpired.
  const evil = enc.encode(
    '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96">'
    + '<script>alert(1)</script></svg>');
  database().query(`INSERT OR REPLACE INTO modrinth_image_cache
    (url_hash, url, content_type, bytes, etag, fetched_at, expires_at, negative, accessed_at)
    VALUES (?, ?, 'image/svg+xml', ?, NULL, ?, ?, 0, ?)`)
    .run(urlHash, url, evil, now, now + 86_400_000, now);
  let fetches = 0;
  images.setModrinthImageDepsForTests({
    fetchMeta: (async () => {
      fetches += 1;
      return { status: 200, bytes: PNG_96, contentType: 'image/png', etag: null };
    }) as never,
    imageSpacingMs: 0,
  });
  const result = await images.getModrinthImage(url);
  expect(fetches).toBe(1);
  expect(result.contentType).toBe('image/png');
  expect(new TextDecoder().decode(result.bytes)).not.toContain('<script>');
});

test('upstream fetch queue wait is bounded (fallback, not a hang)', async () => {
  let releaseFetch: (() => void) | null = null;
  const blocker = new Promise<void>((resolve) => { releaseFetch = resolve; });
  let calls = 0;
  images.setModrinthImageDepsForTests({
    fetchMeta: (async () => {
      calls += 1;
      if (calls === 1) await blocker;
      return { status: 200, bytes: PNG_96, contentType: 'image/png', etag: null };
    }) as never,
    imageSpacingMs: 0,
    imageMaxConcurrent: 1,
    imageQueueWaitMs: 50,
  } as never);
  const url1 = `https://cdn.modrinth.com/data/projLP/${'c'.repeat(40)}_96.png`;
  const url2 = `https://cdn.modrinth.com/data/projLP/${'d'.repeat(40)}_96.png`;
  const first = images.getModrinthImage(url1);
  const second = await Promise.race([
    images.getModrinthImage(url2),
    new Promise<never>((_r, reject) =>
      setTimeout(() => reject(new Error('queue wait unbounded')), 5_000)),
  ]);
  // Second request gave up waiting and served the fallback tile.
  expect(second.fallback).toBe(true);
  releaseFetch!();
  const firstResult = await first;
  expect(firstResult.fallback).toBe(false);
});
