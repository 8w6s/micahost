import type { APIRoute } from 'astro';
import { apiError } from '../../../../../lib/api-error';
import {
  redeemSessionBundle,
  refundSessionBundle,
} from '../../../../../../server/session-rental';
import { sessionErrorResponse, sessionRateLimited } from '../../_shared';
import { requireIdempotencyKey } from '../../../../../../server/idempotency';

export const prerender = false;

const ACTIONS = new Set(['redeem', 'refund']);

export const POST: APIRoute = async ({ locals, params, request }) => {
  const account = locals.account;
  if (!account) return apiError('unauthorized', 401, {}, 'unauthorized');
  const bundleId = String(params.id ?? '');
  const action = String(params.action ?? '');
  if (!ACTIONS.has(action)) return apiError('not_found', 404, {}, 'not_found');
  if (sessionRateLimited(account.id, 'bundle')) {
    return apiError('rate limited', 429);
  }
  let body: Record<string, unknown> = {};
  try {
    const text = await request.text();
    if (text) body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return apiError('invalid data', 400);
  }
  try {
    if (action === 'redeem') {
      const session = redeemSessionBundle({
        bundleId,
        accountId: account.id,
        splitCount: Number(body.split_count ?? 4),
        title: typeof body.title === 'string' ? body.title : '',
        idempotencyKey: requireIdempotencyKey(body, request),
      });
      return Response.json({ ok: true, id: session.id, invite_code: session.invite_code });
    }
    const refund = refundSessionBundle(bundleId, account.id, Date.now(), requireIdempotencyKey(body, request));
    return Response.json({ ok: true, ...refund });
  } catch (error) {
    return sessionErrorResponse(error);
  }
};
