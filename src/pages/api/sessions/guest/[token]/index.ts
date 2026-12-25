import type { APIRoute } from 'astro';
import {
  getGuestPaymentStatus,
  getGuestSessionView,
} from '../../../../../../server/session-rental';
import { guestClientIp, guestRateLimited } from '../../_shared';

export const prerender = false;

/**
 * Trang khách mời công khai (không cần tài khoản): chỉ trả thông tin tối
 * thiểu của buổi qua token đã ký. Token sai/hết hạn/thu hồi đều 404 giống
 * nhau để không lộ buổi nào tồn tại. Rate-limit theo IP.
 */
export const GET: APIRoute = async (context) => {
  const ip = guestClientIp(context, context.request);
  if (guestRateLimited(ip, 'view')) {
    return Response.json(
      { error: 'Bạn xem quá nhanh, chờ một lúc rồi thử lại.' },
      { status: 429, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  const token = String(context.params.token ?? '');
  const paymentId = context.url.searchParams.get('payment_id');
  if (paymentId) {
    const status = getGuestPaymentStatus(token, paymentId);
    if (!status) {
      return Response.json(
        { error: 'Link khách mời không tồn tại hoặc đã hết hạn.' },
        { status: 404, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    return Response.json(status, { headers: { 'Cache-Control': 'no-store' } });
  }
  const view = getGuestSessionView(token);
  if (!view) {
    return Response.json(
      { error: 'Link khách mời không tồn tại hoặc đã hết hạn.' },
      { status: 404, headers: { 'Cache-Control': 'no-store' } },
    );
  }
  return Response.json(view, { headers: { 'Cache-Control': 'no-store' } });
};
