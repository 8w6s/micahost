import type { APIRoute } from 'astro';
import { apiError } from '../../../../../lib/api-error';
import { createGuestQrPayment } from '../../../../../../server/session-rental';
import { getAdminInvoiceById } from '../../../../../../server/shop';
import { createInvoicePaymentQr } from '../../../../../../server/payments';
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
    /* QR from the invoice payment snapshot (SePay/manual), like the
       customer invoice page — not the live manual bank settings. */
    const invoiceQr = await createInvoicePaymentQr(
      (payment.invoiceId ? getAdminInvoiceById(payment.invoiceId) : null)
        ?? { number: payment.number, amount: payment.amount, payment_bank_name: null, payment_bank_bin: null, payment_account_number: null, payment_account_name: null, payment_note: null, payment_sepay_snapshot_version: null, payment_sepay_enabled: null, payment_sepay_bank_code: null, payment_sepay_bank_name: null, payment_sepay_account_number: null, payment_sepay_account_name: null, payment_sepay_memo_prefix: null },
      payment.amount,
    );
    return Response.json({
      ok: true,
      payment_id: payment.paymentId,
      amount: payment.amount,
      memo: invoiceQr.memo,
      qr: invoiceQr.qr,
      bank_name: invoiceQr.bank_name,
      account_number: invoiceQr.account_number,
      account_name: invoiceQr.account_name,
      payment_method: invoiceQr.method,
      expires_at: payment.expiresAt,
    });
  } catch (error) {
    return sessionErrorResponse(error);
  }
};
