/**
 * Shared per-host upstream start-spacing + 429 cooldown (bughunt10 M5).
 *
 * One process-wide budget per upstream host, shared by every caller
 * that talks to Modrinth/Hangar: panel installer metadata
 * (modpack-installer.ts), recipe artifact resolution
 * (egg-recipes.ts) and the artwork cache proxy
 * (modrinth-images.ts, CDN host). Before this module each path kept
 * (or skipped) its own spacing, so unspaced recipe/image traffic
 * plus queued waiters that had reserved pre-429 slots could push
 * the fleet over Modrinth's 300 req/min/IP limit and earn 429s for
 * unrelated users.
 *
 * Spacing is start-spacing (token bucket), not serialization on
 * completion: a slow upstream response never blocks later callers.
 * Modrinth API spacing is 240ms = 250 req/min sustained, leaving
 * margin under the 300/min fleet limit for overlap; legacy Hangar
 * keeps 260ms (20 req/5s); the image CDN gets a lighter 50ms start
 * spacing plus a concurrency cap in the image module (CDN budget
 * is separate from the API budget, hence the separate host key).
 *
 * Single-process assumption (documented in docs/modpack-installer.md):
 * a second panel/API process on the same egress IP would double the
 * sustained rate; run one process per egress IP.
 */

export const MODRINTH_API_SPACING_MS = 240;
export const HANGAR_API_SPACING_MS = 260;
export const MODRINTH_CDN_SPACING_MS = 50;

export function upstreamSpacingMs(host: string): number {
  const normalized = host.toLowerCase();
  if (normalized.includes('hangar')) return HANGAR_API_SPACING_MS;
  if (normalized === 'cdn.modrinth.com') return MODRINTH_CDN_SPACING_MS;
  return MODRINTH_API_SPACING_MS;
}

/** Queue full / slot wait beyond the caller's budget: fail fast. */
export class UpstreamThrottleBusy extends Error {
  readonly code = 'upstream-throttle-busy';
  constructor(host: string) {
    super(`upstream throttle busy for ${host}`);
    this.name = 'UpstreamThrottleBusy';
  }
}

interface HostState {
  nextSlotAt: number;
  pending: number;
}

const hostState = new Map<string, HostState>();
/** Per-host 429 cooldown: no new upstream call starts before this. */
const hostCooldownUntil = new Map<string, number>();

/* Round9 memory bound: entries were never deleted, so the maps grew
   by one entry per distinct host string ever seen for the life of
   the process. Hosts are allowlisted today, but the key is derived
   from a URL hostname — prune idle entries opportunistically once
   either map is larger than any real host set. A hostState with
   pending waiters is never pruned (its queue accounting is live);
   deleting an idle one is safe because throttledUpstream reads and
   increments pending synchronously, with no await in between. */
const HOST_MAP_PRUNE_THRESHOLD = 128;
function pruneIdleHosts(now: number): void {
  if (hostState.size > HOST_MAP_PRUNE_THRESHOLD) {
    for (const [host, state] of hostState) {
      if (state.pending === 0 && state.nextSlotAt <= now) hostState.delete(host);
    }
  }
  if (hostCooldownUntil.size > HOST_MAP_PRUNE_THRESHOLD) {
    for (const [host, until] of hostCooldownUntil) {
      if (until <= now) hostCooldownUntil.delete(host);
    }
  }
}

export function noteUpstreamCooldown(host: string, waitMs: number): number {
  pruneIdleHosts(Date.now());
  const until = Date.now() + Math.max(0, waitMs);
  const prior = hostCooldownUntil.get(host) ?? 0;
  if (until > prior) hostCooldownUntil.set(host, until);
  // Bughunt16: return THIS caller's own horizon, not the merged max.
  // Returning the max let a short-cooldown caller expire() a longer
  // cooldown noted by another caller, reopening the floodgate early.
  return until;
}

export function upstreamCooldownUntil(host: string): number {
  return hostCooldownUntil.get(host) ?? 0;
}

/**
 * The caller that received the 429 slept out the reset window
 * itself (possibly through an injected test sleep); expire exactly
 * the cooldown it noted so its retry is not double-delayed. A later
 * 429 that extended the cooldown is left untouched.
 */
export function expireUpstreamCooldown(host: string, notedUntil: number): void {
  const current = hostCooldownUntil.get(host) ?? 0;
  // Only expire when no other caller noted a longer cooldown.
  if (current <= notedUntil) {
    hostCooldownUntil.set(host, Math.min(notedUntil, Date.now()));
  }
}

export function resetUpstreamThrottleForTests(): void {
  hostState.clear();
  hostCooldownUntil.clear();
}

/** Round9 guard test seam: live map sizes after pruning. */
export function upstreamThrottleMapSizesForTests(): { hosts: number; cooldowns: number } {
  return { hosts: hostState.size, cooldowns: hostCooldownUntil.size };
}

export interface ThrottleOptions {
  spacingMs: number;
  maxQueue?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Reserve a start slot for `host`, wait for it, then run. A 429
 * cooldown noted while this caller was already queued applies to
 * it too: after each slot sleep the cooldown is re-checked and, if
 * it now extends past the reserved slot, a fresh slot is reserved
 * after the cooldown (re-spaced against the other waiters doing
 * the same, in wake order). The total wait is bounded by
 * maxWaitMs; beyond it (or a full queue) the caller fails fast
 * with UpstreamThrottleBusy instead of piling up.
 */
export async function throttledUpstream<T>(
  host: string, opts: ThrottleOptions, run: () => Promise<T>,
): Promise<T> {
  pruneIdleHosts(Date.now());
  const state = hostState.get(host) ?? { nextSlotAt: 0, pending: 0 };
  hostState.set(host, state);
  const maxQueue = opts.maxQueue ?? 32;
  const maxWaitMs = opts.maxWaitMs ?? 15_000;
  const sleep = opts.sleep ?? realSleep;
  if (state.pending >= maxQueue) throw new UpstreamThrottleBusy(host);
  state.pending += 1;
  const startedAt = Date.now();
  try {
    for (;;) {
      const now = Date.now();
      const slotAt = Math.max(now, state.nextSlotAt, upstreamCooldownUntil(host));
      if (slotAt - startedAt > maxWaitMs) throw new UpstreamThrottleBusy(host);
      state.nextSlotAt = slotAt + Math.max(0, opts.spacingMs);
      const wait = slotAt - now;
      if (wait > 0) await sleep(wait);
      /* Cooldown landed (or was extended) while we slept: our slot
         is inside the cooldown window, so re-reserve after it. */
      if (upstreamCooldownUntil(host) <= Date.now()) break;
      if (Date.now() - startedAt > maxWaitMs) throw new UpstreamThrottleBusy(host);
    }
  } finally {
    state.pending -= 1;
  }
  return run();
}
