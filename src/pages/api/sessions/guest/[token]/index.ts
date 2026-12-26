import type { APIRoute } from 'astro';
import { apiError } from '../../../../../lib/api-error';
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
  const token = String(context.params.token ?? '');
  const paymentId = context.url.searchParams.get('payment_id');
  if (guestRateLimited(ip, paymentId ? 'status' : 'view', token)) {
    return apiError('guest view rate limited', 429, {}, undefined, { 'Cache-Control': 'no-store' });
  }
  if (paymentId) {
    const status = getGuestPaymentStatus(token, paymentId);
    if (!status) {
      return apiError('guest link invalid', 404, {}, undefined, { 'Cache-Control': 'no-store' });
    }
    return Response.json(status, { headers: { 'Cache-Control': 'no-store' } });
  }
  const view = getGuestSessionView(token);
  if (!view) {
    return apiError('guest link invalid', 404, {}, undefined, { 'Cache-Control': 'no-store' });
  }
  return Response.json(view, { headers: { 'Cache-Control': 'no-store' } });
};
