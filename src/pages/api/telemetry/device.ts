import type { APIRoute } from 'astro';
import { listDeviceTelemetry, recordDeviceTelemetry } from '../../../../server/telemetry';

export const prerender = false;

export const POST: APIRoute = async ({ request, locals, clientAddress }) => {
  try {
    const raw = await request.text();
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    const forwarded = request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || '';
    const ip = (forwarded.split(',')[0] || clientAddress || '').trim();
    recordDeviceTelemetry({
      accountId: locals.account?.id ?? null,
      viewportW: Number(body.viewportW ?? 0),
      viewportH: Number(body.viewportH ?? 0),
      screenW: Number(body.screenW ?? 0),
      screenH: Number(body.screenH ?? 0),
      dpr: Number(body.dpr ?? 1),
      maxTouch: Number(body.maxTouch ?? 0),
      orientation: String(body.orientation ?? ''),
      path: String(body.path ?? '/'),
      userAgent: request.headers.get('user-agent') ?? '',
      ip,
    });
    return new Response(null, { status: 204 });
  } catch {
    return new Response(null, { status: 400 });
  }
};

export const GET: APIRoute = async ({ locals, url }) => {
  if (!locals.account || locals.account.role !== 'admin') {
    return Response.json({ error: 'forbidden' }, { status: 403 });
  }
  const limit = Number(url.searchParams.get('limit') ?? 50);
  const rows = listDeviceTelemetry(limit);
  return Response.json({ count: rows.length, devices: rows }, { headers: { 'Cache-Control': 'no-store' } });
};
