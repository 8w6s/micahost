import type { APIRoute } from 'astro';
import { markSessionNoticeRead } from '../../../../../../server/session-rental';

export const prerender = false;

export const POST: APIRoute = async ({ locals, params }) => {
  const account = locals.account;
  if (!account) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const read = markSessionNoticeRead(String(params.id ?? ''), account.id);
  return Response.json({ ok: read });
};
