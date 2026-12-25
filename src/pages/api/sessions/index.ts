import type { APIRoute } from 'astro';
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
  sessionErrorResponse,
  sessionRateLimited,
} from './_shared';

export const prerender = false;

export const GET: APIRoute = async ({ locals }) => {
  const account = locals.account;
  if (!account) return Response.json({ error: 'unauthorized' }, { status: 401 });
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
  if (!account) return Response.json({ error: 'unauthorized' }, { status: 401 });
  if (sessionRateLimited(account.id, 'create')) {
    return Response.json({ error: 'Tạo buổi quá nhanh, chờ một lúc rồi thử lại.' }, { status: 429 });
  }
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ error: 'Dữ liệu không hợp lệ.' }, { status: 400 });
  }
  try {
    const session = createRentalSession({
      idempotencyKey: requireIdempotencyKey(body, request),
      hostAccountId: account.id,
      productId: String(body.product_id ?? ''),
      durationHours: Number(body.duration_hours),
      splitCount: Number(body.split_count),
      title: typeof body.title === 'string' ? body.title : '',
      location: typeof body.location === 'string' ? body.location : '',
    });
    return Response.json({ id: session.id, invite_code: session.invite_code }, { status: 201 });
  } catch (error) {
    return sessionErrorResponse(error);
  }
};
