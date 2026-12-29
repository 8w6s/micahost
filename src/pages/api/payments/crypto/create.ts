import type { APIRoute } from 'astro';
import { canStartInvoicePayment, completeGatewayReservation, getCustomerInvoice, releaseGatewayReservation, reserveGatewayPayment } from '../../../../../server/shop';
import { createNowPaymentsInvoice, SUPPORTED_FIATS, type FiatCode } from '../../../../../server/payments';

export const prerender = false;

export const POST: APIRoute = async ({ request, locals, url, redirect }) => {
  const account = locals.account;
  if (!account) return redirect('/login/', 303);
  if (!['customer', 'admin'].includes(account.role)) return redirect('/', 303);

  const form = await request.formData();
  const invoiceId = String(form.get('invoice_id') ?? '').trim();
  const requestedFiat = String(form.get('fiat') ?? 'USD').toUpperCase();
  const fiat: FiatCode = SUPPORTED_FIATS.includes(requestedFiat as FiatCode) ? (requestedFiat as FiatCode) : 'USD';

  const invoice = invoiceId ? getCustomerInvoice(invoiceId, account.id) : null;
  if (!invoice || invoice.is_demo || invoice.status !== 'unpaid') {
    return redirect('/customer/invoices/?error=payment', 303);
  }
  if (!canStartInvoicePayment(invoice.id, account.id)) {
    return redirect(`/customer/invoices/${invoice.id}/`, 303);
  }

  /* Reserve the local attempt first and reuse an existing provider
     invoice on repeat clicks, so customers can never pay an orphaned
     gateway invoice that never settles locally. Callback origin is the
     configured public origin, not the request's (proxy) origin. */
  let reservationReference = '';
  try {
    const reservation = reserveGatewayPayment(invoice.id, account.id, 'crypto');
    reservationReference = reservation.reference;
    if (reservation.existing) return redirect(reservation.existing.invoiceUrl, 303);
    const origin = (process.env.MICAHOST_ORIGIN ?? '').trim().replace(/\/+$/, '') || url.origin;
    const created = await createNowPaymentsInvoice(invoice, origin, fiat, reservationReference);
    completeGatewayReservation(reservationReference, `NOWPAY-${created.id}`, {
      gateway: 'nowpayments',
      providerInvoiceId: created.id,
      attemptReference: reservationReference,
      invoiceUrl: created.invoiceUrl,
      priceAmount: created.priceAmount,
      priceCurrency: created.priceCurrency,
      amountVnd: created.amountVnd,
      fiat,
    });
    return redirect(created.invoiceUrl, 303);
  } catch {
    if (reservationReference) {
      try { releaseGatewayReservation(reservationReference); } catch { /* best-effort */ }
    }
    return redirect(`/customer/invoices/${invoice.id}/?error=crypto-gateway`, 303);
  }
};
