import type { APIRoute } from 'astro';
import { collectHealth, healthHttpStatus } from '../../../server/health';

export const prerender = false;

const startedAt = Date.now();

/**
 * Web-process health. Schedulers run in the API process, so they are
 * reported by the API `/health` instead (schedulers: null here). The
 * legacy `ok`/`db` fields stay for existing monitors.
 */
export const GET: APIRoute = () => {
  const report = collectHealth({ startedAt, heartbeats: null });
  return Response.json(
    {
      ok: report.status !== 'error',
      db: report.checks.db.ok ? 'ok' : 'error',
      ...report,
    },
    {
      status: healthHttpStatus(report),
      headers: { 'Cache-Control': 'no-store' },
    },
  );
};
