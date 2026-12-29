import type { APIRoute } from 'astro';
import { hasStaffPermission } from '../../../../server/accounts';
import { BodyTooLargeError, readTextBody } from '../../../../server/http-body';
import { listDeviceTelemetry, recordDeviceTelemetry } from '../../../../server/telemetry';
import { isIP } from 'node:net';
import { envFlagOn } from '../../../../server/env-validation';

export const prerender = false;

export const POST: APIRoute = async ({ request, locals, clientAddress }) => {
  // Hunt68: privacy text says measurement happens only after sign-in;
  // enforce it server-side instead of accepting anonymous rows.
  if (!locals.account) return new Response(null, { status: 401 });
  try {
    const raw = await readTextBody(request, 8192);
    const body = raw ? JSON.parse(raw) : {};
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return new Response(null, { status: 400 });
    }
    const payload = body as Record<string, unknown>;
    const forwarded = envFlagOn(process.env, 'MICAHOST_TRUST_CLOUDFLARE')
      ? (request.headers.get('cf-connecting-ip') ?? '')
      : '';
    // Bughunt14: never record a spoofed/garbage cf-connecting-ip.
    const forwardedIp = forwarded.split(',')[0].trim();
    const ip = isIP(forwardedIp) ? forwardedIp : (clientAddress || '').trim();
    recordDeviceTelemetry({
      accountId: locals.account?.id ?? null,
      viewportW: Number(payload.viewportW ?? 0),
      viewportH: Number(payload.viewportH ?? 0),
      screenW: Number(payload.screenW ?? 0),
      screenH: Number(payload.screenH ?? 0),
      dpr: Number(payload.dpr ?? 1),
      maxTouch: Number(payload.maxTouch ?? 0),
      orientation: String(payload.orientation ?? ''),
      path: String(payload.path ?? '/'),
      userAgent: request.headers.get('user-agent') ?? '',
      ip,
    });
    return new Response(null, { status: 204 });
  } catch (error) {
    return new Response(null, { status: error instanceof BodyTooLargeError ? 413 : 400 });
  }
};

export const GET: APIRoute = async ({ locals, url }) => {
  if (!locals.account || locals.account.role !== 'admin' || !hasStaffPermission(locals.account.id, 6)) {
    return Response.json({ error: 'forbidden' }, { status: 403 });
  }
  const limit = Number(url.searchParams.get('limit') ?? 50);
  const rows = listDeviceTelemetry(limit);
  return Response.json({ count: rows.length, devices: rows }, { headers: { 'Cache-Control': 'no-store' } });
};
