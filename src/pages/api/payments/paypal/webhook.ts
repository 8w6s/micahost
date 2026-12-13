import type { APIRoute } from 'astro';
import { processPaypalWebhook, verifyPaypalWebhookSignature } from '../../../../../server/payments';

export const prerender = false;

export const POST: APIRoute = async ({ request }) => {
  const rawBody = await request.text();
  const valid = await verifyPaypalWebhookSignature(request.headers, rawBody);
  if (!valid) {
    return Response.json({ ok: false, reason: 'invalid_signature' }, { status: 401 });
  }
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return Response.json({ ok: false, reason: 'invalid_json' }, { status: 400 });
  }
  const result = processPaypalWebhook((payload ?? {}) as Record<string, unknown>);
  return Response.json(result, { status: result.status });
};
