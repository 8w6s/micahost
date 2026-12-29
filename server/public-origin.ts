import { isProductionEnv } from './env-validation';

type Env = Record<string, string | undefined>;

/**
 * R1 (payments routes review): gateway callback/return URLs must come
 * from the configured public origin, never from the request. Behind a
 * misconfigured proxy the Host header is client-controlled, so falling
 * back to `url.origin` let a forged Host point NOWPayments IPN / PayPal
 * return URLs at an attacker's domain — real money paid, webhook never
 * arrives locally. Missing/invalid MICAHOST_ORIGIN returns null and the
 * caller must fail with a configuration error instead.
 */
export function configuredPublicOrigin(env: Env = process.env): string | null {
  const raw = (env.MICAHOST_ORIGIN ?? '').trim();
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (isProductionEnv(env) && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
  return parsed.origin;
}
