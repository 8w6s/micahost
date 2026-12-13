import type { APIRoute } from 'astro';
import { getCustomerInvoiceStatus } from '../../../../../server/shop';

export const prerender = false;

export const GET: APIRoute = async ({ locals, params }) => {
  const account = locals.account;
  if (!account) {
    return Response.json({ error: 'unauthorized' }, { status: 401 });
  }
  const id = String(params.id ?? '');
  const info = getCustomerInvoiceStatus(id, account.id);
  if (!info) {
    return Response.json({ error: 'not_found' }, { status: 404 });
  }
  return Response.json(info, { headers: { 'Cache-Control': 'no-store' } });
};
