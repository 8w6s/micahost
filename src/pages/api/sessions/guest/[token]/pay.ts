import type { APIRoute } from 'astro';
import { apiError } from '../../../../../lib/api-error';
import { createGuestQrPayment } from '../../../../../../server/session-rental';
import {
  createPaymentQr,
  getPaymentSettings,
  paymentMemo,
} from '../../../../../../server/shop';
import {
  guestClientIp,
  guestRateLimited,
  sessionBodyObject,
  sessionErrorResponse,
} from '../../_shared';

export const prerender = false;

/**
 * Khách mời tạo QR trả phần chia. Số tiền cố định phía server (client chỉ
 * gửi tên hiển thị + guest_key chống trùng); rate-limit chặt theo IP.
 * CSRF origin check của middleware vẫn áp dụng cho POST này.
 */
export const POST: APIRoute = async (context) => {
  const ip = guestClientIp(context, context.request);
  if (guestRateLimited(ip, 'pay')) {
    return apiError('guest pay rate limited', 429);
  }
  let body: Record<string, unknown> | null;
  try {
    body = sessionBodyObject(await context.request.json());
  } catch {
    return apiError('invalid data', 400);
  }
  if (!body) return apiError('invalid data', 400);
  try {
    const payment = createGuestQrPayment(String(context.params.token ?? ''), {
      displayName: typeof body.display_name === 'string' ? body.display_name : '',
      guestKey: typeof body.guest_key === 'string' ? body.guest_key : '',
    });
    if (payment.status === 'credited') {
      return Response.json({ ok: true, already_credited: true, ...payment });
    }
    const settings = getPaymentSettings();
    const qr = await createPaymentQr(
      { number: payment.number, amount: payment.amount },
      settings,
    );
    return Response.json({
      ok: true,
      payment_id: payment.paymentId,
      amount: payment.amount,
      memo: paymentMemo(payment.number),
      qr,
      bank_name: settings.bank_name,
      account_number: settings.account_number,
      account_name: settings.account_name,
      expires_at: payment.expiresAt,
    });
  } catch (error) {
    return sessionErrorResponse(error);
  }
};
