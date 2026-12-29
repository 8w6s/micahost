import type { APIRoute } from 'astro';
import { apiError } from '../../../lib/api-error';
import { getInvitePreview, joinRentalSession } from '../../../../server/session-rental';
import { guestClientIp, sessionBodyObject, sessionErrorResponse, sessionRateLimited } from './_shared';

export const prerender = false;

/** Xem trước buổi qua mã mời (chỉ thông tin cần để quyết định tham gia). */
export const GET: APIRoute = async (context) => {
  const { locals, url } = context;
  const account = locals.account;
  if (!account) return apiError('unauthorized', 401, {}, 'unauthorized');
  // M4: preview is rate-limited per account and per IP (code-guessing oracle).
  if (sessionRateLimited(account.id, 'preview') || sessionRateLimited(0, `preview-ip:${guestClientIp(context, context.request)}`)) {
    return apiError('invite rate limited', 429);
  }
  const preview = getInvitePreview(url.searchParams.get('code') ?? '', account.id);
  if (!preview) return apiError('invite not found', 404);
  const { session } = preview;
  return Response.json({
    id: session.id,
    title: session.title,
    product_name: session.product_name,
    version_label: preview.version_label,
    duration_hours: session.duration_hours,
    split_count: session.split_count,
    total_amount: session.total_amount,
    friend_share: preview.friend_share,
    paid_total: preview.paid_total,
    member_count: preview.member_count,
    host_display_name: preview.host_display_name,
    status: session.status,
    collect_deadline_at: session.collect_deadline_at,
    already_member: preview.already_member,
  }, { headers: { 'Cache-Control': 'no-store' } });
};

export const POST: APIRoute = async ({ locals, request }) => {
  const account = locals.account;
  if (!account) return apiError('unauthorized', 401, {}, 'unauthorized');
  if (sessionRateLimited(account.id, 'join')) {
    return apiError('invite rate limited', 429);
  }
  let body: Record<string, unknown> | null;
  try {
    body = sessionBodyObject(await request.json());
  } catch {
    return apiError('invalid data', 400);
  }
  if (!body || typeof body.code !== 'string') return apiError('invalid data', 400);
  try {
    const session = joinRentalSession(body.code, account.id);
    return Response.json({ id: session.id });
  } catch (error) {
    return sessionErrorResponse(error);
  }
};
