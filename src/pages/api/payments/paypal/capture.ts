import type { APIRoute } from 'astro';
import { getCustomerInvoice } from '../../../../../server/shop';
import { capturePaypalCheckoutOrder } from '../../../../../server/payments';

export const prerender = false;

export const GET: APIRoute = async ({ locals, url, redirect }) => {
  const account = locals.account;
  if (!account) {
    return redirect(`/login/?next=${encodeURIComponent(url.pathname + url.search)}`, 303);
  }
  const invoiceId = String(url.searchParams.get('invoiceId') ?? '').trim();
  const token = String(url.searchParams.get('token') ?? '').trim();
  const invoice = invoiceId ? getCustomerInvoice(invoiceId, account.id) : null;
  if (!invoice || invoice.is_demo || !token) {
    return redirect('/customer/invoices/?error=paypal', 303);
  }
  if (invoice.status === 'paid') {
    return redirect(`/customer/invoices/${invoice.id}/`, 303);
  }
  try {
    const outcome = await capturePaypalCheckoutOrder(token, invoice.id);
    const latestInvoice = getCustomerInvoice(invoice.id, account.id);
    if (!outcome.settled && (outcome.reason !== 'duplicate' || latestInvoice?.status !== 'paid')) {
      return redirect(`/customer/invoices/${invoice.id}/?error=paypal`, 303);
    }
    return redirect(`/customer/invoices/${invoice.id}/?paypal=success`, 303);
  } catch {
    return redirect(`/customer/invoices/${invoice.id}/?error=paypal`, 303);
  }
};
