import type { APIRoute } from 'astro';
import { apiError, type ApiErrorCode } from '../../../../lib/api-error';
import { hasStaffPermission, isFullAdmin } from '../../../../../server/accounts';
import {
  assertCodeServiceAccess,
  deleteCodeEnv,
  eggForCodeService,
  listCodeEnv,
  publicCodeEgg,
  setCodeEnv,
} from '../../../../../server/code-hosting';
import { RateLimiter } from '../../../../../server/rate-limit';
import { recordPanelOperation } from '../../../../../server/shop';

export const prerender = false;

// Server throws Vietnamese sentences (kept for VI compat in `error`);
// map the known ones to stable codes so EN clients localize by code.
// Hunt61: not-found and forbidden collapse into one answer on reads so
// the endpoint is not a service-id existence oracle (panel API does
// the same); the distinct server messages stay in the log only.
function envError(error: unknown, status: number): Response {
  const raw = error instanceof Error ? error.message : '';
  const missing = raw.includes('Không tìm thấy dịch vụ') || raw.includes('không có quyền');
  const code: ApiErrorCode = missing ? 'service not found'
    : raw.includes('không phải gói code/tool') ? 'not code service'
    : raw ? 'env invalid' : 'unknown';
  if (raw) console.error('[code env]', raw.slice(0, 200));
  return apiError(code, missing ? 404 : status);
}

const noStore = { headers: { 'Cache-Control': 'no-store' } };

/* Hunt61: this endpoint had no rate limit while every panel action
   does. Reads are cheap but masked-secret probing/enumeration is not
   free; writes are token swaps and stay tight. Per account+service so
   one customer cannot lock out another. */
const limiter = new RateLimiter();
function rateLimited(accountId: number, serviceId: string, action: 'read' | 'write'): boolean {
  const limit = action === 'read' ? 60 : 20;
  return !limiter.allow(`code-env:${action}:${accountId}:${serviceId}`, limit, 60_000);
}

/**
 * Env/token setup for a code/tool service. Secrets are write-only here:
 * GET returns masked values, POST sets, DELETE removes.
 * H10: writing/deleting a customer's bot tokens requires the owner or a
 * full admin — limited staff (any role='admin' with a mask) must not be
 * able to swap in their own bot token. Masked reads allow staff bit 2.
 * Authz runs before egg lookup so non-owners get no oracle.
 *
 * Hunt61 decision — keep, hardened, not gated off and not a public
 * API: there is still no panel UI caller (copy says so plainly), but
 * the endpoint is the only path that stores a token encrypted/masked
 * for provisioning, and removing it would strand services already
 * provisioned from it. It stays session-cookie + middleware Origin
 * checked like the rest of the internal panel API; customers are told
 * not to script against it or share their cookie. A saved value only
 * reaches the container at the next container creation/reprovision —
 * a plain restart reuses the existing container env (Docker/Agent
 * power), so the response note says exactly that instead of the old
 * false "restart to apply".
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
  if (!account) return apiError('unauthorized', 401, {}, 'unauthorized');
  const serviceId = String(params.id ?? '');
  if (rateLimited(account.id, serviceId, 'read')) return apiError('rate limited', 429);
  try {
    const env = listCodeEnv(serviceId, account.id, canRead(account));
    const egg = eggForCodeService(serviceId);
    return Response.json({
      egg: egg ? publicCodeEgg(egg) : null,
      env,
    }, noStore);
  } catch (error) {
    return envError(error, 403);
  }
};

export const POST: APIRoute = async ({ locals, params, request }) => {
  const account = locals.account;
  if (!account) return apiError('unauthorized', 401, {}, 'unauthorized');
  const serviceId = String(params.id ?? '');
  if (rateLimited(account.id, serviceId, 'write')) return apiError('rate limited', 429);
  if (!canWrite(account, serviceId)) {
    return apiError('env owner only edit', 403);
  }
  let body: Record<string, unknown>;
  try {
    const parsed = (await request.json()) as unknown;
    /* Bughunt8: JSON null/array body used to throw on body.key -> 500. */
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return apiError('invalid data', 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return apiError('invalid data', 400);
  }
  if (typeof body.key !== 'string' || typeof body.value !== 'string') {
    return apiError('invalid data', 400);
  }
  const egg = eggForCodeService(serviceId);
  if (!egg) return apiError('env no egg', 409);
  try {
    const env = setCodeEnv({
      serviceId,
      accountId: account.id,
      isAdmin: isFullAdmin(account.id),
      egg,
      key: body.key,
      value: body.value,
    });
    recordPanelOperation(serviceId, account.id,
      `Cập nhật biến môi trường ${body.key.trim().toUpperCase().slice(0, 64)} bởi #${account.id}`);
    return Response.json({
      env,
      note: 'Đã lưu. Giá trị mới chỉ áp dụng khi container được tạo lại (cấp phát lại); khởi động lại thường không đổi biến môi trường của container đang có.',
      note_code: 'env saved reprovision required',
    }, noStore);
  } catch (error) {
    return envError(error, 400);
  }
};

export const DELETE: APIRoute = async ({ locals, params, request }) => {
  const account = locals.account;
  if (!account) return apiError('unauthorized', 401, {}, 'unauthorized');
  const serviceId = String(params.id ?? '');
  if (rateLimited(account.id, serviceId, 'write')) return apiError('rate limited', 429);
  if (!canWrite(account, serviceId)) {
    return apiError('env owner only delete', 403);
  }
  const key = new URL(request.url).searchParams.get('key') ?? '';
  try {
    const isAdmin = isFullAdmin(account.id);
    const existed = listCodeEnv(serviceId, account.id, isAdmin)
      .some((entry) => entry.key === key.trim().toUpperCase());
    const env = deleteCodeEnv(serviceId, account.id, key, isAdmin);
    if (existed) {
      recordPanelOperation(serviceId, account.id,
        `Xóa biến môi trường ${key.trim().toUpperCase().slice(0, 64)} bởi #${account.id}`);
    }
    return Response.json({ env }, noStore);
  } catch (error) {
    return envError(error, 400);
  }
};
