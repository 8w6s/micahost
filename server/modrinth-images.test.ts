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
let images: typeof import('./modrinth-images');
let recipes: typeof import('./egg-recipes');

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const HASH_ICON = `https://cdn.modrinth.com/data/projLP/${'a'.repeat(40)}_96.webp`;
const WEBP = (() => {
  const bytes = new Uint8Array(16);
  bytes.set(new TextEncoder().encode('RIFF'), 0);
  bytes.set(new TextEncoder().encode('WEBP'), 8);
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
    ...extra,
  } as never);
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ closeDatabase } = await import('./accounts'));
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
  big.set(PNG.slice(0, 8), 0);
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
