import { isIP } from 'node:net';
import { envFlagOn } from '../../server/env-validation';

/**
 * Real client IP for rate-limit buckets (api-authz H1).
 *
 * Behind the documented Caddy deploy every socket is 127.0.0.1, so
 * keying buckets on clientAddress collapsed all users into one
 * global bucket (30 logins/15min for everyone). Resolution order:
 *  1. cf-connecting-ip, only when MICAHOST_TRUST_CLOUDFLARE=1
 *     (every request really arrives via Cloudflare);
 *  2. x-real-ip, only when MICAHOST_TRUST_PROXY=1 AND the socket
 *     peer is loopback — the local reverse proxy (Caddyfile sets
 *     `header_up X-Real-IP {remote_host}`, overwriting any client
 *     value) is the only thing that can reach the loopback bind;
 *  3. the socket address itself.
 * Header values are always isIP-validated; a spoofed/garbage header
 * falls through instead of minting a fresh bucket key.
 */
export function resolveClientIp(
  socketAddress: string | null | undefined,
  headers: Headers,
  env: Record<string, string | undefined> = process.env,
): string {
  const socket = (socketAddress ?? '').trim();
  if (envFlagOn(env, 'MICAHOST_TRUST_CLOUDFLARE')) {
    const cfIp = headers.get('cf-connecting-ip')?.trim();
    if (cfIp && isIP(cfIp)) return cfIp;
  }
  const loopback = socket === '127.0.0.1' || socket === '::1' || socket === '::ffff:127.0.0.1';
  if (loopback && envFlagOn(env, 'MICAHOST_TRUST_PROXY')) {
    const realIp = headers.get('x-real-ip')?.trim();
    if (realIp && isIP(realIp)) return realIp;
  }
  return socket || 'unknown';
}

export function clientIpOf(context: { clientAddress?: string; request: Request }): string {
  let socket = '';
  try { socket = context.clientAddress ?? ''; } catch { socket = ''; }
  return resolveClientIp(socket, context.request.headers);
}
