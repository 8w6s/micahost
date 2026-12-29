import type { APIRoute } from 'astro';
import { paymentWebhookRateLimited } from '../../../../../server/rate-limit';
import { database } from '../../../../../server/accounts';
import { BodyTooLargeError, readTextBody } from '../../../../../server/http-body';
import { processSepayWebhook, verifySepayAuthorization } from '../../../../../server/payments';
import { createLogger } from '../../../../../server/logger';
import { recordPaymentWebhook } from '../../../../../server/metrics';

const log = createLogger({ component: 'payments' });
const done = (outcome: string, response: Response) => {
  recordPaymentWebhook('sepay', outcome);
  log.info('payment.webhook', { provider: 'sepay', outcome, status: response.status });
  return response;
};

export const prerender = false;

export const POST: APIRoute = async ({ request, clientAddress }) => {
  if (paymentWebhookRateLimited('sepay', clientAddress, request, () => database())) {
    return Response.json({ ok: false, reason: 'rate_limited' }, { status: 429 });
  }
  if (!verifySepayAuthorization(request.headers.get('authorization'))) {
    return done('unauthorized', Response.json({ ok: false, reason: 'unauthorized' }, { status: 401 }));
  }
  let payload: unknown;
  try {
    payload = JSON.parse(await readTextBody(request, 262144));
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      return done('payload_too_large', Response.json({ ok: false, reason: 'payload_too_large' }, { status: 413 }));
    }
    return done('invalid_json', Response.json({ ok: false, reason: 'invalid_json' }, { status: 400 }));
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return done('invalid_payload', Response.json({ ok: false, reason: 'invalid_payload' }, { status: 400 }));
  }
  /* R3: controlled JSON 500 + log/metric on process throw (retry-safe). */
  try {
    const result = processSepayWebhook(payload as Record<string, unknown>);
    return done(result.ok ? 'ok' : 'rejected', Response.json({ ...result, success: result.ok }, { status: result.status }));
  } catch (error) {
    log.error('payment.webhook-error', { provider: 'sepay', err: error });
    return done('error', Response.json({ ok: false, success: false, reason: 'internal_error' }, { status: 500 }));
  }
};
