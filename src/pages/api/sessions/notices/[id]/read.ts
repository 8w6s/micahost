import type { APIRoute } from 'astro';
import { apiError } from '../../../../../lib/api-error';
import { markSessionNoticeRead } from '../../../../../../server/session-rental';

export const prerender = false;

export const POST: APIRoute = async ({ locals, params }) => {
  const account = locals.account;
  if (!account) return apiError('unauthorized', 401, {}, 'unauthorized');
  const read = markSessionNoticeRead(String(params.id ?? ''), account.id);
  return Response.json({ ok: read });
};
