/**
 * Scheduler heartbeat registry for the deep /health check.
 *
 * Background loops (billing, auto-sleep, rental sweep, Proxmox provision)
 * record a heartbeat each tick; /health reports how stale each one is so a
 * wedged scheduler is visible to uptime monitoring instead of silently
 * stopping renewals/suspensions. In-memory only: a process restart resets
 * it, and the loops tick immediately on start.
 */

export interface Heartbeat {
  name: string;
  intervalMs: number;
  lastRunAt: number;
  runs: number;
  lastErrorAt: number | null;
}

const heartbeats = new Map<string, Heartbeat>();

export function recordHeartbeat(name: string, intervalMs: number, now = Date.now()): void {
  const existing = heartbeats.get(name);
  if (existing) {
    existing.intervalMs = intervalMs;
    existing.lastRunAt = now;
    existing.runs += 1;
  } else {
    heartbeats.set(name, { name, intervalMs, lastRunAt: now, runs: 1, lastErrorAt: null });
  }
}

export function recordHeartbeatError(name: string, intervalMs: number, now = Date.now()): void {
  recordHeartbeat(name, intervalMs, now);
  const entry = heartbeats.get(name);
  if (entry) entry.lastErrorAt = now;
}

export function getHeartbeats(): Heartbeat[] {
  return [...heartbeats.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Test helper. */
export function clearHeartbeats(): void {
  heartbeats.clear();
}
