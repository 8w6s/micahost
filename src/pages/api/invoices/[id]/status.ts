import type { APIRoute } from 'astro';
import { apiError } from '../../../../lib/api-error';
import { getCustomerInvoiceStatus } from '../../../../../server/shop';
import { RateLimiter } from '../../../../../server/rate-limit';

// hunt16: check-again + 4s auto-poll had no server limit at all.
// 600/h per account+invoice covers the poll cadence with headroom
// while stopping button-mash / scripted hammering.
const limiter = new RateLimiter();

export const prerender = false;

export const GET: APIRoute = async ({ locals, params }) => {
  const account = locals.account;
  if (!account) {
    return apiError('unauthorized', 401, {}, 'unauthorized');
  }
  const id = String(params.id ?? '');
  if (!limiter.allow(`invoice-status:${account.id}`, 1200, 60 * 60 * 1000)
    || !limiter.allow(`invoice-status:${account.id}:${id}`, 600, 60 * 60 * 1000)) {
    return apiError('rate limited', 429, {}, 'rate limited');
  }
  const info = getCustomerInvoiceStatus(id, account.id);
  if (!info) {
    return apiError('not_found', 404, {}, 'not_found');
  }
  return Response.json(info, { headers: { 'Cache-Control': 'no-store' } });
};
