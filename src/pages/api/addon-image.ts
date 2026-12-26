import type { APIRoute } from 'astro';
import { getModrinthImage } from '../../../server/modrinth-images';
import { RateLimiter } from '../../../server/rate-limit';

export const prerender = false;

const limiter = new RateLimiter();

/**
 * Same-origin cache proxy for Modrinth project artwork (icons +
 * featured gallery). The browser only ever loads images from here —
 * never hotlinks cdn.modrinth.com — so CSP img-src stays 'self'.
 * Signed-in only (panel surface), rate-limited per account; the
 * upstream URL is allowlist-validated in server/modrinth-images.ts
 * and any failure serves the mica fallback tile.
 */
export const GET: APIRoute = async (context) => {
  const account = context.locals.account;
  if (!account) return new Response('Login required', { status: 401 });
  if (!limiter.allow(`addon-image:${account.id}`, 600, 60_000)) {
    return new Response('Too many requests', { status: 429 });
  }
  const result = await getModrinthImage(context.url.searchParams.get('u') ?? '');
  const headers: Record<string, string> = {
    'Content-Type': result.contentType,
    'Cache-Control': result.cacheControl,
    ETag: result.etag,
    'X-Content-Type-Options': 'nosniff',
    /* Project SVG icons are third-party markup: sandbox them so a
       direct navigation can never run script in our origin. */
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Referrer-Policy': 'no-referrer',
  };
  if (result.status === 200
    && context.request.headers.get('if-none-match') === result.etag) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(result.bytes as BodyInit, { status: result.status, headers });
};
