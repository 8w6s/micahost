import { createHash } from 'node:crypto';
import { database } from './accounts';
import {
  fetchArtifactWithMeta,
  rateLimitWaitMs,
  type ArtifactFetchMeta,
} from './egg-recipes';
import {
  UpstreamThrottleBusy,
  noteUpstreamCooldown,
  throttledUpstream,
  upstreamCooldownUntil,
  upstreamSpacingMs,
} from './upstream-throttle';

/**
 * Server-side cache proxy for Modrinth project artwork (icons +
 * featured gallery). Modrinth is the canonical addon source and its
 * images all live on the single host cdn.modrinth.com; the browser
 * never hotlinks it — panel <img> tags point at /api/addon-image,
 * which serves bytes from this cache. That hides customer
 * IPs/referers from a third party, survives CDN outages
 * (stale-if-error), and enforces size/format/dimension caps. (No
 * panel-wide CSP is sent today; the proxy response itself carries
 * `default-src 'none'; sandbox` + nosniff, which is what contains
 * third-party SVG markup on direct navigation. If a panel CSP is
 * added later, img-src 'self' suffices because of this proxy.)
 *
 * Safety: only https://cdn.modrinth.com/data/... image URLs are
 * fetched, through the same host-allowlisted, DNS-pinned,
 * size-capped fetcher as artifacts, with the image-path allowlist
 * re-asserted on every redirect hop (bughunt10 L2). Content-Type
 * must be an image type AND match the sniffed magic bytes, and the
 * header-declared canvas must fit the dimension caps below
 * (bughunt10 M3: a tiny file claiming 100000x100000 is a decode
 * bomb for every panel viewer). SVG with script/foreignObject/
 * event handlers is rejected outright, on top of the sandbox CSP.
 * Any failure serves the mica fallback tile instead of a broken
 * image.
 *
 * Cache policy (research 2026-12-26; bughunt10 M1/M2/L1):
 * - Positive rows persist in SQLite, bounded by BOTH a byte cap
 *   (256MB incl. per-row overhead) and a row cap, evicted
 *   least-recently-accessed first. Byte/row totals are maintained
 *   incrementally in memory — no full-table SUM per store.
 * - Negative results (404 / invalid content, 1h) and transient
 *   failures (5xx/429/timeout, 60s backoff) live ONLY in a capped
 *   in-memory map: enumeration of arbitrary allowlist-shaped URLs
 *   can no longer mint unbounded 0-byte DB rows or force a
 *   synchronous SQLite write per request, and a CDN outage is not
 *   hammered once per page load (stale-if-error loads back off
 *   too). Legacy negative DB rows from before this change are
 *   pruned in background batches and never served.
 * - Upstream image fetches share the per-host spacing/cooldown
 *   budget (server/upstream-throttle.ts) plus a global concurrency
 *   cap with a bounded queue; a CDN 429 cools the host down.
 * - Hash-named URLs (anchored 40-hex filename) are immutable ->
 *   30d TTL; mutable names (icon.png) -> 1d + ETag revalidation;
 *   stale-if-error up to 7d past expiry, served with a short
 *   browser max-age so stale bytes are never re-armed for a full
 *   TTL.
 */

export const MODRINTH_IMAGE_HOSTS: ReadonlySet<string> = new Set(['cdn.modrinth.com']);
export const MODRINTH_ICON_MAX_BYTES = 512 * 1024;
export const MODRINTH_GALLERY_MAX_BYTES = 2 * 1024 * 1024;
/** Canvas caps (bughunt10 M3): icons are small tiles, gallery shots
 *  may be full screenshots; both far below decode-bomb territory. */
export const MODRINTH_ICON_MAX_DIMENSION = 2048;
export const MODRINTH_ICON_MAX_PIXELS = 4 * 1024 * 1024;
export const MODRINTH_GALLERY_MAX_DIMENSION = 8192;
export const MODRINTH_GALLERY_MAX_PIXELS = 25_000_000;
const HASH_TTL_MS = 30 * 86_400_000;
const MUTABLE_TTL_MS = 86_400_000;
const STALE_IF_ERROR_MS = 7 * 86_400_000;
const NEGATIVE_TTL_MS = 3_600_000;
const TRANSIENT_BACKOFF_MS = 60_000;
const CACHE_MAX_BYTES = 256 * 1024 * 1024;
const CACHE_MAX_ROWS = 20_000;
const ROW_OVERHEAD_BYTES = 256;
const NEGATIVE_MAX_ENTRIES = 2048;
const FETCH_DEADLINE_MS = 15_000;
const FETCH_MAX_CONCURRENT = 6;
const FETCH_MAX_QUEUE = 64;
const FETCH_MAX_WAIT_MS = 10_000;
const IMAGE_HOST = 'cdn.modrinth.com';

const IMAGE_PATH_RE =
  /^\/data\/[A-Za-z0-9_-]{2,64}\/(images\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(webp|png|jpe?g|gif|svg)$/i;

/** Validate a Modrinth CDN image URL; null for anything else. */
export function parseModrinthImageUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string' || !raw || raw.length > 512) return null;
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password
    || (url.port && url.port !== '443')
    || url.hostname.toLowerCase() !== IMAGE_HOST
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
/* Anchored (bughunt10 L1): the whole filename must be the 40-hex
   content hash (optionally _96-style size suffix), not merely
   contain 40 hex chars somewhere in a mutable name. */
const HASH_NAMED_RE = /^[0-9a-f]{40}([_-][A-Za-z0-9]{1,16})?\.[a-z0-9]+$/i;
const isHashNamed = (url: URL) =>
  HASH_NAMED_RE.test(url.pathname.split('/').pop() ?? '');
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
  opts?: { headers?: Record<string, string>; validateUrl?: (url: string) => boolean },
) => Promise<ArtifactFetchMeta>;

export interface ModrinthImageDeps {
  fetchMeta?: FetchMeta;
  now?: () => number;
  cacheMaxBytes?: number;
  cacheMaxRows?: number;
  negativeMaxEntries?: number;
  /** CDN start-spacing (tests set 0); default upstreamSpacingMs. */
  imageSpacingMs?: number;
  imageMaxConcurrent?: number;
  /** Max wait for a fetch slot before serving fallback (tests). */
  imageQueueWaitMs?: number;
  transientBackoffMs?: number;
}
let deps: ModrinthImageDeps = {};
export function setModrinthImageDepsForTests(next: ModrinthImageDeps | null) {
  deps = next ?? {};
  inFlight.clear();
  failureCache.clear();
  fetchActive = 0;
  fetchWaiters.length = 0;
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
  accessed_at: number | null;
}

let tableReadyFor: ReturnType<typeof database> | null = null;
/* Incremental cache accounting (bughunt10 M1): totals are read once
   per DB handle, then maintained on every store/evict — the old
   SUM(LENGTH(bytes)) full-table scan per store is gone. */
let cacheStats: { db: ReturnType<typeof database>; bytes: number; rows: number } | null = null;

export function ensureModrinthImageCacheSchema() {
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
      negative INTEGER NOT NULL DEFAULT 0,
      accessed_at INTEGER
    );
  `);
  const columns = new Set(
    db.query<{ name: string }, []>('PRAGMA table_info(modrinth_image_cache)')
      .all().map((row) => row.name),
  );
  if (!columns.has('accessed_at')) {
    try { db.run('ALTER TABLE modrinth_image_cache ADD COLUMN accessed_at INTEGER'); } catch { /* duplicate-column race */ }
  }
  db.run(`
    CREATE INDEX IF NOT EXISTS modrinth_image_cache_accessed
      ON modrinth_image_cache(negative, accessed_at, fetched_at);
  `);
  tableReadyFor = db;
  const totals = db.query<{ bytes: number; rows: number }, [number]>(`
    SELECT COALESCE(SUM(LENGTH(bytes) + ?), 0) AS bytes, COUNT(*) AS rows
    FROM modrinth_image_cache WHERE negative = 0`).get(ROW_OVERHEAD_BYTES);
  cacheStats = { db, bytes: totals?.bytes ?? 0, rows: totals?.rows ?? 0 };
  pruneLegacyNegativeRows(db);
}

/* Pre-bughunt10 negative rows persisted in the DB (unbounded under
   enumeration). They are never served; delete them in background
   batches so a huge legacy table cannot stall a request. */
function pruneLegacyNegativeRows(db: ReturnType<typeof database>) {
  const batch = () => {
    try {
      if (database() !== db) return;
      const deleted = db.query(`
        DELETE FROM modrinth_image_cache WHERE url_hash IN (
          SELECT url_hash FROM modrinth_image_cache
          WHERE negative <> 0 LIMIT 5000)`).run();
      if (deleted.changes >= 5000) {
        const timer = setTimeout(batch, 250);
        timer.unref?.();
      }
    } catch { /* best-effort cleanup; rows are ignored either way */ }
  };
  const timer = setTimeout(batch, 0);
  timer.unref?.();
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

/**
 * Header-declared canvas size per format (bughunt10 M3), without
 * decoding. Null = unparseable/truncated header (rejected for
 * raster formats; SVG may legitimately declare no size).
 */
export function parseImageDimensions(
  bytes: Uint8Array, mime: string,
): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (mime === 'image/png') {
    /* IHDR must be the first chunk: length(4) type(4) w(4) h(4). */
    if (bytes.length < 24) return null;
    const type = new TextDecoder().decode(bytes.slice(12, 16));
    if (type !== 'IHDR') return null;
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (mime === 'image/gif') {
    if (bytes.length < 10) return null;
    return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
  }
  if (mime === 'image/jpeg') {
    /* Walk segments to the first Start-Of-Frame. */
    let offset = 2;
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) return null;
      const marker = bytes[offset + 1];
      if (marker === 0xda) return null; // SOS before any SOF
      const standalone = marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9);
      if (standalone) { offset += 2; continue; }
      const length = view.getUint16(offset + 2);
      if (length < 2 || offset + 2 + length > bytes.length) return null;
      const isSof = marker >= 0xc0 && marker <= 0xcf
        && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        if (length < 7) return null;
        return {
          height: view.getUint16(offset + 5),
          width: view.getUint16(offset + 7),
        };
      }
      offset += 2 + length;
    }
    return null;
  }
  if (mime === 'image/webp') {
    if (bytes.length < 21) return null;
    const chunk = new TextDecoder().decode(bytes.slice(12, 16));
    if (chunk === 'VP8X') {
      if (bytes.length < 30) return null;
      const le24 = (at: number) =>
        bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);
      return { width: le24(24) + 1, height: le24(27) + 1 };
    }
    if (chunk === 'VP8L') {
      if (bytes.length < 25 || bytes[20] !== 0x2f) return null;
      const bits = view.getUint32(21, true);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === 'VP8 ') {
      if (bytes.length < 30
        || bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
      return {
        width: view.getUint16(26, true) & 0x3fff,
        height: view.getUint16(28, true) & 0x3fff,
      };
    }
    return null;
  }
  if (mime === 'image/svg+xml') {
    /* Round8: SVG lengths are not just bare numbers — scientific
       notation, physical units (cm/mm/in/pt/pc), em/rem, surrounding
       whitespace and percentages all declare a real canvas. The old
       parser returned null for every one of those, and null meant
       "no declared size, allowed", so width="1e6" or width="100000cm"
       sailed past the canvas caps. A declared-but-unparseable length
       now reports an over-cap canvas (fail closed), never null. */
    const text = new TextDecoder().decode(bytes.slice(0, 4096));
    const svgTag = /<svg\b[^>]*>/i.exec(text)?.[0] ?? '';
    const UNIT_PX: Record<string, number> = {
      '': 1, px: 1, pt: 96 / 72, pc: 16, mm: 96 / 25.4,
      cm: 96 / 2.54, in: 96, em: 16, rem: 16,
    };
    type Length = { px: number } | { percent: true } | { invalid: true } | null;
    const attr = (name: string): Length => {
      const raw = new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i')
        .exec(svgTag)?.[1];
      if (raw === undefined) return null;
      const match = /^\s*([+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:e[+-]?[0-9]+)?)\s*([a-z%]+)?\s*$/i
        .exec(raw);
      if (!match) return { invalid: true };
      const unit = (match[2] ?? '').toLowerCase();
      if (unit === '%') return { percent: true };
      const factor = UNIT_PX[unit];
      if (factor === undefined) return { invalid: true };
      return { px: Number(match[1]) * factor };
    };
    const viewBoxRaw = /\bviewBox\s*=\s*["']([^"']*)["']/i.exec(svgTag)?.[1];
    let viewBox: { width: number; height: number } | null = null;
    if (viewBoxRaw !== undefined) {
      const parts = viewBoxRaw.trim().split(/[\s,]+/).map(Number);
      if (parts.length === 4 && parts.every((n) => Number.isFinite(n))
        && parts[2] > 0 && parts[3] > 0) {
        viewBox = { width: parts[2], height: parts[3] };
      } else {
        return { width: Number.MAX_SAFE_INTEGER, height: Number.MAX_SAFE_INTEGER };
      }
    }
    const widthAttr = attr('width');
    const heightAttr = attr('height');
    if ((widthAttr && 'invalid' in widthAttr)
      || (heightAttr && 'invalid' in heightAttr)) {
      return { width: Number.MAX_SAFE_INTEGER, height: Number.MAX_SAFE_INTEGER };
    }
    let width = widthAttr && 'px' in widthAttr ? widthAttr.px
      : widthAttr && viewBox ? viewBox.width : null;
    let height = heightAttr && 'px' in heightAttr ? heightAttr.px
      : heightAttr && viewBox ? viewBox.height : null;
    if (width !== null && height === null && viewBox) {
      height = width * (viewBox.height / viewBox.width);
    }
    if (height !== null && width === null && viewBox) {
      width = height * (viewBox.width / viewBox.height);
    }
    if (width !== null && height !== null) return { width, height };
    if (width !== null) return { width, height: width };
    if (height !== null) return { width: height, height };
    return viewBox;
  }
  return null;
}

/** Active/external SVG is refused even though the sandbox CSP and
 *  <img> context already neutralise it (defence in depth, M3).
 *  Round8: beyond <script>, external href/src (a/image/use), style
 *  @import / url(), and SMIL set/animate href tricks are refused;
 *  internal fragment refs and embedded data:image rasters stay. */
export function svgHasActiveContent(bytes: Uint8Array): boolean {
  const text = new TextDecoder().decode(bytes);
  if (/<\s*(script|foreignObject|iframe|object|embed|form|input|button|math|annotation-xml|audio|video|source|link|meta|base)\b/i.test(text)) {
    return true;
  }
  if (/\bon[a-z]+\s*=/i.test(text)) return true;
  if (/@import\b/i.test(text)) return true;
  if (/\bto\s*=\s*["']\s*javascript:/i.test(text)) return true;
  if (/<\s*(set|animate|animateTransform|animateMotion)\b[^>]*\battributeName\s*=\s*["']\s*(?:xlink:)?href\s*["']/i.test(text)) {
    return true;
  }
  for (const match of text.matchAll(
    /\b(?:href|xlink:href|src)\s*=\s*["']([^"']*)["']/gi)) {
    const value = match[1].trim();
    if (value.startsWith('#')) continue;
    if (/^data:image\/(png|jpeg|gif|webp);/i.test(value)) continue;
    return true;
  }
  for (const match of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) {
    const value = match[1].trim();
    if (value.startsWith('#')) continue;
    if (/^data:image\/(png|jpeg|gif|webp);/i.test(value)) continue;
    return true;
  }
  return false;
}

/**
 * Animated frame count without decoding (round8): a small GIF/APNG/
 * WebP can declare thousands of full-canvas frames — a decode/CPU
 * bomb for every panel viewer that the canvas caps alone miss.
 * Malformed animation structure reports an over-cap count.
 */
export function countAnimatedFrames(bytes: Uint8Array, mime: string): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (mime === 'image/gif') {
    if (bytes.length < 13) return 1;
    let offset = 13;
    if (bytes[10] & 0x80) offset += 3 * (2 ** ((bytes[10] & 0x07) + 1));
    let frames = 0;
    const skipSubBlocks = (): boolean => {
      for (;;) {
        if (offset >= bytes.length) return false;
        const size = bytes[offset++];
        if (size === 0) return true;
        offset += size;
        if (offset > bytes.length) return false;
      }
    };
    while (offset < bytes.length) {
      const marker = bytes[offset++];
      if (marker === 0x3b) break; // trailer
      if (marker === 0x21) { // extension: label + sub-blocks
        offset += 1;
        if (!skipSubBlocks()) return Number.MAX_SAFE_INTEGER;
      } else if (marker === 0x2c) { // image descriptor
        if (offset + 9 > bytes.length) return Number.MAX_SAFE_INTEGER;
        const packed = bytes[offset + 8];
        offset += 9;
        if (packed & 0x80) offset += 3 * (2 ** ((packed & 0x07) + 1));
        offset += 1; // LZW minimum code size
        frames += 1;
        if (!skipSubBlocks()) return Number.MAX_SAFE_INTEGER;
      } else {
        return Number.MAX_SAFE_INTEGER;
      }
    }
    return Math.max(1, frames);
  }
  if (mime === 'image/png') {
    let offset = 8;
    while (offset + 8 <= bytes.length) {
      const length = view.getUint32(offset);
      const type = new TextDecoder().decode(bytes.slice(offset + 4, offset + 8));
      if (type === 'acTL') {
        return offset + 12 <= bytes.length ? view.getUint32(offset + 8) : 1;
      }
      if (type === 'IEND' || length > bytes.length) break;
      offset += 12 + length;
    }
    return 1;
  }
  if (mime === 'image/webp') {
    let offset = 12;
    let frames = 0;
    while (offset + 8 <= bytes.length) {
      const type = new TextDecoder().decode(bytes.slice(offset, offset + 4));
      const length = view.getUint32(offset + 4, true);
      if (type === 'ANMF') frames += 1;
      offset += 8 + length + (length % 2);
    }
    return Math.max(1, frames);
  }
  return 1;
}

const ICON_MAX_FRAMES = 1000;
const GALLERY_MAX_FRAMES = 2000;
const ICON_MAX_PIXEL_FRAMES = 100_000_000;
const GALLERY_MAX_PIXEL_FRAMES = 500_000_000;

function framesAllowed(
  bytes: Uint8Array, mime: string, gallery: boolean,
): boolean {
  const frames = countAnimatedFrames(bytes, mime);
  if (frames > (gallery ? GALLERY_MAX_FRAMES : ICON_MAX_FRAMES)) return false;
  if (frames <= 1) return true;
  const dims = parseImageDimensions(bytes, mime);
  if (!dims) return true;
  return frames * dims.width * dims.height
    <= (gallery ? GALLERY_MAX_PIXEL_FRAMES : ICON_MAX_PIXEL_FRAMES);
}

/** Full byte validation shared by fresh fetches and cached rows:
 *  a row stored before a check existed (or poisoned) must not be
 *  served forever just because it is already in the DB (round8). */
function imageBytesAllowed(
  bytes: Uint8Array, declared: string, url: URL,
): boolean {
  return IMAGE_MIME_TYPES.has(declared)
    && sniffImageMime(bytes) === declared
    && bytes.byteLength > 0
    && bytes.byteLength <= capFor(url)
    && dimensionsAllowed(bytes, declared, isGalleryPath(url))
    && framesAllowed(bytes, declared, isGalleryPath(url))
    && !(declared === 'image/svg+xml' && svgHasActiveContent(bytes));
}

function dimensionsAllowed(
  bytes: Uint8Array, mime: string, gallery: boolean,
): boolean {
  const dims = parseImageDimensions(bytes, mime);
  if (!dims) return mime === 'image/svg+xml';
  const maxDim = gallery ? MODRINTH_GALLERY_MAX_DIMENSION : MODRINTH_ICON_MAX_DIMENSION;
  const maxPixels = gallery ? MODRINTH_GALLERY_MAX_PIXELS : MODRINTH_ICON_MAX_PIXELS;
  return dims.width > 0 && dims.height > 0
    && dims.width <= maxDim && dims.height <= maxDim
    && dims.width * dims.height <= maxPixels;
}

function fallbackResult(maxAgeSeconds: number): ModrinthImageResult {
  const bytes = new TextEncoder().encode(MICA_IMAGE_FALLBACK_SVG);
  return {
    status: 200,
    bytes,
    contentType: 'image/svg+xml',
    cacheControl: `private, max-age=${maxAgeSeconds}`,
    etag: `"${createHash('sha256').update(bytes).digest('hex')}"`,
    fallback: true,
  };
}

function serveRow(row: CacheRow, url: URL, stale = false): ModrinthImageResult {
  const bytes = new Uint8Array(row.bytes);
  /* Browser TTL tracks the remaining server TTL (never re-armed
     past expiry); stale-if-error gets a short max-age (L1). */
  const remaining = Math.max(0, Math.floor((row.expires_at - nowMs()) / 1000));
  return {
    status: 200,
    bytes,
    contentType: row.content_type,
    cacheControl: stale
      ? 'private, max-age=60'
      : `private, max-age=${remaining}${isHashNamed(url) ? ', immutable' : ''}`,
    etag: `"${createHash('sha256').update(bytes).digest('hex')}"`,
    fallback: false,
  };
}

function storeRow(row: CacheRow, prior: CacheRow | null) {
  const db = database();
  ensureModrinthImageCacheSchema();
  const stats = cacheStats!;
  db.query(`INSERT INTO modrinth_image_cache
      (url_hash, url, content_type, bytes, etag, fetched_at, expires_at, negative, accessed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
      ON CONFLICT(url_hash) DO UPDATE SET
        url = excluded.url, content_type = excluded.content_type,
        bytes = excluded.bytes, etag = excluded.etag,
        fetched_at = excluded.fetched_at, expires_at = excluded.expires_at,
        negative = 0, accessed_at = excluded.accessed_at`)
    .run(row.url_hash, row.url, row.content_type, row.bytes, row.etag,
      row.fetched_at, row.expires_at, row.fetched_at);
  const priorCounted = prior && !prior.negative
    ? prior.bytes.byteLength + ROW_OVERHEAD_BYTES : 0;
  stats.bytes += row.bytes.byteLength + ROW_OVERHEAD_BYTES - priorCounted;
  if (!prior || prior.negative) stats.rows += 1;
  /* Byte + row caps (M1): evict least-recently-accessed in batches,
     using the incremental totals — no SUM scan, and negative rows
     (memory-only now) can no longer evade the budget. */
  const byteCap = deps.cacheMaxBytes ?? CACHE_MAX_BYTES;
  const rowCap = deps.cacheMaxRows ?? CACHE_MAX_ROWS;
  while (stats.bytes > byteCap || stats.rows > rowCap) {
    const victims = db.query<{ url_hash: string; n: number }, [string]>(`
      SELECT url_hash, LENGTH(bytes) + ${ROW_OVERHEAD_BYTES} AS n
      FROM modrinth_image_cache
      WHERE negative = 0 AND url_hash <> ?
      ORDER BY COALESCE(accessed_at, fetched_at) ASC, fetched_at ASC
      LIMIT 50`).all(row.url_hash);
    if (!victims.length) return; // only the just-stored row remains
    const placeholders = victims.map(() => '?').join(',');
    db.query(`DELETE FROM modrinth_image_cache WHERE url_hash IN (${placeholders})`)
      .run(...victims.map((v) => v.url_hash));
    for (const victim of victims) {
      stats.bytes -= victim.n;
      stats.rows -= 1;
    }
  }
}

/* Failure backoff (M1/M2): negative (404/invalid, 1h) and transient
   (5xx/429/timeout/queue-full, 60s) results are memory-only and
   count-capped, so enumeration writes nothing to SQLite. */
interface FailureEntry { expiresAt: number; negative: boolean }
const failureCache = new Map<string, FailureEntry>();
function noteFailure(urlHash: string, negative: boolean, ttlMs: number) {
  failureCache.delete(urlHash);
  failureCache.set(urlHash, { expiresAt: nowMs() + ttlMs, negative });
  const cap = deps.negativeMaxEntries ?? NEGATIVE_MAX_ENTRIES;
  while (failureCache.size > cap) {
    const oldest = failureCache.keys().next().value;
    if (oldest === undefined) break;
    failureCache.delete(oldest);
  }
}
function activeFailure(urlHash: string): FailureEntry | null {
  const entry = failureCache.get(urlHash);
  if (!entry) return null;
  if (entry.expiresAt <= nowMs()) {
    failureCache.delete(urlHash);
    return null;
  }
  return entry;
}

/* Global upstream concurrency cap with bounded queue (M2): a page
   full of cold icons (or an enumeration burst) cannot open
   unbounded CDN fetches; overflow serves fallback/stale. */
let fetchActive = 0;
interface FetchWaiter { grant: () => void; settled: boolean }
const fetchWaiters: FetchWaiter[] = [];
async function acquireFetchSlot(): Promise<(() => void) | null> {
  const cap = Math.max(1, deps.imageMaxConcurrent ?? FETCH_MAX_CONCURRENT);
  if (fetchActive >= cap) {
    if (fetchWaiters.length >= FETCH_MAX_QUEUE) return null;
    /* Round8: the queue was length-bounded but wait-unbounded — 64
       queued cold URLs could each hang for the sum of every fetch
       ahead of them. Waiters now give up after a bounded wait and
       serve fallback/stale; a timed-out waiter removes itself so a
       later release cannot hand it a slot it no longer wants. */
    const waitMs = deps.imageQueueWaitMs ?? FETCH_MAX_WAIT_MS;
    const granted = await new Promise<boolean>((resolve) => {
      const waiter: FetchWaiter = {
        settled: false,
        grant: () => { waiter.settled = true; resolve(true); },
      };
      fetchWaiters.push(waiter);
      const timer = setTimeout(() => {
        if (waiter.settled) return;
        waiter.settled = true;
        const at = fetchWaiters.indexOf(waiter);
        if (at !== -1) fetchWaiters.splice(at, 1);
        resolve(false);
      }, waitMs);
      timer.unref?.();
    });
    if (!granted) return null;
    /* Slot ownership was handed over by the releaser. */
  } else {
    fetchActive += 1;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    let next = fetchWaiters.shift();
    while (next && next.settled) next = fetchWaiters.shift();
    if (next) next.grant();
    else fetchActive -= 1;
  };
}

const inFlight = new Map<string, Promise<ModrinthImageResult>>();

async function loadImage(url: URL, row: CacheRow | null): Promise<ModrinthImageResult> {
  const now = nowMs();
  const urlText = url.toString();
  const urlHash = createHash('sha256').update(urlText).digest('hex');
  const fetchMeta = deps.fetchMeta ?? fetchArtifactWithMeta;
  const staleRow = row && !row.negative && now < row.expires_at + STALE_IF_ERROR_MS
    ? row : null;
  const backoffMs = deps.transientBackoffMs ?? TRANSIENT_BACKOFF_MS;
  const failWith = (negative: boolean, ttlMs: number): ModrinthImageResult => {
    noteFailure(urlHash, negative, ttlMs);
    if (staleRow) return serveRow(staleRow, url, true);
    return fallbackResult(negative ? 3600 : 60);
  };

  const release = await acquireFetchSlot();
  if (!release) return failWith(false, backoffMs);
  let meta: ArtifactFetchMeta;
  try {
    meta = await throttledUpstream(IMAGE_HOST, {
      spacingMs: deps.imageSpacingMs ?? upstreamSpacingMs(IMAGE_HOST),
      maxQueue: FETCH_MAX_QUEUE,
      maxWaitMs: FETCH_MAX_WAIT_MS,
    }, () => fetchMeta(
      urlText, capFor(url), MODRINTH_IMAGE_HOSTS, Date.now() + FETCH_DEADLINE_MS,
      {
        ...(row?.etag && !row.negative
          ? { headers: { 'if-none-match': row.etag } } : {}),
        /* L2: redirect hops must stay on an image path, not just
           on the CDN host. */
        validateUrl: (candidate) => parseModrinthImageUrl(candidate) !== null,
      },
    ));
  } catch (error) {
    if (error instanceof UpstreamThrottleBusy) {
      const cooldownLeft = upstreamCooldownUntil(IMAGE_HOST) - Date.now();
      return failWith(false, Math.max(backoffMs, Math.min(cooldownLeft, 300_000)));
    }
    const status = (error as { status?: unknown })?.status;
    if (status === 404) return failWith(true, NEGATIVE_TTL_MS);
    if (status === 429) {
      /* CDN rate limit: cool the host down for every caller (M2). */
      const wait = rateLimitWaitMs(error) ?? 60_000;
      noteUpstreamCooldown(IMAGE_HOST, wait);
      return failWith(false, Math.max(backoffMs, Math.min(wait, 300_000)));
    }
    return failWith(false, backoffMs);
  } finally {
    release();
  }

  if (meta.status === 304) {
    if (row && !row.negative) {
      const refreshed: CacheRow = {
        ...row,
        etag: meta.etag ?? row.etag,
        fetched_at: now,
        expires_at: now + ttlFor(url),
        accessed_at: now,
      };
      storeRow(refreshed, row);
      failureCache.delete(urlHash);
      return serveRow(refreshed, url);
    }
    /* 304 to a request that sent no If-None-Match (L8): transient,
       never negative-cache a healthy URL for an hour. */
    return failWith(false, backoffMs);
  }
  const declaredRaw = (meta.contentType ?? '').split(';')[0].trim().toLowerCase();
  const declared = declaredRaw === 'image/jpg' ? 'image/jpeg' : declaredRaw;
  if (!imageBytesAllowed(meta.bytes, declared, url)) {
    return failWith(true, NEGATIVE_TTL_MS);
  }
  const fresh: CacheRow = {
    url_hash: urlHash, url: urlText, content_type: declared,
    bytes: meta.bytes, etag: meta.etag,
    fetched_at: now, expires_at: now + ttlFor(url), negative: 0,
    accessed_at: now,
  };
  storeRow(fresh, row);
  failureCache.delete(urlHash);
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
    return { ...fallbackResult(0), status: 400, cacheControl: 'private, no-store' };
  }
  ensureModrinthImageCacheSchema();
  const urlText = url.toString();
  const urlHash = createHash('sha256').update(urlText).digest('hex');
  let row = database().query<CacheRow, [string]>(
    'SELECT * FROM modrinth_image_cache WHERE url_hash = ?',
  ).get(urlHash) ?? null;
  /* Round8: revalidate cached bytes before serving (fresh, stale or
     304-refreshed). A legacy/poisoned row that fails today's checks
     is evicted and treated as a miss — never served, and never kept
     as stale-if-error cover for a failed refetch. */
  if (row && !row.negative
    && !imageBytesAllowed(new Uint8Array(row.bytes), row.content_type, url)) {
    try {
      database().query(
        'DELETE FROM modrinth_image_cache WHERE url_hash = ?').run(urlHash);
      if (cacheStats && cacheStats.db === database()) {
        cacheStats.bytes = Math.max(0,
          cacheStats.bytes - row.bytes.byteLength - ROW_OVERHEAD_BYTES);
        cacheStats.rows = Math.max(0, cacheStats.rows - 1);
      }
    } catch { /* eviction best-effort; row is ignored either way */ }
    row = null;
  }
  const now = nowMs();
  if (row && !row.negative && row.expires_at > now) {
    /* LRU touch, throttled to hourly so hits stay read-only. */
    if (now - (row.accessed_at ?? row.fetched_at) > 3_600_000) {
      try {
        database().query(
          'UPDATE modrinth_image_cache SET accessed_at = ? WHERE url_hash = ?',
        ).run(now, urlHash);
      } catch { /* touch is best-effort */ }
    }
    return serveRow(row, url);
  }
  const failure = activeFailure(urlHash);
  if (failure) {
    const staleRow = row && !row.negative && now < row.expires_at + STALE_IF_ERROR_MS
      ? row : null;
    const result = staleRow
      ? serveRow(staleRow, url, true)
      : fallbackResult(failure.negative ? 3600 : 60);
    return result.fallback && isGalleryPath(url)
      ? { ...result, status: 404 as const } : result;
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
