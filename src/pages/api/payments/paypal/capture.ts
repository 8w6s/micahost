import type { APIRoute } from 'astro';
import { getCustomerInvoice } from '../../../../../server/shop';
import { capturePaypalCheckoutOrder } from '../../../../../server/payments';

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
export const GET: APIRoute = async ({ locals, url, redirect }) => {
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
<html lang="vi"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="referrer" content="no-referrer" />
<title>Xác nhận thanh toán PayPal — Micahost</title>
<style>body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#111318;color:#e6edf3;font-family:system-ui,-apple-system,sans-serif;padding:24px}main{max-width:440px;text-align:center}p{line-height:1.6;color:#aab4c0}button{background:#0070ba;color:#fff;border:0;border-radius:10px;padding:13px 26px;font-size:16px;font-weight:600;cursor:pointer}a{color:#8da9ef}</style>
</head><body><main>
<h1>Xác nhận thanh toán PayPal</h1>
<p>Bạn đã phê duyệt thanh toán cho hóa đơn <strong>${escapeHtml(invoice.number)}</strong> trên PayPal. Nhấn nút bên dưới để hoàn tất thanh toán.</p>
<form method="post" action="/api/payments/paypal/capture">
<input type="hidden" name="invoice_id" value="${escapeHtml(invoice.id)}" />
<input type="hidden" name="token" value="${escapeHtml(token)}" />
<button type="submit">Hoàn tất thanh toán</button>
</form>
<p><a href="/customer/invoices/${escapeHtml(invoice.id)}/">Quay lại hóa đơn</a></p>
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

export const POST: APIRoute = async ({ request, locals, redirect }) => {
  const account = locals.account;
  if (!account) return redirect('/login/?next=%2Fcustomer%2Finvoices%2F', 303);
  const form = await request.formData();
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
