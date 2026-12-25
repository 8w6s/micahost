import type { APIRoute } from 'astro';
import { getInvitePreview, joinRentalSession } from '../../../../server/session-rental';
import { guestClientIp, sessionErrorResponse, sessionRateLimited } from './_shared';

export const prerender = false;

/** Xem trước buổi qua mã mời (chỉ thông tin cần để quyết định tham gia). */
export const GET: APIRoute = async (context) => {
  const { locals, url } = context;
  const account = locals.account;
  if (!account) return Response.json({ error: 'unauthorized' }, { status: 401 });
  // M4: preview is rate-limited per account and per IP (code-guessing oracle).
  if (sessionRateLimited(account.id, 'preview') || sessionRateLimited(0, `preview-ip:${guestClientIp(context, context.request)}`)) {
    return Response.json({ error: 'Thử mã mời quá nhiều lần, chờ một lúc rồi thử lại.' }, { status: 429 });
  }
  const preview = getInvitePreview(url.searchParams.get('code') ?? '', account.id);
  if (!preview) return Response.json({ error: 'Mã mời không tồn tại.' }, { status: 404 });
  const { session } = preview;
  return Response.json({
    id: session.id,
    title: session.title,
    product_name: session.product_name,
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
  if (!account) return Response.json({ error: 'unauthorized' }, { status: 401 });
  if (sessionRateLimited(account.id, 'join')) {
    return Response.json({ error: 'Thử mã mời quá nhiều lần, chờ một lúc rồi thử lại.' }, { status: 429 });
  }
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ error: 'Dữ liệu không hợp lệ.' }, { status: 400 });
  }
  try {
    const session = joinRentalSession(String(body.code ?? ''), account.id);
    return Response.json({ id: session.id });
  } catch (error) {
    return sessionErrorResponse(error);
  }
};
