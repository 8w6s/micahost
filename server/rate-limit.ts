/**
 * In-memory fixed-window rate limiter with per-key buckets.
 *
 * There is deliberately NO shared/global bucket: one attacker must never be
 * able to exhaust a counter that locks out unrelated users (auth M1). Callers
 * key buckets by flow + IP and/or flow + account/email so limits stay scoped
 * to the actor being throttled.
 */
export class RateLimiter {
  private buckets = new Map<string, { count: number; resetAt: number }>();

  constructor(private readonly maxKeys = 50_000) {}

  /** Count one attempt; returns false when `key` already hit `limit` in the window. */
  allow(key: string, limit: number, windowMs: number, now = Date.now()): boolean {
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      this.prune(now);
      this.buckets.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (bucket.count >= limit) return false;
    bucket.count += 1;
    return true;
  }

  /** True when `key` has already reached `limit` (without counting). */
  exhausted(key: string, limit: number, now = Date.now()): boolean {
    const bucket = this.buckets.get(key);
    return Boolean(bucket && bucket.resetAt > now && bucket.count >= limit);
  }

  /** Record an attempt without a limit check (e.g. only failures count). */
  record(key: string, windowMs: number, now = Date.now()): void {
    const bucket = this.buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      this.prune(now);
      this.buckets.set(key, { count: 1, resetAt: now + windowMs });
      return;
    }
    bucket.count += 1;
  }

  clear(key: string): void {
    this.buckets.delete(key);
  }

  private prune(now: number): void {
    if (this.buckets.size < this.maxKeys) return;
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetAt <= now) this.buckets.delete(key);
    }
    // Still full of live buckets: drop oldest-inserted to bound memory.
    while (this.buckets.size >= this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
  }
}
