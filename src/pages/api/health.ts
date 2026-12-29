import type { APIRoute } from 'astro';
import { collectHealthCached, healthHttpStatus, healthTokenMatches, publicHealthReport } from '../../../server/health';
import { RateLimiter } from '../../../server/rate-limit';
import { clientIpOf } from '../../lib/client-ip';

export const prerender = false;

const startedAt = Date.now();
const limiter = new RateLimiter();

/**
 * L10: public health is a coarse status only (no DB size / disk bytes /
 * scheduler names / node topology), cached and rate-limited. Detailed
 * diagnostics live in the admin panel; a monitor holding
 * MICAHOST_HEALTH_TOKEN can request the full report.
 */
export const GET: APIRoute = (context) => {
  if (!limiter.allow(`health:${clientIpOf(context)}`, 60, 60_000)) {
    return Response.json({ ok: false, status: 'error' }, { status: 429, headers: { 'Cache-Control': 'no-store' } });
  }
  const report = collectHealthCached({ startedAt, heartbeats: null });
  const token = process.env.MICAHOST_HEALTH_TOKEN?.trim();
  const presented = context.request.headers.get('x-health-token')?.trim();
  const detailed = healthTokenMatches(presented, token);
  return Response.json(detailed ? { ok: report.status !== 'error', db: report.checks.db.ok ? 'ok' : 'error', ...report } : publicHealthReport(report), {
    status: healthHttpStatus(report),
    headers: { 'Cache-Control': 'no-store' },
  });
};
