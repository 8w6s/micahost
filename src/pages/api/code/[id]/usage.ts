import type { APIRoute } from 'astro';
import { apiError, type ApiErrorCode } from '../../../../lib/api-error';
import { hasStaffPermission } from '../../../../../server/accounts';
import { getCodeEgressUsage } from '../../../../../server/code-abuse';
import { RateLimiter } from '../../../../../server/rate-limit';

export const prerender = false;

const limiter = new RateLimiter();

/**
 * Monthly egress usage vs quota for a code/tool service (owner, or
 * staff with the read bit — same authz as the env GET). Read-only;
 * enforcement lives in the code-abuse sampler + agent shaping.
 */
export const GET: APIRoute = async ({ locals, params }) => {
  const account = locals.account;
  if (!account) return apiError('unauthorized', 401, {}, 'unauthorized');
  const serviceId = String(params.id ?? '');
  if (!limiter.allow(`code-usage:${account.id}:${serviceId}`, 60, 60_000)) {
    return apiError('rate limited', 429);
  }
  const canRead = account.role === 'admin' && hasStaffPermission(account.id, 2);
  try {
    const usage = getCodeEgressUsage(serviceId, account.id, canRead);
    return Response.json({ usage }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    const raw = error instanceof Error ? error.message : '';
    // Hunt61: not-found/forbidden collapse — no service-id oracle.
    const code: ApiErrorCode = raw.includes('Không tìm thấy dịch vụ') || raw.includes('không có quyền') ? 'service not found'
      : raw.includes('không phải gói code/tool') ? 'not code service'
      : 'unknown';
    if (raw) console.error('[code usage]', raw.slice(0, 200));
    return apiError(code, code === 'service not found' ? 404 : 403);
  }
};
