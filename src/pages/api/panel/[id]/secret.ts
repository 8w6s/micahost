import type { APIRoute } from 'astro';
import { isFullAdmin } from '../../../../../server/accounts';
import { listServiceSecrets, recordPanelOperation, setServiceSecret } from '../../../../../server/shop';
import { RateLimiter } from '../../../../../server/rate-limit';
import { apiError } from '../../../../lib/api-error';

export const prerender = false;

/**
 * Generated egg admin/RCON passwords for one service. Owner or full
 * admin only — limited staff must not read or rotate a customer's
 * game admin password. A changed value applies at the next
 * recreate/reprovision (container env is immutable).
 */
const limiter = new RateLimiter();

function ownerOrFullAdmin(account: { id: number }, serviceId: string): boolean {
  if (isFullAdmin(account.id)) return true;
  try {
    listServiceSecrets(serviceId, account.id, false);
    return true;
  } catch {
    return false;
  }
}

export const GET: APIRoute = async ({ locals, params }) => {
  const account = locals.account;
  if (!account) return apiError('unauthorized', 401, {}, 'unauthorized');
  const serviceId = String(params.id ?? '');
  if (!limiter.allow(`service-secret:read:${account.id}:${serviceId}`, 30, 60_000)) {
    return apiError('rate limited', 429);
  }
  if (!ownerOrFullAdmin(account, serviceId)) return apiError('service not found', 404);
  try {
    return Response.json(
      { secrets: listServiceSecrets(serviceId, account.id, isFullAdmin(account.id)) },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch {
    return apiError('service not found', 404);
  }
};

export const POST: APIRoute = async ({ locals, params, request, redirect }) => {
  const account = locals.account;
  if (!account) return apiError('unauthorized', 401, {}, 'unauthorized');
  const serviceId = String(params.id ?? '');
  if (!limiter.allow(`service-secret:write:${account.id}:${serviceId}`, 10, 60_000)) {
    return apiError('rate limited', 429);
  }
  if (!ownerOrFullAdmin(account, serviceId)) return apiError('service not found', 404);
  const contentType = request.headers.get('content-type') ?? '';
  let key = '';
  let value = '';
  let form = false;
  try {
    if (contentType.includes('application/json')) {
      const body = await request.json() as Record<string, unknown>;
      key = typeof body.key === 'string' ? body.key : '';
      value = typeof body.value === 'string' ? body.value : '';
    } else {
      form = true;
      const data = await request.formData();
      key = String(data.get('key') ?? '');
      value = String(data.get('value') ?? '');
    }
  } catch {
    return apiError('invalid data', 400);
  }
  try {
    const secrets = setServiceSecret({
      serviceId, accountId: account.id, isAdmin: isFullAdmin(account.id), key, value,
    });
    recordPanelOperation(serviceId, account.id,
      `Service secret ${key.trim().toUpperCase().slice(0, 64)} changed by #${account.id} (applies on container recreate)`);
    if (form) return redirect(`/panel/${serviceId}/?op_msg=secret-saved`, 303);
    return Response.json({
      secrets,
      note: 'Saved. The new password applies when the container is recreated.',
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    if (form) return redirect(`/panel/${serviceId}/?op_msg=secret-error&op_tone=error`, 303);
    const message = error instanceof Error ? error.message : 'invalid data';
    return Response.json({ error: message }, { status: 400, headers: { 'Cache-Control': 'no-store' } });
  }
};
