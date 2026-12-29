import type { APIRoute } from 'astro';
import { isFullAdmin } from '../../../server/accounts';
import { metricsTokenMatches } from '../../../server/metrics';
import { renderMetrics } from '../../../server/observability';
import { RateLimiter } from '../../../server/rate-limit';
import { clientIpOf } from '../../lib/client-ip';

export const prerender = false;

const startedAt = Date.now();
const limiter = new RateLimiter();

/**
 * Prometheus metrics for the web process — never public. Scrape with
 * `Authorization: Bearer $MICAHOST_METRICS_TOKEN` (falls back to
 * MICAHOST_HEALTH_TOKEN), or open while signed in as FULL admin
 * (bughunt5 L4: limited staff have no business reading route labels).
 * Rate-limited like the API route. The API
 * process exposes its own counters at /metrics on the API port.
 */
export const GET: APIRoute = (context) => {
  const presented = context.request.headers.get('authorization')
    ?? context.request.headers.get('x-metrics-token');
  if (!limiter.allow(`metrics:${clientIpOf(context)}`, 60, 60_000)) {
    return new Response('rate limited\n', { status: 429, headers: { 'Cache-Control': 'no-store' } });
  }
  const account = context.locals.account;
  const isAdmin = account?.role === 'admin' && isFullAdmin(account.id);
  if (!isAdmin && !metricsTokenMatches(presented)) {
    return new Response('unauthorized\n', {
      status: 401,
      headers: { 'Cache-Control': 'no-store', 'WWW-Authenticate': 'Bearer' },
    });
  }
  return new Response(renderMetrics('web', startedAt), {
    status: 200,
    headers: {
      'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
};
