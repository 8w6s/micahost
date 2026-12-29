import type { APIRoute } from 'astro';
import { canStartInvoicePayment, getCustomerInvoice } from '../../../../../server/shop';
import { createPaypalCheckoutOrder } from '../../../../../server/payments';
import { paymentCheckoutRateLimited } from '../../../../../server/rate-limit';
import { database } from '../../../../../server/accounts';
import { configuredPublicOrigin } from '../../../../../server/public-origin';
import { createLogger } from '../../../../../server/logger';

const log = createLogger({ component: 'payments' });

export const prerender = false;

export const POST: APIRoute = async ({ request, locals, clientAddress, redirect }) => {
  const account = locals.account;
  if (!account) return redirect('/login/', 303);
  if (!['customer', 'admin'].includes(account.role)) return redirect('/', 303);
  if (paymentCheckoutRateLimited('paypal-create', account.id, clientAddress, request, () => database())) {
    return redirect('/customer/invoices/?error=paypal', 303);
  }

  const form = await request.formData().catch(() => null);
  if (!form) return redirect('/customer/invoices/?error=paypal', 303);
  const invoiceId = String(form.get('invoice_id') ?? '').trim();
  const invoice = invoiceId ? getCustomerInvoice(invoiceId, account.id) : null;
  if (!invoice || invoice.is_demo || invoice.status !== 'unpaid') {
    return redirect('/customer/invoices/?error=paypal', 303);
  }
  if (!canStartInvoicePayment(invoice.id, account.id)) {
    return redirect(`/customer/invoices/${invoice.id}/`, 303);
  }

  /* R1: return/cancel URLs use the configured origin only. */
  const origin = configuredPublicOrigin();
  if (!origin) {
    log.error('payment.origin-missing', { provider: 'paypal' });
    return redirect(`/customer/invoices/${invoice.id}/?error=paypal`, 303);
  }
  try {
    const order = await createPaypalCheckoutOrder(invoice, origin);
    return redirect(order.approveUrl, 303);
  } catch {
    return redirect(`/customer/invoices/${invoice.id}/?error=paypal`, 303);
  }
};
