import type { APIRoute } from 'astro';
import { hasStaffPermission, isFullAdmin } from '../../../../../server/accounts';
import {
  assertCodeServiceAccess,
  deleteCodeEnv,
  eggForCodeService,
  listCodeEnv,
  publicCodeEgg,
  setCodeEnv,
} from '../../../../../server/code-hosting';
import { recordPanelOperation } from '../../../../../server/shop';

export const prerender = false;

const noStore = { headers: { 'Cache-Control': 'no-store' } };

/**
 * Env/token setup for a code/tool service. Secrets are write-only here:
 * GET returns masked values, POST sets, DELETE removes.
 * H10: writing/deleting a customer's bot tokens requires the owner or a
 * full admin — limited staff (any role='admin' with a mask) must not be
 * able to swap in their own bot token. Masked reads allow staff bit 2.
 * Authz runs before egg lookup so non-owners get no oracle.
 */
function canRead(account: { id: number; role: string }): boolean {
  return account.role === 'admin' && hasStaffPermission(account.id, 2);
}
function canWrite(account: { id: number; role: string }, serviceId: string): boolean {
  try {
    const svc = assertCodeServiceAccess(serviceId, account.id, false);
    void svc;
    return true; // owner
  } catch {
    return isFullAdmin(account.id);
  }
}

export const GET: APIRoute = async ({ locals, params }) => {
  const account = locals.account;
  if (!account) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const serviceId = String(params.id ?? '');
  try {
    const env = listCodeEnv(serviceId, account.id, canRead(account));
    const egg = eggForCodeService(serviceId);
    return Response.json({
      egg: egg ? publicCodeEgg(egg) : null,
      env,
    }, noStore);
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : 'Lỗi không xác định.' }, { status: 403 });
  }
};

export const POST: APIRoute = async ({ locals, params, request }) => {
  const account = locals.account;
  if (!account) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const serviceId = String(params.id ?? '');
  if (!canWrite(account, serviceId)) {
    return Response.json({ error: 'Chỉ chủ dịch vụ hoặc quản trị tối cao mới sửa biến môi trường/token.' }, { status: 403 });
  }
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
      isAdmin: isFullAdmin(account.id),
      egg,
      key: String(body.key ?? ''),
      value: typeof body.value === 'string' ? body.value : '',
    });
    recordPanelOperation(serviceId, account.id,
      `Cập nhật biến môi trường ${String(body.key ?? '').toUpperCase()} bởi #${account.id}`);
    return Response.json({ env, note: 'Đã lưu. Khởi động lại dịch vụ để áp dụng biến môi trường mới.' }, noStore);
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : 'Lỗi không xác định.' }, { status: 400 });
  }
};

export const DELETE: APIRoute = async ({ locals, params, request }) => {
  const account = locals.account;
  if (!account) return Response.json({ error: 'unauthorized' }, { status: 401 });
  const serviceId = String(params.id ?? '');
  if (!canWrite(account, serviceId)) {
    return Response.json({ error: 'Chỉ chủ dịch vụ hoặc quản trị tối cao mới xóa biến môi trường/token.' }, { status: 403 });
  }
  const key = new URL(request.url).searchParams.get('key') ?? '';
  try {
    const env = deleteCodeEnv(serviceId, account.id, key, isFullAdmin(account.id));
    recordPanelOperation(serviceId, account.id,
      `Xóa biến môi trường ${key.toUpperCase()} bởi #${account.id}`);
    return Response.json({ env }, noStore);
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : 'Lỗi không xác định.' }, { status: 400 });
  }
};
