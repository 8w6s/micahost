/**
 * In-memory sliding-window rate limiter with per-key buckets.
 *
 * There is deliberately NO shared/global bucket: one attacker must never be
 * able to exhaust a counter that locks out unrelated users (auth M1). Callers
 * key buckets by flow + IP and/or flow + account/email so limits stay scoped
 * to the actor being throttled.
 *
 * Bughunt4 M8: the old fixed window allowed a 2x burst across the boundary,
 * and at the key cap it evicted the oldest LIVE buckets — an attacker who
 * could mint keys (per-email auth buckets) evicted their own login bucket
 * and reset the limit. Now hits are timestamps in a sliding window, and
 * eviction only ever removes expired buckets or near-empty ones (<= 2
 * hits, i.e. flood-minted keys); a bucket with real history is never
 * evicted. When every bucket is live and protected, new keys fail closed
 * instead of resetting someone else's limit.
 */

import { createHash } from 'node:crypto';
import { resolveClientIp } from './client-ip';

interface Bucket {
  hits: number[];
  windowMs: number;
}

const MAX_STORED_HITS = 1000;
const EVICTABLE_MAX_HITS = 2;
const EVICTION_SCAN_LIMIT = 1024;
/* Round-3: several callers embed raw URL params in the key (panel
   action, invoice/service id), so one signed-in account could mint
   50k buckets with ~8KB keys each and pin hundreds of MB in the web
   process. Long keys are hashed to a fixed-size bucket name; the
   bucket identity (and therefore the limit) is unchanged. */
const MAX_KEY_LENGTH = 160;
function normalizeKey(key: string): string {
  return key.length <= MAX_KEY_LENGTH
    ? key
    : `h:${createHash('sha256').update(key).digest('hex')}`;
}

export class RateLimiter {
  private buckets = new Map<string, Bucket>();

  constructor(private readonly maxKeys = 50_000) {}

  /** Count one attempt; returns false when `key` already hit `limit` in the window. */
  allow(rawKey: string, limit: number, windowMs: number, now = Date.now()): boolean {
    // Round7: a NaN clock reading used to be stored as a hit that
    // never prunes (every comparison false), bricking the bucket.
    if (!Number.isFinite(now)) now = Date.now();
    const key = normalizeKey(rawKey);
    if (!Number.isSafeInteger(limit) || limit <= 0 || !Number.isFinite(windowMs) || windowMs <= 0) return false;
    const bucket = this.liveBucket(key, windowMs, now);
    if (!bucket) {
      if (!this.makeRoom(now)) return false;
      this.buckets.set(key, { hits: [now], windowMs });
      return true;
    }
    if (bucket.hits.length >= limit) return false;
    bucket.hits.push(now);
    return true;
  }

  /** True when `key` has already reached `limit` (without counting). */
  exhausted(rawKey: string, limit: number, now = Date.now()): boolean {
    if (!Number.isFinite(now)) now = Date.now();
    // Fail closed on a nonsense limit, same as allow().
    if (!Number.isSafeInteger(limit) || limit <= 0) return true;
    const key = normalizeKey(rawKey);
    const bucket = this.buckets.get(key);
    if (!bucket) return false;
    this.pruneHits(bucket, now);
    if (!bucket.hits.length) {
      this.buckets.delete(key);
      return false;
    }
    return bucket.hits.length >= limit;
  }

  /** Record an attempt without a limit check (e.g. only failures count). */
  record(rawKey: string, windowMs: number, now = Date.now()): void {
    if (!Number.isFinite(now)) now = Date.now();
    if (!Number.isFinite(windowMs) || windowMs <= 0) return;
    const key = normalizeKey(rawKey);
    const bucket = this.liveBucket(key, windowMs, now);
    if (!bucket) {
      if (!this.makeRoom(now)) return;
      this.buckets.set(key, { hits: [now], windowMs });
      return;
    }
    bucket.hits.push(now);
    if (bucket.hits.length > MAX_STORED_HITS) {
      bucket.hits.splice(0, bucket.hits.length - MAX_STORED_HITS);
    }
  }

  clear(key: string): void {
    this.buckets.delete(normalizeKey(key));
  }

  private pruneHits(bucket: Bucket, now: number): void {
    const cutoff = now - bucket.windowMs;
    // Round7: hits are NOT guaranteed sorted — a backward clock step
    // (NTP correction, VM snapshot restore) leaves a future timestamp
    // at the head, and prefix-only pruning then kept every expired
    // hit behind it, holding the bucket full long past the window.
    // Filter all hits; future hits stay (fail closed) until their
    // own window passes.
    if (bucket.hits.some((hit) => hit <= cutoff)) {
      bucket.hits = bucket.hits.filter((hit) => hit > cutoff);
    }
  }

  private liveBucket(key: string, windowMs: number, now: number): Bucket | null {
    const bucket = this.buckets.get(key);
    if (!bucket) return null;
    // Round7: never shrink a live bucket's window — a caller sharing
    // the key with a shorter window used to prune hits the longer
    // window still counted, resetting that limit early.
    bucket.windowMs = Math.max(bucket.windowMs, windowMs);
    this.pruneHits(bucket, now);
    if (!bucket.hits.length) {
      this.buckets.delete(key);
      return null;
    }
    return bucket;
  }

  /**
   * Ensure a slot for a new key. Scans a bounded slice of the oldest
   * buckets (rotating survivors to the back so later calls scan other
   * slices), deleting expired ones and evicting at most one near-empty
   * bucket. Returns false — fail closed — when everything scanned is a
   * live bucket with real history.
   */
  private makeRoom(now: number): boolean {
    if (this.buckets.size < this.maxKeys) return true;
    let scanned = 0;
    let evictKey: string | null = null;
    let evictHits = Number.POSITIVE_INFINITY;
    for (const [key, bucket] of this.buckets) {
      if (scanned++ >= EVICTION_SCAN_LIMIT) break;
      this.pruneHits(bucket, now);
      if (!bucket.hits.length) {
        this.buckets.delete(key);
        if (this.buckets.size < this.maxKeys) return true;
        continue;
      }
      if (bucket.hits.length <= EVICTABLE_MAX_HITS && bucket.hits.length < evictHits) {
        evictKey = key;
        evictHits = bucket.hits.length;
        if (evictHits === 1) break;
      }
      // Rotate survivors so the next scan sees a different slice.
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
    }
    if (this.buckets.size < this.maxKeys) return true;
    if (evictKey !== null) {
      this.buckets.delete(evictKey);
      return true;
    }
    return false;
  }
}

/* Hunt61: inbound payment webhooks had no rate limit at all. Signature
   checks are cheap for SePay/NOWPayments/card, but PayPal verification
   makes outbound API calls per unauthenticated POST, so a flood was
   an amplification/quota drain. One shared per-provider+IP bucket,
   generous enough for provider retry bursts from a few egress IPs;
   a 429 tells the provider to retry later instead of dropping money
   events silently. IP resolution is the shared resolveClientIp
   (same rule as wake/guest routes). */
function paymentClientIp(clientAddress: string | undefined, request: Request): string {
  /* Shared resolution (cf / x-real-ip from the trusted local proxy,
     isIP-validated): cf-only collapsed every Caddy visitor into one
     global bucket, and the old charset regex accepted non-IPs. */
  return resolveClientIp(clientAddress, request.headers);
}

const webhookLimiter = new RateLimiter();
export function paymentWebhookRateLimited(
  provider: string,
  clientAddress: string | undefined,
  request: Request,
): boolean {
  const ip = paymentClientIp(clientAddress, request);
  return !webhookLimiter.allow(`payment-webhook:${provider}:${ip}`, 240, 60_000);
}

/* R2 (payments routes review): the outbound side had no limit — a
   signed-in account could spam gateway invoice/order creation (quota
   drain, gateway account lock) and PayPal capture calls. 10/min per
   account + 30/min per IP per action; generous for a human retrying a
   checkout, useless for a script. */
const checkoutLimiter = new RateLimiter();
export function paymentCheckoutRateLimited(
  action: string,
  accountId: string | number,
  clientAddress: string | undefined,
  request: Request,
): boolean {
  const ip = paymentClientIp(clientAddress, request);
  const accountKey = `payment-checkout:${action}:account:${accountId}`;
  const ipKey = `payment-checkout:${action}:ip:${ip}`;
  if (checkoutLimiter.exhausted(accountKey, 10) || checkoutLimiter.exhausted(ipKey, 30)) {
    return true;
  }
  // allow() can still fail closed when the limiter is full of protected
  // buckets; ignoring that turned a key-flood into unlimited checkout.
  if (!checkoutLimiter.allow(accountKey, 10, 60_000)) return true;
  return !checkoutLimiter.allow(ipKey, 30, 60_000);
}
