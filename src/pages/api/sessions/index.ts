import type { APIRoute } from 'astro';
import { apiError } from '../../../lib/api-error';
import {
  bundlePriceVnd,
  createRentalSession,
  listMyBundles,
  listMyRentalSessions,
  listSessionNotices,
  listSessionProducts,
  sessionPriceVnd,
  sessionBundlePacks,
} from '../../../../server/session-rental';
import { requireIdempotencyKey } from '../../../../server/idempotency';
import {
  serializeBundle,
  serializeSessionView,
  sessionBodyInt,
  sessionBodyObject,
  sessionErrorResponse,
  sessionRateLimited,
} from './_shared';

export const prerender = false;

export const GET: APIRoute = async ({ locals }) => {
  const account = locals.account;
  if (!account) return apiError('unauthorized', 401, {}, 'unauthorized');
  return Response.json({
    sessions: listMyRentalSessions(account.id).map(serializeSessionView),
    bundles: listMyBundles(account.id).map(serializeBundle),
    notices: listSessionNotices(account.id),
    bundle_packs: sessionBundlePacks(),
    products: listSessionProducts().map((product) => ({
      ...product,
      session_prices: Object.fromEntries(
        [1, 2, 3, 4, 5, 6, 8, 10, 12].map((hours) => [hours, sessionPriceVnd(product.ram, hours, product.session_3h_vnd)]),
      ),
      bundle_prices: Object.fromEntries(
        [1, 2, 3, 4, 5, 6, 8, 10, 12].map((hours) => [
          hours,
          sessionBundlePacks().map((pack) => bundlePriceVnd(product.ram, hours, pack.sessions, product.session_3h_vnd)),
        ]),
      ),
    })),
  }, { headers: { 'Cache-Control': 'no-store' } });
};

export const POST: APIRoute = async ({ locals, request }) => {
  const account = locals.account;
  if (!account) return apiError('unauthorized', 401, {}, 'unauthorized');
  if (sessionRateLimited(account.id, 'create')) {
    return apiError('session create rate limited', 429);
  }
  let body: Record<string, unknown> | null;
  try {
    body = sessionBodyObject(await request.json());
  } catch {
    return apiError('invalid data', 400);
  }
  const durationHours = body ? sessionBodyInt(body.duration_hours) : null;
  const splitCount = body ? sessionBodyInt(body.split_count) : null;
  if (!body || durationHours === null || splitCount === null
    || typeof body.product_id !== 'string') {
    return apiError('invalid data', 400);
  }
  try {
    const session = createRentalSession({
      idempotencyKey: requireIdempotencyKey(body, request),
      hostAccountId: account.id,
      productId: body.product_id,
      durationHours,
      splitCount,
      title: typeof body.title === 'string' ? body.title : '',
      location: typeof body.location === 'string' ? body.location : '',
    });
    return Response.json({ id: session.id, invite_code: session.invite_code }, { status: 201 });
  } catch (error) {
    return sessionErrorResponse(error);
  }
};
