import type { APIRoute } from 'astro';
import { getCustomerInvoice } from '../../../../../server/shop';
import { capturePaypalCheckoutOrder } from '../../../../../server/payments';
import { getMessages, resolveLang } from '../../../../lib/i18n';
import { paymentCheckoutRateLimited } from '../../../../../server/rate-limit';
import { database } from '../../../../../server/accounts';

export const prerender = false;

const escapeHtml = (value: string) => value
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;');

/**
 * PayPal return URL. Capture is state-changing, so GET only renders a
 * confirmation page whose form POSTs the capture; the PayPal token
 * travels in the POST body, never in a login `next` URL (logs/history).
 */
export const GET: APIRoute = async ({ locals, url, redirect, cookies }) => {
  const lang = resolveLang(cookies, url);
  const t = getMessages(lang).surfaces.paypalCapture;
  const account = locals.account;
  if (!account) {
    return redirect('/login/?next=%2Fcustomer%2Finvoices%2F', 303);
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
  const html = `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<meta name="referrer" content="no-referrer" />
<title>${t.title}</title>
<style>body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#111318;color:#e6edf3;font-family:system-ui,-apple-system,sans-serif;padding:24px}main{max-width:440px;text-align:center}p{line-height:1.6;color:#aab4c0}button{background:#0070ba;color:#fff;border:0;border-radius:10px;padding:13px 26px;font-size:16px;font-weight:600;cursor:pointer}a{color:#8da9ef}</style>
</head><body><main>
<h1>${t.heading}</h1>
<p>${t.bodyPre}<strong>${escapeHtml(invoice.number)}</strong>${t.bodyPost}</p>
<form method="post" action="/api/payments/paypal/capture">
<input type="hidden" name="invoice_id" value="${escapeHtml(invoice.id)}" />
<input type="hidden" name="token" value="${escapeHtml(token)}" />
<button type="submit">${t.submit}</button>
</form>
<p><a href="/customer/invoices/${escapeHtml(invoice.id)}/">${t.back}</a></p>
</main></body></html>`;
  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
    },
  });
};

export const POST: APIRoute = async ({ request, locals, clientAddress, redirect }) => {
  const account = locals.account;
  if (!account) return redirect('/login/?next=%2Fcustomer%2Finvoices%2F', 303);
  if (!['customer', 'admin'].includes(account.role)) return redirect('/', 303);
  if (paymentCheckoutRateLimited('paypal-capture', account.id, clientAddress, request, () => database())) {
    return redirect('/customer/invoices/?error=paypal', 303);
  }
  const form = await request.formData().catch(() => null);
  if (!form) return redirect('/customer/invoices/?error=paypal', 303);
  const invoiceId = String(form.get('invoice_id') ?? '').trim();
  const token = String(form.get('token') ?? '').trim();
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
