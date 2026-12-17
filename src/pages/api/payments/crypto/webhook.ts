import type { APIRoute } from 'astro';
import { BodyTooLargeError, readTextBody } from '../../../../../server/http-body';
import { processNowPaymentsWebhook, verifyNowPaymentsSignature } from '../../../../../server/payments';

export const prerender = false;

export const POST: APIRoute = async ({ request }) => {
  let rawBody: string;
  try {
    rawBody = await readTextBody(request, 262144);
  } catch (error) {
    return Response.json({ ok: false, reason: 'invalid_body' }, { status: error instanceof BodyTooLargeError ? 413 : 400 });
  }
  if (!verifyNowPaymentsSignature(rawBody, request.headers.get('x-nowpayments-sig'))) {
    return Response.json({ ok: false, reason: 'invalid_signature' }, { status: 401 });
  }
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return Response.json({ ok: false, reason: 'invalid_json' }, { status: 400 });
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return Response.json({ ok: false, reason: 'invalid_payload' }, { status: 400 });
  }
  const result = processNowPaymentsWebhook(payload as Record<string, unknown>);
  return Response.json(result, { status: result.status });
};
