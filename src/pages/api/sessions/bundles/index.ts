import type { APIRoute } from 'astro';
import { apiError } from '../../../../lib/api-error';
import { buySessionBundle, listMyBundles } from '../../../../../server/session-rental';
import { requireIdempotencyKey } from '../../../../../server/idempotency';
import {
  serializeBundle,
  sessionBodyInt,
  sessionBodyObject,
  sessionErrorResponse,
  sessionRateLimited,
} from '../_shared';

export const prerender = false;

export const GET: APIRoute = async ({ locals }) => {
  const account = locals.account;
  if (!account) return apiError('unauthorized', 401, {}, 'unauthorized');
  return Response.json(
    { bundles: listMyBundles(account.id).map(serializeBundle) },
    { headers: { 'Cache-Control': 'no-store' } },
  );
};

/** Mua gói buổi bằng số dư ví (giá cố định phía server). */
export const POST: APIRoute = async ({ locals, request }) => {
  const account = locals.account;
  if (!account) return apiError('unauthorized', 401, {}, 'unauthorized');
  if (sessionRateLimited(account.id, 'bundle')) {
    return apiError('rate limited', 429);
  }
  let body: Record<string, unknown> | null;
  try {
    body = sessionBodyObject(await request.json());
  } catch {
    return apiError('invalid data', 400);
  }
  const sessionHours = body ? sessionBodyInt(body.session_hours) : null;
  const sessions = body ? sessionBodyInt(body.sessions) : null;
  if (!body || sessionHours === null || sessions === null
    || typeof body.product_id !== 'string') {
    return apiError('invalid data', 400);
  }
  try {
    const bundle = buySessionBundle({
      accountId: account.id,
      productId: body.product_id,
      sessionHours,
      sessions,
      location: typeof body.location === 'string' ? body.location : '',
      idempotencyKey: requireIdempotencyKey(body, request),
    });
    return Response.json({ bundle: serializeBundle(bundle) }, { status: 201 });
  } catch (error) {
    return sessionErrorResponse(error);
  }
};
