import type { APIRoute } from 'astro';
import { getRentalSessionView } from '../../../../../server/session-rental';
import { serializeSessionView } from '../_shared';

export const prerender = false;

export const GET: APIRoute = async ({ locals, params }) => {
  const account = locals.account;
  if (!account) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const view = getRentalSessionView(String(params.id ?? ''), account.id);
  if (!view) return Response.json({ error: 'Không tìm thấy buổi chơi.' }, { status: 404 });
  return Response.json(serializeSessionView(view), { headers: { 'Cache-Control': 'no-store' } });
};
