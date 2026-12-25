import type { APIRoute } from 'astro';
import { metricsTokenMatches } from '../../../server/metrics';
import { renderMetrics } from '../../../server/observability';

export const prerender = false;

const startedAt = Date.now();

/**
 * Prometheus metrics for the web process — never public. Scrape with
 * `Authorization: Bearer $MICAHOST_METRICS_TOKEN` (falls back to
 * MICAHOST_HEALTH_TOKEN), or open while signed in as admin. The API
 * process exposes its own counters at /metrics on the API port.
 */
export const GET: APIRoute = (context) => {
  const presented = context.request.headers.get('authorization')
    ?? context.request.headers.get('x-metrics-token');
  const isAdmin = context.locals.account?.role === 'admin';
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
