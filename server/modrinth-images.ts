import { createHash } from 'node:crypto';
import { database } from './accounts';
import {
  fetchArtifactWithMeta,
  type ArtifactFetchMeta,
} from './egg-recipes';

/**
 * Server-side cache proxy for Modrinth project artwork (icons +
 * featured gallery). Modrinth is the canonical addon source and its
 * images all live on the single host cdn.modrinth.com; the browser
 * never hotlinks it — panel <img> tags point at /api/addon-image,
 * which serves bytes from this cache. That keeps CSP img-src 'self',
 * hides customer IPs/referers from a third party, survives CDN
 * outages (stale-if-error), and enforces size/format caps.
 *
 * Safety: only https://cdn.modrinth.com/data/... image URLs that
 * came from Modrinth API responses are fetched, through the same
 * host-allowlisted, DNS-pinned, size-capped fetcher as artifacts
 * (redirect hops re-checked). Content-Type must be an image type
 * AND match the sniffed magic bytes. Any failure serves the mica
 * fallback tile instead of a broken image.
 *
 * Cache policy (research 2026-12-26): hash-named URLs are immutable
 * -> 30d TTL; legacy mutable names (icon.png) -> 1d + ETag
 * revalidation; stale-if-error up to 7d past expiry; 404/invalid
 * negative-cached 1h; LRU byte cap on the table.
 */

export const MODRINTH_IMAGE_HOSTS: ReadonlySet<string> = new Set(['cdn.modrinth.com']);
export const MODRINTH_ICON_MAX_BYTES = 512 * 1024;
export const MODRINTH_GALLERY_MAX_BYTES = 2 * 1024 * 1024;
const HASH_TTL_MS = 30 * 86_400_000;
const MUTABLE_TTL_MS = 86_400_000;
const STALE_IF_ERROR_MS = 7 * 86_400_000;
const NEGATIVE_TTL_MS = 3_600_000;
const CACHE_MAX_BYTES = 256 * 1024 * 1024;
const FETCH_DEADLINE_MS = 15_000;

const IMAGE_PATH_RE =
  /^\/data\/[A-Za-z0-9_-]{2,64}\/(images\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(webp|png|jpe?g|gif|svg)$/i;

/** Validate a Modrinth CDN image URL; null for anything else. */
export function parseModrinthImageUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string' || !raw || raw.length > 512) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password
    || (url.port && url.port !== '443')
    || url.hostname.toLowerCase() !== 'cdn.modrinth.com'
    || url.search || url.hash
    || !IMAGE_PATH_RE.test(url.pathname)
    || url.pathname.includes('..')) return null;
  return url;
}

/** Original CDN URL when valid (stored on installed rows), else null. */
export function safeModrinthImageUrl(raw: unknown): string | null {
  return parseModrinthImageUrl(raw)?.toString() ?? null;
}

/** Same-origin proxy URL for the browser; null when not a Modrinth image. */
export function modrinthImageProxyUrl(raw: unknown): string | null {
  const url = parseModrinthImageUrl(raw);
  return url ? `/api/addon-image?u=${encodeURIComponent(url.toString())}` : null;
}

const isGalleryPath = (url: URL) => url.pathname.includes('/images/');
const isHashNamed = (url: URL) => /[0-9a-f]{40}/i.test(url.pathname.split('/').pop() ?? '');
const ttlFor = (url: URL) => (isHashNamed(url) ? HASH_TTL_MS : MUTABLE_TTL_MS);
const capFor = (url: URL) =>
  (isGalleryPath(url) ? MODRINTH_GALLERY_MAX_BYTES : MODRINTH_ICON_MAX_BYTES);

/**
 * Original hand-drawn mica fallback tile (cube outline, no third-party
 * artwork, no text). Served on any upstream/validation failure so the
 * UI shows a calm placeholder instead of a broken-image glyph.
 */
export const MICA_IMAGE_FALLBACK_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96">'
  + '<rect x="4" y="4" width="88" height="88" rx="18" fill="none" '
  + 'stroke="#8a93a6" stroke-width="3" opacity="0.55"/>'
  + '<path d="M48 26 68 37.5v21L48 70 28 58.5v-21L48 26Z" fill="none" '
  + 'stroke="#8a93a6" stroke-width="4" stroke-linejoin="round"/>'
  + '<path d="M28 37.5 48 49l20-11.5M48 49v21" fill="none" '
  + 'stroke="#8a93a6" stroke-width="4" stroke-linejoin="round"/>'
  + '</svg>';

export interface ModrinthImageResult {
  /** 200 = image bytes (real, or fallback tile for icons);
   *  404 = gallery image unavailable (UI hides the element);
   *  400 = not a Modrinth image URL. */
  status: 200 | 400 | 404;
  bytes: Uint8Array;
  contentType: string;
  cacheControl: string;
  etag: string;
  /** True when the mica fallback tile is being served. */
  fallback: boolean;
}

type FetchMeta = (
  url: string, cap: number, allowedHosts?: ReadonlySet<string>, deadlineAt?: number,
  opts?: { headers?: Record<string, string> },
) => Promise<ArtifactFetchMeta>;

export interface ModrinthImageDeps {
  fetchMeta?: FetchMeta;
  now?: () => number;
  cacheMaxBytes?: number;
}
let deps: ModrinthImageDeps = {};
export function setModrinthImageDepsForTests(next: ModrinthImageDeps | null) {
  deps = next ?? {};
  inFlight.clear();
}
const nowMs = () => deps.now?.() ?? Date.now();

interface CacheRow {
  url_hash: string;
  url: string;
  content_type: string;
  bytes: Uint8Array;
  etag: string | null;
  fetched_at: number;
  expires_at: number;
  negative: number;
}

let tableReadyFor: ReturnType<typeof database> | null = null;
function ensureImageCacheTable() {
  const db = database();
  if (tableReadyFor === db) return;
  db.run(`
    CREATE TABLE IF NOT EXISTS modrinth_image_cache (
      url_hash TEXT PRIMARY KEY,
      url TEXT NOT NULL,
      content_type TEXT NOT NULL DEFAULT '',
      bytes BLOB NOT NULL DEFAULT X'',
      etag TEXT,
      fetched_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      negative INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS modrinth_image_cache_fetched
      ON modrinth_image_cache(fetched_at);
  `);
  tableReadyFor = db;
}

const IMAGE_MIME_TYPES = new Set([
  'image/webp', 'image/png', 'image/jpeg', 'image/gif', 'image/svg+xml',
]);

/** Magic-byte sniff; the declared Content-Type must agree with it. */
export function sniffImageMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 6) {
    const head = new TextDecoder().decode(bytes.slice(0, 6));
    if (head === 'GIF87a' || head === 'GIF89a') return 'image/gif';
  }
  if (bytes.length >= 12) {
    const riff = new TextDecoder().decode(bytes.slice(0, 4));
    const webp = new TextDecoder().decode(bytes.slice(8, 12));
    if (riff === 'RIFF' && webp === 'WEBP') return 'image/webp';
  }
  const text = new TextDecoder().decode(bytes.slice(0, 1024))
    .replace(/^﻿/, '').trimStart();
  if (text.startsWith('<') && /<svg[\s>]/i.test(text)) return 'image/svg+xml';
  return null;
}

function fallbackResult(): ModrinthImageResult {
  const bytes = new TextEncoder().encode(MICA_IMAGE_FALLBACK_SVG);
  return {
    status: 200,
    bytes,
    contentType: 'image/svg+xml',
    cacheControl: 'private, max-age=3600',
    etag: `"${createHash('sha256').update(bytes).digest('hex')}"`,
    fallback: true,
  };
}

function serveRow(row: CacheRow, url: URL): ModrinthImageResult {
  const bytes = new Uint8Array(row.bytes);
  return {
    status: 200,
    bytes,
    contentType: row.content_type,
    cacheControl: isHashNamed(url)
      ? 'private, max-age=2592000, immutable'
      : 'private, max-age=86400',
    etag: `"${createHash('sha256').update(bytes).digest('hex')}"`,
    fallback: false,
  };
}

function storeRow(row: CacheRow) {
  const db = database();
  db.query(`INSERT INTO modrinth_image_cache
      (url_hash, url, content_type, bytes, etag, fetched_at, expires_at, negative)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(url_hash) DO UPDATE SET
        url = excluded.url, content_type = excluded.content_type,
        bytes = excluded.bytes, etag = excluded.etag,
        fetched_at = excluded.fetched_at, expires_at = excluded.expires_at,
        negative = excluded.negative`)
    .run(row.url_hash, row.url, row.content_type, row.bytes, row.etag,
      row.fetched_at, row.expires_at, row.negative);
  /* LRU byte cap: evict oldest-fetched until back under budget. */
  const cap = deps.cacheMaxBytes ?? CACHE_MAX_BYTES;
  for (;;) {
    const total = db.query<{ n: number }, []>(
      'SELECT COALESCE(SUM(LENGTH(bytes)), 0) AS n FROM modrinth_image_cache',
    ).get()?.n ?? 0;
    if (total <= cap) return;
    const oldest = db.query<{ url_hash: string }, [string]>(
      `SELECT url_hash FROM modrinth_image_cache
       WHERE url_hash <> ? ORDER BY fetched_at ASC LIMIT 1`,
    ).get(row.url_hash);
    if (!oldest) return;
    db.query('DELETE FROM modrinth_image_cache WHERE url_hash = ?').run(oldest.url_hash);
  }
}

const inFlight = new Map<string, Promise<ModrinthImageResult>>();

async function loadImage(url: URL, row: CacheRow | null): Promise<ModrinthImageResult> {
  const now = nowMs();
  const urlText = url.toString();
  const urlHash = createHash('sha256').update(urlText).digest('hex');
  const fetchMeta = deps.fetchMeta ?? fetchArtifactWithMeta;
  const negative = () => {
    storeRow({
      url_hash: urlHash, url: urlText, content_type: '',
      bytes: new Uint8Array(0), etag: null,
      fetched_at: now, expires_at: now + NEGATIVE_TTL_MS, negative: 1,
    });
    return fallbackResult();
  };
  let meta: ArtifactFetchMeta;
  try {
    meta = await fetchMeta(
      urlText, capFor(url), MODRINTH_IMAGE_HOSTS, Date.now() + FETCH_DEADLINE_MS,
      row?.etag && !row.negative
        ? { headers: { 'if-none-match': row.etag } } : {},
    );
  } catch (error) {
    const status = (error as { status?: unknown })?.status;
    /* Stale-if-error: a recently-expired copy beats a placeholder. */
    if (row && !row.negative && now < row.expires_at + STALE_IF_ERROR_MS) {
      return serveRow(row, url);
    }
    if (status === 404) return negative();
    return fallbackResult();
  }
  if (meta.status === 304 && row && !row.negative) {
    const refreshed: CacheRow = {
      ...row, fetched_at: now, expires_at: now + ttlFor(url),
    };
    storeRow(refreshed);
    return serveRow(refreshed, url);
  }
  const declared = (meta.contentType ?? '').split(';')[0].trim().toLowerCase();
  const sniffed = sniffImageMime(meta.bytes);
  if (!IMAGE_MIME_TYPES.has(declared) || sniffed !== declared
    || meta.bytes.byteLength === 0 || meta.bytes.byteLength > capFor(url)) {
    if (row && !row.negative && now < row.expires_at + STALE_IF_ERROR_MS) {
      return serveRow(row, url);
    }
    return negative();
  }
  const fresh: CacheRow = {
    url_hash: urlHash, url: urlText, content_type: declared,
    bytes: meta.bytes, etag: meta.etag,
    fetched_at: now, expires_at: now + ttlFor(url), negative: 0,
  };
  storeRow(fresh);
  return serveRow(fresh, url);
}

/**
 * Resolve one Modrinth image through the cache. Never throws for
 * upstream problems (fallback tile); 400 only for URLs outside the
 * cdn.modrinth.com/data allowlist, which are never fetched.
 */
export async function getModrinthImage(rawUrl: string): Promise<ModrinthImageResult> {
  const url = parseModrinthImageUrl(rawUrl);
  if (!url) {
    return { ...fallbackResult(), status: 400, cacheControl: 'private, no-store' };
  }
  ensureImageCacheTable();
  const urlText = url.toString();
  const urlHash = createHash('sha256').update(urlText).digest('hex');
  const row = database().query<CacheRow, [string]>(
    'SELECT * FROM modrinth_image_cache WHERE url_hash = ?',
  ).get(urlHash) ?? null;
  const now = nowMs();
  if (row && row.expires_at > now) {
    if (!row.negative) return serveRow(row, url);
    const fallback = fallbackResult();
    return isGalleryPath(url) ? { ...fallback, status: 404 } : fallback;
  }
  const pending = inFlight.get(urlHash);
  if (pending) return pending;
  const promise = loadImage(url, row)
    .then((result) => (result.fallback && isGalleryPath(url)
      ? { ...result, status: 404 as const }
      : result))
    .finally(() => inFlight.delete(urlHash));
  inFlight.set(urlHash, promise);
  return promise;
}
