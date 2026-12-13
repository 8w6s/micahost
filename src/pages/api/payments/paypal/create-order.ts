import type { APIRoute } from 'astro';
import { canStartInvoicePayment, getCustomerInvoice } from '../../../../../server/shop';
import { createPaypalCheckoutOrder } from '../../../../../server/payments';

export const prerender = false;

export const POST: APIRoute = async ({ request, locals, url, redirect }) => {
  const account = locals.account;
  if (!account) return redirect('/login/', 303);
  if (!['customer', 'admin'].includes(account.role)) return redirect('/', 303);

  const form = await request.formData();
  const invoiceId = String(form.get('invoice_id') ?? '').trim();
  const invoice = invoiceId ? getCustomerInvoice(invoiceId, account.id) : null;
  if (!invoice || invoice.is_demo || invoice.status !== 'unpaid') {
    return redirect('/customer/invoices/?error=paypal', 303);
  }
  if (!canStartInvoicePayment(invoice.id, account.id)) {
    return redirect(`/customer/invoices/${invoice.id}/`, 303);
  }

  try {
    const order = await createPaypalCheckoutOrder(invoice, url.origin);
    return redirect(order.approveUrl, 303);
  } catch {
    return redirect(`/customer/invoices/${invoice.id}/?error=paypal`, 303);
  }
};
