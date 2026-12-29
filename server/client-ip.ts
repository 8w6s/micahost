import { isIP } from 'node:net';
import { envFlagOn } from './env-validation';

/**
 * Real client IP for rate-limit buckets (api-authz H1, index B1).
 * Shared by the web process (src/lib/client-ip.ts re-exports) and the
 * Elysia API process — the API copy used to ignore x-real-ip, so
 * behind the documented Caddy deploy every catalog/health/metrics/
 * VNC-open bucket collapsed into one global 127.0.0.1 bucket.
 * Resolution order:
 *  1. cf-connecting-ip, only when MICAHOST_TRUST_CLOUDFLARE=1;
 *  2. x-real-ip, only when MICAHOST_TRUST_PROXY=1 AND the socket peer
 *     is loopback or listed in MICAHOST_TRUSTED_PROXY_IPS (comma
 *     separated; Docker deploy where Caddy is a sibling container) —
 *     the proxy overwrites the header (Caddyfile header_up);
 *  3. the socket address itself.
 * Header values are always isIP-validated.
 */
export function resolveClientIp(
  socketAddress: string | null | undefined,
  headers: { get(name: string): string | null },
  env: Record<string, string | undefined> = process.env,
): string {
  const socket = (socketAddress ?? '').trim();
  if (envFlagOn(env, 'MICAHOST_TRUST_CLOUDFLARE')) {
    const cfIp = headers.get('cf-connecting-ip')?.trim();
    if (cfIp && isIP(cfIp)) return cfIp;
  }
  const trustedPeers = new Set(
    (env.MICAHOST_TRUSTED_PROXY_IPS ?? '').split(',').map((v) => v.trim()).filter(Boolean),
  );
  const trustedPeer = socket === '127.0.0.1' || socket === '::1'
    || socket === '::ffff:127.0.0.1' || trustedPeers.has(socket);
  if (trustedPeer && envFlagOn(env, 'MICAHOST_TRUST_PROXY')) {
    const realIp = headers.get('x-real-ip')?.trim();
    if (realIp && isIP(realIp)) return realIp;
  }
  return socket || 'unknown';
}
