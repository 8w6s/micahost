import type { APIRoute } from 'astro';
import { apiError } from '../../../../lib/api-error';
import {
  cancelRentalSession,
  coverRemainingWithWallet,
  createExtendQrInvoice,
  createGuestLink,
  createShareQrInvoice,
  extendRentalSession,
  getRentalSessionView,
  leaveRentalSession,
  payShareWithWallet,
  revokeGuestLink,
  rotateInviteCode,
} from '../../../../../server/session-rental';
import { createPaymentQr, getPaymentSettings, paymentMemo } from '../../../../../server/shop';
import { requireIdempotencyKey } from '../../../../../server/idempotency';
import { serializeSessionView, sessionBodyInt, sessionBodyObject, sessionErrorResponse, sessionRateLimited } from '../_shared';

export const prerender = false;

const ACTIONS = new Set(['pay-wallet', 'pay-qr', 'cover', 'cancel', 'leave', 'kick', 'extend', 'extend-qr', 'guest-link', 'guest-link-revoke', 'invite-rotate']);

export const POST: APIRoute = async ({ locals, params, request }) => {
  const account = locals.account;
  if (!account) return apiError('unauthorized', 401, {}, 'unauthorized');
  const sessionId = String(params.id ?? '');
  const action = String(params.action ?? '');
  if (!ACTIONS.has(action)) return apiError('not_found', 404, {}, 'not_found');
  if (sessionRateLimited(account.id, 'action')) {
    return apiError('rate limited', 429);
  }
  let body: Record<string, unknown> = {};
  try {
    const text = await request.text();
    if (text) {
      const parsed = sessionBodyObject(JSON.parse(text));
      if (!parsed) return apiError('invalid data', 400);
      body = parsed;
    }
  } catch {
    return apiError('invalid data', 400);
  }
  // B6: kick thiếu member_id không được thành tự rời; giờ phải là số nguyên.
  if (action === 'kick' && (typeof body.member_id !== 'string' || !body.member_id)) {
    return apiError('invalid data', 400);
  }
  const hours = sessionBodyInt(body.hours);
  if ((action === 'extend' || action === 'extend-qr') && hours === null) {
    return apiError('invalid data', 400);
  }
  try {
    let extra: Record<string, unknown> = {};
    switch (action) {
      case 'pay-wallet':
        payShareWithWallet(sessionId, account.id, Date.now(), requireIdempotencyKey(body, request));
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
        extra = { covered: coverRemainingWithWallet(sessionId, account.id, Date.now(), requireIdempotencyKey(body, request)).covered };
        break;
      case 'cancel':
        cancelRentalSession(sessionId, account.id);
        break;
      case 'leave':
        leaveRentalSession(sessionId, account.id);
        break;
      case 'kick':
        leaveRentalSession(sessionId, account.id, body.member_id as string);
        break;
      case 'extend':
        extra = { ...extendRentalSession(sessionId, account.id, hours!, Date.now(), requireIdempotencyKey(body, request)) };
        break;
      case 'extend-qr': {
        const invoice = createExtendQrInvoice(sessionId, account.id, hours!);
        const settings = getPaymentSettings();
        const qr = await createPaymentQr(
          { number: invoice.number, amount: invoice.amount },
          settings,
        );
        extra = {
          invoice_id: invoice.invoiceId,
          invoice_number: invoice.number,
          amount: invoice.amount,
          hours: invoice.hours,
          memo: paymentMemo(invoice.number),
          qr,
          bank_name: settings.bank_name,
          account_number: settings.account_number,
          account_name: settings.account_name,
        };
        break;
      }
      case 'guest-link': {
        const link = createGuestLink(sessionId, account.id);
        extra = { guest_token: link.token, guest_expires_at: link.expiresAt };
        break;
      }
      case 'guest-link-revoke':
        revokeGuestLink(sessionId, account.id);
        break;
      case 'invite-rotate':
        extra = { invite_code: rotateInviteCode(sessionId, account.id).inviteCode };
        break;
    }
    const view = getRentalSessionView(sessionId, account.id);
    return Response.json({ ok: true, ...extra, session: view ? serializeSessionView(view) : null });
  } catch (error) {
    return sessionErrorResponse(error);
  }
};
