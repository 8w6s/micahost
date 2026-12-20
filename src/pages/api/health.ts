import type { APIRoute } from 'astro';
import { database } from '../../../server/accounts';

export const prerender = false;

const startedAt = Date.now();

export const GET: APIRoute = () => {
  try {
    database().query('SELECT 1 AS ok').get();
    return Response.json(
      {
        ok: true,
        db: 'ok',
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        mode: process.env.MICAHOST_DEMO_MODE === '1' ? 'demo' : 'production',
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch {
    return Response.json(
      { ok: false, db: 'error' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }
};
