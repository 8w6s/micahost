import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-images-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
const T0 = Date.UTC(2026, 11, 26, 3, 0, 0);
let clock = T0;

let closeDatabase: typeof import('./accounts').closeDatabase;
let database: typeof import('./accounts').database;
let images: typeof import('./modrinth-images');
let recipes: typeof import('./egg-recipes');

/* Valid PNG header: signature + IHDR declaring 96x96. */
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, // IHDR chunk
  0, 0, 0, 96, 0, 0, 0, 96, 8, 6, 0, 0, 0,
]);
const HASH_ICON = `https://cdn.modrinth.com/data/projLP/${'a'.repeat(40)}_96.webp`;
/* Valid WebP VP8L header declaring 96x96. */
const WEBP = (() => {
  const bytes = new Uint8Array(25);
  bytes.set(new TextEncoder().encode('RIFF'), 0);
  bytes.set(new TextEncoder().encode('WEBP'), 8);
  bytes.set(new TextEncoder().encode('VP8L'), 12);
  bytes[20] = 0x2f;
  const bits = 95 | (95 << 14);
  bytes[21] = bits & 0xff;
  bytes[22] = (bits >> 8) & 0xff;
  bytes[23] = (bits >> 16) & 0xff;
  bytes[24] = (bits >> 24) & 0xff;
  return bytes;
})();

type FetchMeta = NonNullable<Parameters<typeof images.setModrinthImageDepsForTests>[0]>['fetchMeta'];
let fetchCalls: Array<{ url: string; cap: number; headers?: Record<string, string> }> = [];
function setFetch(impl: FetchMeta, extra: Record<string, unknown> = {}) {
  fetchCalls = [];
  images.setModrinthImageDepsForTests({
    fetchMeta: (async (url: string, cap: number, hosts?: ReadonlySet<string>,
      deadline?: number, opts?: { headers?: Record<string, string> }) => {
      fetchCalls.push({ url, cap, headers: opts?.headers });
      expect([...(hosts ?? [])]).toEqual(['cdn.modrinth.com']);
      return impl!(url, cap, hosts, deadline, opts);
    }) as never,
    now: () => clock,
    imageSpacingMs: 0,
    ...extra,
  } as never);
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ closeDatabase, database } = await import('./accounts'));
  images = await import('./modrinth-images');
  recipes = await import('./egg-recipes');
});

afterAll(() => {
  images.setModrinthImageDepsForTests(null);
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('allowlist: only cdn.modrinth.com/data image URLs, never fetched otherwise', async () => {
  setFetch(async () => { throw new Error('must not fetch'); });
  for (const bad of [
    'https://hangarcdn.papermc.io/plugins/x/icon.png',
    'https://cdn.modrinth.com.evil.example/data/x/icon.png',
    'http://cdn.modrinth.com/data/projLP/icon.png',
    'https://cdn.modrinth.com/data/projLP/versions/v1/plugin.jar',
    'https://cdn.modrinth.com/data/projLP/icon.png?x=1',
    'https://user@cdn.modrinth.com/data/projLP/icon.png',
    'not a url',
    '',
  ]) {
    expect(images.parseModrinthImageUrl(bad)).toBeNull();
    const result = await images.getModrinthImage(bad);
    expect(result.status).toBe(400);
    expect(result.fallback).toBe(true);
  }
  expect(fetchCalls).toHaveLength(0);
  expect(images.modrinthImageProxyUrl(HASH_ICON))
    .toBe(`/api/addon-image?u=${encodeURIComponent(HASH_ICON)}`);
  expect(images.modrinthImageProxyUrl('https://example.com/x.png')).toBeNull();
});

test('icon fetch validates type+sniff, caps at 512KB, caches hash URL 30d', async () => {
  clock = T0;
  setFetch(async () => ({
    status: 200, bytes: WEBP, contentType: 'image/webp', etag: '"abc"',
  }));
  const first = await images.getModrinthImage(HASH_ICON);
  expect(first.status).toBe(200);
  expect(first.fallback).toBe(false);
  expect(first.contentType).toBe('image/webp');
  expect(first.cacheControl).toContain('immutable');
  expect(fetchCalls[0].cap).toBe(images.MODRINTH_ICON_MAX_BYTES);

  clock = T0 + 29 * 86_400_000;
  const cached = await images.getModrinthImage(HASH_ICON);
  expect(cached.bytes).toEqual(WEBP);
  expect(fetchCalls).toHaveLength(1);
});

test('gallery cap is 2MB; non-image or sniff mismatch falls back + negative-caches', async () => {
  clock = T0;
  const gallery = 'https://cdn.modrinth.com/data/projLP/images/shot.png';
  setFetch(async () => ({
    status: 200, bytes: new TextEncoder().encode('<html>nope</html>'),
    contentType: 'image/png', etag: null,
  }));
  const result = await images.getModrinthImage(gallery);
  expect(result.fallback).toBe(true);
  /* Gallery failures are 404 so the UI hides the element instead of
     showing the fallback tile stretched as a banner. */
  expect(result.status).toBe(404);
  expect(result.contentType).toBe('image/svg+xml');
  expect(fetchCalls[0].cap).toBe(images.MODRINTH_GALLERY_MAX_BYTES);
  const again = await images.getModrinthImage(gallery);
  expect(again.fallback).toBe(true);
  expect(fetchCalls).toHaveLength(1);

  const html = 'https://cdn.modrinth.com/data/projLP/images/page.png';
  setFetch(async () => ({
    status: 200, bytes: PNG, contentType: 'text/html', etag: null,
  }));
  expect((await images.getModrinthImage(html)).fallback).toBe(true);
});

test('mutable icon.png revalidates with ETag after 1d; 304 extends TTL', async () => {
  clock = T0;
  const icon = 'https://cdn.modrinth.com/data/projDyn/icon.png';
  let call = 0;
  setFetch(async () => {
    call += 1;
    return call === 1
      ? { status: 200, bytes: PNG, contentType: 'image/png', etag: '"v1"' }
      : { status: 304, bytes: new Uint8Array(0), contentType: null, etag: '"v1"' };
  });
  const first = await images.getModrinthImage(icon);
  expect(first.cacheControl).toBe('private, max-age=86400');
  clock = T0 + 2 * 86_400_000;
  const revalidated = await images.getModrinthImage(icon);
  expect(revalidated.bytes).toEqual(PNG);
  expect(fetchCalls[1].headers?.['if-none-match']).toBe('"v1"');
  clock = T0 + 2 * 86_400_000 + 3_600_000;
  await images.getModrinthImage(icon);
  expect(fetchCalls).toHaveLength(2);
});

test('stale-if-error serves expired copy; 404 negative-caches; cold failure falls back', async () => {
  clock = T0;
  const icon = 'https://cdn.modrinth.com/data/projStale/icon.png';
  let fail = false;
  setFetch(async () => {
    if (fail) throw new recipes.RecipeArtifactError('HTTP 502', { status: 502 });
    return { status: 200, bytes: PNG, contentType: 'image/png', etag: null };
  });
  await images.getModrinthImage(icon);
  clock = T0 + 3 * 86_400_000;
  fail = true;
  const stale = await images.getModrinthImage(icon);
  expect(stale.fallback).toBe(false);
  expect(stale.bytes).toEqual(PNG);
  clock = T0 + 30 * 86_400_000;
  expect((await images.getModrinthImage(icon)).fallback).toBe(true);

  clock = T0;
  const gone = 'https://cdn.modrinth.com/data/projGone/icon.png';
  setFetch(async () => {
    throw new recipes.RecipeArtifactError('HTTP 404', { status: 404 });
  });
  expect((await images.getModrinthImage(gone)).fallback).toBe(true);
  expect((await images.getModrinthImage(gone)).fallback).toBe(true);
  expect(fetchCalls).toHaveLength(1);
});

test('LRU byte cap evicts oldest entries', async () => {
  clock = T0;
  const big = new Uint8Array(600);
  big.set(PNG, 0);
  setFetch(async () => ({
    status: 200, bytes: big, contentType: 'image/png', etag: null,
  }), { cacheMaxBytes: 1000 });
  await images.getModrinthImage('https://cdn.modrinth.com/data/projA/icon.png');
  clock = T0 + 1000;
  await images.getModrinthImage('https://cdn.modrinth.com/data/projB/icon.png');
  clock = T0 + 2000;
  await images.getModrinthImage('https://cdn.modrinth.com/data/projB/icon.png');
  expect(fetchCalls).toHaveLength(2);
  await images.getModrinthImage('https://cdn.modrinth.com/data/projA/icon.png');
  expect(fetchCalls).toHaveLength(3);
});

/* ---------------- bughunt10 regressions ---------------- */

test('M1: negative results are memory-only and count-capped (no DB rows)', async () => {
  clock = T0;
  setFetch(async () => {
    throw new recipes.RecipeArtifactError('HTTP 404', { status: 404 });
  }, { negativeMaxEntries: 50 });
  for (let i = 0; i < 300; i += 1) {
    const result = await images.getModrinthImage(
      `https://cdn.modrinth.com/data/enum${i}/icon.png`);
    expect(result.fallback).toBe(true);
  }
  expect(fetchCalls).toHaveLength(300);
  const rows = database().query<{ n: number }, []>(
    "SELECT COUNT(*) AS n FROM modrinth_image_cache WHERE url LIKE '%/enum%'",
  ).get()?.n ?? -1;
  expect(rows).toBe(0);
  /* Recent negative still cached in memory; the oldest was evicted
     by the count cap and refetches. */
  await images.getModrinthImage('https://cdn.modrinth.com/data/enum299/icon.png');
  expect(fetchCalls).toHaveLength(300);
  await images.getModrinthImage('https://cdn.modrinth.com/data/enum0/icon.png');
  expect(fetchCalls).toHaveLength(301);
});

test('M2: transient failures back off; stale-if-error does not refetch per load', async () => {
  clock = T0;
  const icon = 'https://cdn.modrinth.com/data/projBackoff/icon.png';
  let mode: 'ok' | 'fail' = 'ok';
  setFetch(async () => {
    if (mode === 'fail') throw new recipes.RecipeArtifactError('HTTP 502', { status: 502 });
    return { status: 200, bytes: PNG, contentType: 'image/png', etag: null };
  });
  await images.getModrinthImage(icon);
  clock = T0 + 3 * 86_400_000; // expired, inside stale-if-error window
  mode = 'fail';
  const stale = await images.getModrinthImage(icon);
  expect(stale.fallback).toBe(false);
  expect(stale.cacheControl).toBe('private, max-age=60'); // L1: not re-armed
  const again = await images.getModrinthImage(icon);
  expect(again.bytes).toEqual(PNG);
  expect(fetchCalls).toHaveLength(2); // backoff: no second upstream fetch
  clock += 61_000;
  await images.getModrinthImage(icon);
  expect(fetchCalls).toHaveLength(3); // backoff expired: retry allowed

  /* Cold transient failure: fallback with short max-age + backoff. */
  clock = T0;
  const cold = 'https://cdn.modrinth.com/data/projCold502/icon.png';
  setFetch(async () => {
    throw new recipes.RecipeArtifactError('HTTP 500', { status: 500 });
  });
  const first = await images.getModrinthImage(cold);
  expect(first.fallback).toBe(true);
  expect(first.cacheControl).toBe('private, max-age=60');
  await images.getModrinthImage(cold);
  expect(fetchCalls).toHaveLength(1);
});

test('M2: CDN 429 cools the host down and backs off', async () => {
  clock = T0;
  let calls = 0;
  setFetch(async () => {
    calls += 1;
    if (calls === 1) {
      throw new recipes.RecipeArtifactError('HTTP 429',
        { status: 429, rateLimitResetSeconds: 1 });
    }
    return { status: 200, bytes: PNG, contentType: 'image/png', etag: null };
  });
  const icon = 'https://cdn.modrinth.com/data/proj429/icon.png';
  expect((await images.getModrinthImage(icon)).fallback).toBe(true);
  expect((await images.getModrinthImage(icon)).fallback).toBe(true);
  expect(fetchCalls).toHaveLength(1);
  clock = T0 + 61_000; // memory backoff over; real 1s cooldown also lapses
  const recovered = await images.getModrinthImage(icon);
  expect(recovered.fallback).toBe(false);
  expect(fetchCalls).toHaveLength(2);
});

test('M2: global concurrency cap bounds simultaneous CDN fetches', async () => {
  clock = T0;
  let started = 0;
  const gates: Array<() => void> = [];
  setFetch(async () => {
    started += 1;
    await new Promise<void>((resolve) => gates.push(resolve));
    return { status: 200, bytes: PNG, contentType: 'image/png', etag: null };
  }, { imageMaxConcurrent: 2 });
  const pending = [0, 1, 2, 3].map((i) =>
    images.getModrinthImage(`https://cdn.modrinth.com/data/conc${i}/icon.png`));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(started).toBe(2);
  gates.splice(0).forEach((release) => release());
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(started).toBe(4);
  gates.splice(0).forEach((release) => release());
  const results = await Promise.all(pending);
  expect(results.every((r) => !r.fallback)).toBe(true);
});

test('M3: dimension caps reject decode bombs in every raster format + active SVG', async () => {
  clock = T0;
  const pngBomb = new Uint8Array(PNG);
  new DataView(pngBomb.buffer).setUint32(16, 100_000);
  new DataView(pngBomb.buffer).setUint32(20, 100_000);
  expect(images.parseImageDimensions(pngBomb, 'image/png'))
    .toEqual({ width: 100_000, height: 100_000 });
  const gifBomb = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
    0xff, 0xff, 0xff, 0xff, 0, 0, 0]);
  const jpegBomb = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8,
    0x27, 0x10, 0x27, 0x10, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  expect(images.parseImageDimensions(jpegBomb, 'image/jpeg'))
    .toEqual({ width: 10_000, height: 10_000 });
  const webpBomb = new Uint8Array(30);
  webpBomb.set(new TextEncoder().encode('RIFF'), 0);
  webpBomb.set(new TextEncoder().encode('WEBP'), 8);
  webpBomb.set(new TextEncoder().encode('VP8X'), 12);
  webpBomb[24] = 0xff; webpBomb[25] = 0xff; webpBomb[26] = 0x0f;
  webpBomb[27] = 0xff; webpBomb[28] = 0xff; webpBomb[29] = 0x0f;
  const cases: Array<[string, Uint8Array, string]> = [
    ['bombPng', pngBomb, 'image/png'],
    ['bombGif', gifBomb, 'image/gif'],
    ['bombJpg', jpegBomb, 'image/jpeg'],
    ['bombWebp', webpBomb, 'image/webp'],
    ['bombSvg', new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
      'image/svg+xml'],
    ['bombSvg2', new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>'),
      'image/svg+xml'],
  ];
  for (const [project, bytes, contentType] of cases) {
    setFetch(async () => ({ status: 200, bytes, contentType, etag: null }));
    const ext = contentType.split('/')[1].replace('svg+xml', 'svg').replace('jpeg', 'jpg');
    const result = await images.getModrinthImage(
      `https://cdn.modrinth.com/data/${project}/icon.${ext}`);
    expect(result.fallback).toBe(true);
  }
  /* A plain SVG icon (no active content) still serves. */
  setFetch(async () => ({
    status: 200,
    bytes: new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><rect width="96" height="96"/></svg>'),
    contentType: 'image/svg+xml', etag: null,
  }));
  const svg = await images.getModrinthImage(
    'https://cdn.modrinth.com/data/plainSvg/icon.svg');
  expect(svg.fallback).toBe(false);
});

test('L1/L2/L8: anchored hash test, redirect path re-check, jpg + stray 304', async () => {
  clock = T0;
  let seenValidate: ((url: string) => boolean) | undefined;
  images.setModrinthImageDepsForTests({
    fetchMeta: (async (_url: string, _cap: number, _hosts?: ReadonlySet<string>,
      _deadline?: number, opts?: { validateUrl?: (url: string) => boolean }) => {
      seenValidate = opts?.validateUrl;
      return { status: 200, bytes: PNG, contentType: 'image/png', etag: null };
    }) as never,
    now: () => clock,
    imageSpacingMs: 0,
  });
  const mutable = `https://cdn.modrinth.com/data/projHash/x${'a'.repeat(40)}.png`;
  const result = await images.getModrinthImage(mutable);
  expect(result.cacheControl).toBe('private, max-age=86400'); // not immutable
  expect(seenValidate?.('https://cdn.modrinth.com/data/projHash/icon.png')).toBe(true);
  expect(seenValidate?.(
    'https://cdn.modrinth.com/data/projHash/versions/v1/plugin.jar')).toBe(false);
  expect(seenValidate?.('https://evil.example/data/projHash/icon.png')).toBe(false);

  /* Declared image/jpg (nonstandard) with JPEG magic is accepted. */
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8,
    0, 96, 0, 96, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  setFetch(async () => ({
    status: 200, bytes: jpeg, contentType: 'image/jpg', etag: null,
  }));
  const jpg = await images.getModrinthImage(
    'https://cdn.modrinth.com/data/projJpg/icon.jpg');
  expect(jpg.fallback).toBe(false);
  expect(jpg.contentType).toBe('image/jpeg');

  /* Stray 304 (no etag sent): transient backoff, not 1h negative. */
  clock = T0;
  let calls = 0;
  setFetch(async () => {
    calls += 1;
    return calls === 1
      ? { status: 304, bytes: new Uint8Array(0), contentType: null, etag: null }
      : { status: 200, bytes: PNG, contentType: 'image/png', etag: null };
  });
  const stray = 'https://cdn.modrinth.com/data/projStray304/icon.png';
  expect((await images.getModrinthImage(stray)).fallback).toBe(true);
  clock = T0 + 61_000;
  expect((await images.getModrinthImage(stray)).fallback).toBe(false);
  expect(fetchCalls).toHaveLength(2);
});

test('M1: row cap evicts least-recently-accessed positive rows', async () => {
  clock = T0;
  setFetch(async () => ({
    status: 200, bytes: PNG, contentType: 'image/png', etag: null,
  }), { cacheMaxRows: 2, cacheMaxBytes: 1024 * 1024 });
  await images.getModrinthImage('https://cdn.modrinth.com/data/rowA/icon.png');
  clock = T0 + 1000;
  await images.getModrinthImage('https://cdn.modrinth.com/data/rowB/icon.png');
  clock = T0 + 2000;
  await images.getModrinthImage('https://cdn.modrinth.com/data/rowC/icon.png');
  const rows = database().query<{ n: number }, []>(
    'SELECT COUNT(*) AS n FROM modrinth_image_cache WHERE negative = 0',
  ).get()?.n ?? -1;
  expect(rows).toBeLessThanOrEqual(2);
  await images.getModrinthImage('https://cdn.modrinth.com/data/rowA/icon.png');
  expect(fetchCalls).toHaveLength(4); // rowA was evicted and refetched
});
