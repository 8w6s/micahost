import type { APIRoute } from 'astro';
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
  if (!account) return Response.json({ error: 'unauthorized' }, { status: 401 });
  return Response.json(
    { bundles: listMyBundles(account.id).map(serializeBundle) },
    { headers: { 'Cache-Control': 'no-store' } },
  );
};

/** Mua gói buổi bằng số dư ví (giá cố định phía server). */
export const POST: APIRoute = async ({ locals, request }) => {
  const account = locals.account;
  if (!account) return Response.json({ error: 'unauthorized' }, { status: 401 });
  if (sessionRateLimited(account.id, 'bundle')) {
    return Response.json({ error: 'Thao tác quá nhanh, chờ một lúc rồi thử lại.' }, { status: 429 });
  }
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ error: 'Dữ liệu không hợp lệ.' }, { status: 400 });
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
