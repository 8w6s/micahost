import type { APIRoute } from 'astro';
import { isIP } from 'node:net';
import {
  getSleepStatus,
  requestWakeOnJoin,
  verifyWakeToken,
  wakeLinkSecret,
} from '../../../../server/shop';
import { database } from '../../../../server/accounts';
import { RateLimiter } from '../../../../server/rate-limit';

export const prerender = false;

/**
 * Public wake link API. Token is revocable (wake_links jti, M3). Responses
 * are generic: no balance/cap/suspension/blocked-reason detail leaks to a
 * link holder, and both GET and POST are rate-limited per IP and per
 * service with the shared RateLimiter (no clear-all reset).
 */

const json = (body: unknown, status = 200) => Response.json(body, {
  status,
  headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' },
});

const limiter = new RateLimiter();
function rateLimited(ip: string, serviceId: string | null, action: 'get' | 'post'): boolean {
  const limits = action === 'get' ? { ip: 120, svc: 240 } : { ip: 10, svc: 20 };
  if (!limiter.allow(`wake:${action}:ip:${ip}`, limits.ip, 60_000)) return true;
  if (serviceId && !limiter.allow(`wake:${action}:svc:${serviceId}`, limits.svc, 60_000)) return true;
  return false;
}

function clientIp(context: Parameters<APIRoute>[0]): string {
  const cfIp = process.env.MICAHOST_TRUST_CLOUDFLARE === '1'
    ? context.request.headers.get('cf-connecting-ip')
    : null;
  return cfIp && isIP(cfIp) ? cfIp : context.clientAddress;
}

function resolveService(token: string) {
  const verified = verifyWakeToken(token, wakeLinkSecret(), Date.now(), database());
  if (!verified) return null;
  const row = database().query<{ product_name: string }, [string]>(
    'SELECT product_name FROM services WHERE id = ?',
  ).get(verified.serviceId);
  if (!row) return null;
  return { serviceId: verified.serviceId, productName: row.product_name };
}

const INVALID = { error: 'Link đánh thức không hợp lệ hoặc đã hết hạn.' };

export const GET: APIRoute = async (context) => {
  const token = String(context.params.token ?? '');
  const service = resolveService(token);
  if (rateLimited(clientIp(context), service?.serviceId ?? null, 'get')) {
    return json({ error: 'Thử quá nhiều lần, vui lòng chờ một phút.' }, 429);
  }
  if (!service) return json(INVALID, 404);
  const status = getSleepStatus(service.serviceId);
  const awake = status?.state === 'awake' || status?.state === 'idle_warning';
  return json({
    productName: service.productName,
    state: awake ? 'awake' : 'sleeping',
    canWake: Boolean(status?.enabled && status.state === 'sleeping' && status.canWake),
  });
};

export const POST: APIRoute = async (context) => {
  const token = String(context.params.token ?? '');
  const service = resolveService(token);
  if (rateLimited(clientIp(context), service?.serviceId ?? null, 'post')) {
    return json({ error: 'Thử quá nhiều lần, vui lòng chờ một phút.' }, 429);
  }
  if (!service) return json(INVALID, 404);
  // L7: per-service daily wake budget for link holders (owner panel wake
  // is unaffected), so a leaked link cannot drain pay-by-play balance.
  if (!limiter.allow(`wake:day:svc:${service.serviceId}`, 30, 86_400_000)) {
    return json({ error: 'Link đánh thức đã dùng quá nhiều lần hôm nay. Nhờ chủ server kiểm tra trong panel Micahost nhé.' }, 429);
  }
  const result = await requestWakeOnJoin(service.serviceId, 'public_page');
  return json({
    productName: service.productName,
    accepted: result.accepted,
    state: result.state === 'awake' || result.state === 'idle_warning' ? 'awake' : 'sleeping',
    etaSeconds: result.accepted ? result.etaSeconds : null,
    // Generic refusal: never disclose wallet/cap/suspension specifics.
    reason: result.accepted ? null : 'Chưa đánh thức được lúc này. Nhờ chủ server kiểm tra trong panel Micahost nhé.',
  }, result.accepted ? 200 : 409);
};
