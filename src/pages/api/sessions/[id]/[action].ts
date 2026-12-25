import type { APIRoute } from 'astro';
import {
  cancelRentalSession,
  coverRemainingWithWallet,
  createShareQrInvoice,
  extendRentalSession,
  getRentalSessionView,
  leaveRentalSession,
  payShareWithWallet,
} from '../../../../../server/session-rental';
import { createPaymentQr, getPaymentSettings, paymentMemo } from '../../../../../server/shop';
import { serializeSessionView, sessionErrorResponse, sessionRateLimited } from '../_shared';

export const prerender = false;

const ACTIONS = new Set(['pay-wallet', 'pay-qr', 'cover', 'cancel', 'leave', 'kick', 'extend']);

export const POST: APIRoute = async ({ locals, params, request }) => {
  const account = locals.account;
  if (!account) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const sessionId = String(params.id ?? '');
  const action = String(params.action ?? '');
  if (!ACTIONS.has(action)) return Response.json({ error: 'not_found' }, { status: 404 });
  if (sessionRateLimited(account.id, 'action')) {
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
    let extra: Record<string, unknown> = {};
    switch (action) {
      case 'pay-wallet':
        payShareWithWallet(sessionId, account.id);
        break;
      case 'pay-qr': {
        const invoice = createShareQrInvoice(sessionId, account.id);
        const settings = getPaymentSettings();
        const qr = await createPaymentQr(
          { number: invoice.number, amount: invoice.amount },
          settings,
        );
        extra = {
          invoice_id: invoice.invoiceId,
          invoice_number: invoice.number,
          amount: invoice.amount,
          share_amount: invoice.shareAmount ?? invoice.amount,
          memo: paymentMemo(invoice.number),
          qr,
          bank_name: settings.bank_name,
          account_number: settings.account_number,
          account_name: settings.account_name,
        };
        break;
      }
      case 'cover':
        extra = { covered: coverRemainingWithWallet(sessionId, account.id).covered };
        break;
      case 'cancel':
        cancelRentalSession(sessionId, account.id);
        break;
      case 'leave':
        leaveRentalSession(sessionId, account.id);
        break;
      case 'kick':
        leaveRentalSession(sessionId, account.id, String(body.member_id ?? ''));
        break;
      case 'extend':
        extra = { ...extendRentalSession(sessionId, account.id, Number(body.hours)) };
        break;
    }
    const view = getRentalSessionView(sessionId, account.id);
    return Response.json({ ok: true, ...extra, session: view ? serializeSessionView(view) : null });
  } catch (error) {
    return sessionErrorResponse(error);
  }
};
