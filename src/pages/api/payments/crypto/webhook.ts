import type { APIRoute } from 'astro';
import { paymentWebhookRateLimited } from '../../../../../server/rate-limit';
import { database } from '../../../../../server/accounts';
import { BodyTooLargeError, readTextBody } from '../../../../../server/http-body';
import { processNowPaymentsWebhook, verifyNowPaymentsSignature } from '../../../../../server/payments';
import { createLogger } from '../../../../../server/logger';
import { recordPaymentWebhook } from '../../../../../server/metrics';

const log = createLogger({ component: 'payments' });
const done = (outcome: string, response: Response) => {
  recordPaymentWebhook('crypto', outcome);
  log.info('payment.webhook', { provider: 'crypto', outcome, status: response.status });
  return response;
};

export const prerender = false;

export const POST: APIRoute = async ({ request, clientAddress }) => {
  if (paymentWebhookRateLimited('crypto', clientAddress, request, () => database())) {
    return Response.json({ ok: false, reason: 'rate_limited' }, { status: 429 });
  }
  let rawBody: string;
  try {
    rawBody = await readTextBody(request, 262144);
  } catch (error) {
    return done('invalid_body', Response.json({ ok: false, reason: 'invalid_body' }, { status: error instanceof BodyTooLargeError ? 413 : 400 }));
  }
  if (!verifyNowPaymentsSignature(rawBody, request.headers.get('x-nowpayments-sig'))) {
    return done('invalid_signature', Response.json({ ok: false, reason: 'invalid_signature' }, { status: 401 }));
  }
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return done('invalid_json', Response.json({ ok: false, reason: 'invalid_json' }, { status: 400 }));
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return done('invalid_payload', Response.json({ ok: false, reason: 'invalid_payload' }, { status: 400 }));
  }
  /* R3: a process throw must be a controlled JSON 500 so the gateway
     retries, with log + metric — not an Astro HTML 500 with no trace. */
  try {
    const result = processNowPaymentsWebhook(payload as Record<string, unknown>);
    return done(result.ok ? 'ok' : 'rejected', Response.json(result, { status: result.status }));
  } catch (error) {
    log.error('payment.webhook-error', { provider: 'crypto', err: error });
    return done('error', Response.json({ ok: false, reason: 'internal_error' }, { status: 500 }));
  }
};
