import type { APIRoute } from 'astro';
import {
  getSleepStatus,
  requestWakeOnJoin,
  verifyWakeToken,
  wakeLinkSecret,
} from '../../../../server/shop';
import { database } from '../../../../server/accounts';

export const prerender = false;

/**
 * Public wake link API (auto-sleep round 2). The signed token is the only
 * credential: it names one service and expires (30 days). Waking still
 * goes through every guard in requestWakeOnJoin (suspended/expired, wallet
 * balance, 30-day cap, cooldown), so a shared link can never spend beyond
 * what the owner configured. Responses expose no account/balance data.
 */

const json = (body: unknown, status = 200) => Response.json(body, {
  status,
  headers: { 'Cache-Control': 'no-store' },
});

// Tiny in-memory rate limit per token: wake attempts are cheap but a leaked
// link should not become a wake-spam button.
const attempts = new Map<string, number[]>();
function rateLimited(token: string, now: number): boolean {
  const recent = (attempts.get(token) ?? []).filter((at) => now - at < 60_000);
  recent.push(now);
  attempts.set(token, recent);
  if (attempts.size > 1000) attempts.clear();
  return recent.length > 10;
}

function resolveService(token: string) {
  const verified = verifyWakeToken(token, wakeLinkSecret());
  if (!verified) return null;
  const row = database().query<{ product_name: string }, [string]>(
    'SELECT product_name FROM services WHERE id = ?',
  ).get(verified.serviceId);
  if (!row) return null;
  return { serviceId: verified.serviceId, productName: row.product_name };
}

export const GET: APIRoute = async (context) => {
  const token = String(context.params.token ?? '');
  const service = resolveService(token);
  if (!service) return json({ error: 'Link đánh thức không hợp lệ hoặc đã hết hạn.' }, 404);
  const status = getSleepStatus(service.serviceId);
  return json({
    productName: service.productName,
    state: status?.state ?? 'sleeping',
    enabled: status?.enabled ?? false,
    canWake: status?.canWake ?? false,
    wakeBlockedReason: status?.state === 'sleeping' ? status.wakeBlockedReason : null,
  });
};

export const POST: APIRoute = async (context) => {
  const token = String(context.params.token ?? '');
  if (rateLimited(token, Date.now())) {
    return json({ error: 'Thử quá nhiều lần, vui lòng chờ một phút.' }, 429);
  }
  const service = resolveService(token);
  if (!service) return json({ error: 'Link đánh thức không hợp lệ hoặc đã hết hạn.' }, 404);
  const result = await requestWakeOnJoin(service.serviceId, 'public_page');
  return json({
    productName: service.productName,
    accepted: result.accepted,
    state: result.state,
    etaSeconds: result.etaSeconds,
    reason: result.reason,
  }, result.accepted ? 200 : 409);
};
