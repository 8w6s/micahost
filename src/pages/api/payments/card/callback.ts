import type { APIRoute } from 'astro';
import { paymentWebhookRateLimited } from '../../../../../server/rate-limit';
import { database } from '../../../../../server/accounts';
import { BodyTooLargeError, readTextBody } from '../../../../../server/http-body';
import { processCardCallback, verifyCardCallbackSignature } from '../../../../../server/card-topup';
import { createLogger } from '../../../../../server/logger';
import { recordPaymentWebhook } from '../../../../../server/metrics';

const log = createLogger({ component: 'payments' });

export const prerender = false;

/**
 * Callback cổng thẻ cào. Chữ ký HMAC-SHA256 trên raw body
 * (header `x-mica-signature`, secret cấu hình ở Admin/env); thiếu secret
 * ở production thì từ chối mọi callback (fail closed). Replay an toàn:
 * credit đúng một lần theo trạng thái thẻ.
 */
export const POST: APIRoute = async ({ request, clientAddress }) => {
  if (paymentWebhookRateLimited('card', clientAddress, request, () => database())) {
    return Response.json({ ok: false, reason: 'rate_limited' }, { status: 429 });
  }
  let rawBody: string;
  try {
    rawBody = await readTextBody(request, 262144);
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return Response.json({ ok: false, reason: 'payload_too_large' }, { status: 413 });
    }
    return Response.json({ ok: false, reason: 'invalid_body' }, { status: 400 });
  }
  if (!verifyCardCallbackSignature(rawBody, request.headers.get('x-mica-signature'))) {
    return Response.json({ ok: false, reason: 'unauthorized' }, { status: 401 });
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
  /* R3: controlled JSON 500 + log/metric on process throw (retry-safe). */
  try {
    const result = processCardCallback(payload as Record<string, unknown>);
    recordPaymentWebhook('card', result.ok ? 'ok' : 'rejected');
    return Response.json(result, { status: result.status });
  } catch (error) {
    log.error('payment.webhook-error', { provider: 'card', err: error });
    recordPaymentWebhook('card', 'error');
    return Response.json({ ok: false, reason: 'internal_error' }, { status: 500 });
  }
};
