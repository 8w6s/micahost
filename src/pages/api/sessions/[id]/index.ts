import type { APIRoute } from 'astro';
import { apiError } from '../../../../lib/api-error';
import { getRentalSessionView } from '../../../../../server/session-rental';
import { serializeSessionView } from '../_shared';

export const prerender = false;

export const GET: APIRoute = async ({ locals, params }) => {
  const account = locals.account;
  if (!account) return apiError('unauthorized', 401, {}, 'unauthorized');
  const view = getRentalSessionView(String(params.id ?? ''), account.id);
  if (!view) return apiError('session not found', 404);
  return Response.json(serializeSessionView(view), { headers: { 'Cache-Control': 'no-store' } });
};
