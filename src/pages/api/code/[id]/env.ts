import type { APIRoute } from 'astro';
import {
  deleteCodeEnv,
  eggForCodeService,
  listCodeEnv,
  publicCodeEgg,
  setCodeEnv,
} from '../../../../../server/code-hosting';

export const prerender = false;

const noStore = { headers: { 'Cache-Control': 'no-store' } };

/** Env/token setup for a code/tool service. Secrets are write-only here:
 *  GET returns masked values, POST sets, DELETE removes. Owner or admin. */
export const GET: APIRoute = async ({ locals, params }) => {
  const account = locals.account;
  if (!account) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const serviceId = String(params.id ?? '');
  try {
    const egg = eggForCodeService(serviceId);
    return Response.json({
      egg: egg ? publicCodeEgg(egg) : null,
      env: listCodeEnv(serviceId, account.id, account.role === 'admin'),
    }, noStore);
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : 'Lỗi không xác định.' }, { status: 403 });
  }
};

export const POST: APIRoute = async ({ locals, params, request }) => {
  const account = locals.account;
  if (!account) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const serviceId = String(params.id ?? '');
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ error: 'Dữ liệu không hợp lệ.' }, { status: 400 });
  }
  const egg = eggForCodeService(serviceId);
  if (!egg) return Response.json({ error: 'Dịch vụ chưa gắn egg code/tool.' }, { status: 409 });
  try {
    const env = setCodeEnv({
      serviceId,
      accountId: account.id,
      isAdmin: account.role === 'admin',
      egg,
      key: String(body.key ?? ''),
      value: typeof body.value === 'string' ? body.value : '',
    });
    return Response.json({ env, note: 'Đã lưu. Khởi động lại dịch vụ để áp dụng biến môi trường mới.' }, noStore);
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : 'Lỗi không xác định.' }, { status: 400 });
  }
};

export const DELETE: APIRoute = async ({ locals, params, request }) => {
  const account = locals.account;
  if (!account) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const serviceId = String(params.id ?? '');
  const key = new URL(request.url).searchParams.get('key') ?? '';
  try {
    const env = deleteCodeEnv(serviceId, account.id, key, account.role === 'admin');
    return Response.json({ env }, noStore);
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : 'Lỗi không xác định.' }, { status: 400 });
  }
};
