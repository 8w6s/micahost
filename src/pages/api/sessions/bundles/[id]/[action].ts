import type { APIRoute } from 'astro';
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
  if (!account) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const bundleId = String(params.id ?? '');
  const action = String(params.action ?? '');
  if (!ACTIONS.has(action)) return Response.json({ error: 'not_found' }, { status: 404 });
  if (sessionRateLimited(account.id, 'bundle')) {
    return Response.json({ error: 'Thao tác quá nhanh, chờ một lúc rồi thử lại.' }, { status: 429 });
  }
  let body: Record<string, unknown> = {};
  try {
    const text = await request.text();
    if (text) body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return Response.json({ error: 'Dữ liệu không hợp lệ.' }, { status: 400 });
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
