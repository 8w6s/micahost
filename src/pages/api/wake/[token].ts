import type { APIRoute } from 'astro';
import {
  getSleepStatus,
  requestWakeOnJoin,
  verifyWakeToken,
  wakeLinkSecret,
} from '../../../../server/shop';
import { database } from '../../../../server/accounts';
import { RateLimiter, SqliteRateLimiter } from '../../../../server/rate-limit';
import { apiErrorBody } from '../../../lib/api-error';
import { clientIpOf } from '../../../lib/client-ip';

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
/* Daily wake budget in SQLite: a restart must not refill a leaked
   link's 30 wakes/day. Minute limits stay in-memory (polling). */
const dailyLimiter = new SqliteRateLimiter(() => database());
function rateLimited(ip: string, serviceId: string | null, action: 'get' | 'post'): boolean {
  const limits = action === 'get' ? { ip: 120, svc: 240 } : { ip: 10, svc: 20 };
  if (!limiter.allow(`wake:${action}:ip:${ip}`, limits.ip, 60_000)) return true;
  if (serviceId && !limiter.allow(`wake:${action}:svc:${serviceId}`, limits.svc, 60_000)) return true;
  return false;
}

function clientIp(context: Parameters<APIRoute>[0]): string {
  // Web-surface bughunt: shared resolver (Cloudflare + Caddy
  // x-real-ip under trust-proxy); cf-only left every Caddy visitor
  // in one 10/min POST bucket.
  return clientIpOf(context);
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

const INVALID = apiErrorBody('wake link invalid');

export const GET: APIRoute = async (context) => {
  const token = String(context.params.token ?? '');
  const service = resolveService(token);
  if (rateLimited(clientIp(context), service?.serviceId ?? null, 'get')) {
    return json(apiErrorBody('wake rate limited'), 429);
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
    return json(apiErrorBody('wake rate limited'), 429);
  }
  if (!service) return json(INVALID, 404);
  /* L7 + bughunt43: per-service daily wake budget for link holders
     (owner panel wake is unaffected), so a leaked link cannot drain
     pay-by-play balance — but only REAL wakes count. Refused attempts
     (empty wallet, cap) and taps while already awake used to burn the
     budget, locking out legitimate wakes for a day after the owner
     fixed the blocker. */
  const before = getSleepStatus(service.serviceId);
  const needsWake = before?.state === 'sleeping';
  if (needsWake && dailyLimiter.exhausted(`wake:day:svc:${service.serviceId}`, 30, 86_400_000)) {
    return json(apiErrorBody('wake daily limit'), 429);
  }
  const result = await requestWakeOnJoin(service.serviceId, 'public_page');
  if (needsWake && result.accepted) {
    dailyLimiter.record(`wake:day:svc:${service.serviceId}`, 86_400_000);
  }
  return json({
    productName: service.productName,
    accepted: result.accepted,
    state: result.state === 'awake' || result.state === 'idle_warning' ? 'awake' : 'sleeping',
    etaSeconds: result.accepted ? result.etaSeconds : null,
    // Generic refusal: never disclose wallet/cap/suspension specifics.
    reason: result.accepted ? null : 'Chưa đánh thức được lúc này. Nhờ chủ server kiểm tra trong panel Micahost.',
    reason_code: result.accepted ? null : 'wake refused',
  }, result.accepted ? 200 : 409);
};
