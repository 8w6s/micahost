import type { APIRoute } from 'astro';
import { canStartInvoicePayment, getCustomerInvoice, submitGatewayPaymentReference } from '../../../../../server/shop';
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

  try {
    const created = await createNowPaymentsInvoice(invoice, url.origin, fiat);
    submitGatewayPaymentReference(invoice.id, account.id, `NOWPAY-${created.id}`, 'crypto', {
      gateway: 'nowpayments',
      providerInvoiceId: created.id,
      priceAmount: created.priceAmount,
      priceCurrency: created.priceCurrency,
      fiat,
    });
    return redirect(created.invoiceUrl, 303);
  } catch {
    return redirect(`/customer/invoices/${invoice.id}/?error=crypto-gateway`, 303);
  }
};
