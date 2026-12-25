import type { APIRoute } from 'astro';
import { apiError, type ApiErrorCode } from '../../../../lib/api-error';
import { hasStaffPermission } from '../../../../../server/accounts';
import { getCodeEgressUsage } from '../../../../../server/code-abuse';

export const prerender = false;

/**
 * Monthly egress usage vs quota for a code/tool service (owner, or
 * staff with the read bit — same authz as the env GET). Read-only;
 * enforcement lives in the code-abuse sampler + agent shaping.
 */
export const GET: APIRoute = async ({ locals, params }) => {
  const account = locals.account;
  if (!account) return apiError('unauthorized', 401, {}, 'unauthorized');
  const serviceId = String(params.id ?? '');
  const canRead = account.role === 'admin' && hasStaffPermission(account.id, 2);
  try {
    const usage = getCodeEgressUsage(serviceId, account.id, canRead);
    return Response.json({ usage }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    const raw = error instanceof Error ? error.message : '';
    const code: ApiErrorCode = raw.includes('Không tìm thấy dịch vụ') ? 'service not found'
      : raw.includes('không có quyền') ? 'service forbidden'
      : raw.includes('không phải gói code/tool') ? 'not code service'
      : 'unknown';
    if (raw) console.error('[code usage]', raw);
    return apiError(code, code === 'service not found' ? 404 : 403);
  }
};
