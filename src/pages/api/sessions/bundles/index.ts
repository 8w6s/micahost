import type { APIRoute } from 'astro';
import { apiError } from '../../../../lib/api-error';
import { buySessionBundle, listMyBundles } from '../../../../../server/session-rental';
import { requireIdempotencyKey } from '../../../../../server/idempotency';
import {
  serializeBundle,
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
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return apiError('invalid data', 400);
  }
  try {
    const bundle = buySessionBundle({
      accountId: account.id,
      productId: String(body.product_id ?? ''),
      sessionHours: Number(body.session_hours),
      sessions: Number(body.sessions),
      location: typeof body.location === 'string' ? body.location : '',
      idempotencyKey: requireIdempotencyKey(body, request),
    });
    return Response.json({ bundle: serializeBundle(bundle) }, { status: 201 });
  } catch (error) {
    return sessionErrorResponse(error);
  }
};
