import type { APIRoute } from 'astro';
import { apiError } from '../../../../lib/api-error';
import { getCustomerInvoiceStatus } from '../../../../../server/shop';

export const prerender = false;

export const GET: APIRoute = async ({ locals, params }) => {
  const account = locals.account;
  if (!account) {
    return apiError('unauthorized', 401, {}, 'unauthorized');
  }
  const id = String(params.id ?? '');
  const info = getCustomerInvoiceStatus(id, account.id);
  if (!info) {
    return apiError('not_found', 404, {}, 'not_found');
  }
  return Response.json(info, { headers: { 'Cache-Control': 'no-store' } });
};
