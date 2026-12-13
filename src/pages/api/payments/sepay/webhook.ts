import type { APIRoute } from 'astro';
import { processSepayWebhook, verifySepayAuthorization } from '../../../../../server/payments';

export const prerender = false;

export const POST: APIRoute = async ({ request }) => {
  if (!verifySepayAuthorization(request.headers.get('authorization'))) {
    return Response.json({ ok: false, reason: 'unauthorized' }, { status: 401 });
  }
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ ok: false, reason: 'invalid_json' }, { status: 400 });
  }
  if (!payload || typeof payload !== 'object') {
    return Response.json({ ok: false, reason: 'invalid_payload' }, { status: 400 });
  }
  const result = processSepayWebhook(payload as Record<string, unknown>);
  return Response.json({ ...result, success: result.ok }, { status: result.status });
};
