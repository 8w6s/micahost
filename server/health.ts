import { statfsSync, statSync } from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import type { Database } from 'bun:sqlite';
import { database } from './accounts';
import { isProductionEnv } from './env-validation';
import { getHeartbeats, type Heartbeat } from './heartbeat';
import { summarizeAgentHealth, type AgentHealthSummary } from './agent-health';

/**
 * Deep health for uptime monitoring (API `/health`, web `/api/health`).
 *
 * Public endpoint, so it must never leak secrets, endpoints, tokens, node
 * names, or filesystem paths — only aggregate counts and coarse states.
 *
 * Status semantics:
 *  - `error` (HTTP 503): DB unreachable, or disk critically full — page now.
 *  - `degraded` (HTTP 200): disk low or a scheduler heartbeat is stale —
 *    alert, but the shop still serves.
 *  - `ok` (HTTP 200).
 */

export type HealthStatus = 'ok' | 'degraded' | 'error';

/** Timing-safe health-token compare (L7): hash both sides so length
 *  differences do not short-circuit. */
export function healthTokenMatches(
  presented: string | null | undefined,
  token: string | null | undefined,
): boolean {
  if (!presented || !token) return false;
  const a = createHash('sha256').update(presented).digest();
  const b = createHash('sha256').update(token).digest();
  return timingSafeEqual(a, b);
}

export interface HealthReport {
  status: HealthStatus;
  uptimeSec: number;
  mode: 'demo' | 'production' | 'development';
  checks: {
    db: { ok: boolean; latencyMs: number | null; sizeBytes: number | null; journalMode: string | null };
    disk: { ok: boolean; freeBytes: number | null; totalBytes: number | null; freePercent: number | null };
    schedulers: Array<{ name: string; ok: boolean; ageSec: number; intervalSec: number; lastErrorAgeSec: number | null }> | null;
    nodes: { total: number; enabled: number; byDriver: Record<string, number>; agents: AgentHealthSummary | null } | null;
  };
}

const DISK_LOW_FREE_PERCENT = 10;
const DISK_LOW_FREE_BYTES = 2 * 1024 ** 3;
const DISK_CRITICAL_FREE_PERCENT = 3;
const DISK_CRITICAL_FREE_BYTES = 512 * 1024 ** 2;
/** A scheduler is stale after 3 missed intervals (+60s slack). */
const STALE_FACTOR = 3;
const STALE_SLACK_MS = 60_000;

export interface HealthDeps {
  db?: () => Database;
  dbPath?: string;
  now?: number;
  startedAt?: number;
  /** null = this process does not run schedulers (web); omit from verdict. */
  heartbeats?: Heartbeat[] | null;
  statfs?: (path: string) => { bavail: number; blocks: number; bsize: number };
  env?: Record<string, string | undefined>;
}

export function collectHealth(deps: HealthDeps = {}): HealthReport {
  const now = deps.now ?? Date.now();
  const env = deps.env ?? process.env;
  const dbPath = deps.dbPath ?? env.MICAHOST_DB ?? resolve('data', 'micahost.sqlite');
  let status: HealthStatus = 'ok';
  const degrade = () => { if (status === 'ok') status = 'degraded'; };

  /* ---- DB ---- */
  const dbCheck: HealthReport['checks']['db'] = { ok: false, latencyMs: null, sizeBytes: null, journalMode: null };
  let nodes: HealthReport['checks']['nodes'] = null;
  try {
    const db = (deps.db ?? database)();
    const started = performance.now();
    db.query('SELECT 1 AS ok').get();
    dbCheck.latencyMs = Math.round((performance.now() - started) * 10) / 10;
    dbCheck.ok = true;
    try {
      const row = db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get();
      dbCheck.journalMode = row ? String(row.journal_mode).toLowerCase() : null;
    } catch { /* non-fatal */ }
    if (dbPath !== ':memory:') {
      try { dbCheck.sizeBytes = statSync(dbPath).size; } catch { /* non-fatal */ }
    }
    try {
      const rows = db.query<{ driver: string; enabled: number; n: number }, []>(
        'SELECT driver, enabled, COUNT(*) AS n FROM infra_nodes GROUP BY driver, enabled',
      ).all();
      nodes = { total: 0, enabled: 0, byDriver: {}, agents: summarizeAgentHealth(db, now) };
      for (const row of rows) {
        nodes.total += row.n;
        if (row.enabled) nodes.enabled += row.n;
        nodes.byDriver[row.driver] = (nodes.byDriver[row.driver] ?? 0) + row.n;
      }
      // Live agent liveness: a down/degraded/stale enabled agent node
      // degrades health (shop still serves; game servers on that node
      // do not). Fresh `unknown` alone does not: the probe scheduler
      // runs on boot, so unknown is the brief pre-first-probe state.
      // Hunt64: a node that stays unknown past the stale window counts
      // as stale (dead scheduler), so it degrades instead of hiding.
      const agents = nodes.agents;
      if (agents && (agents.down > 0 || agents.degraded > 0 || agents.stale > 0)) degrade();
    } catch { /* infra_nodes missing on a very old DB: report null */ }
  } catch {
    status = 'error';
  }

  /* ---- Disk (filesystem holding the DB) ---- */
  const disk: HealthReport['checks']['disk'] = { ok: false, freeBytes: null, totalBytes: null, freePercent: null };
  try {
    const target = dbPath === ':memory:' ? resolve('.') : dirname(resolve(dbPath));
    const stat = (deps.statfs ?? statfsSync)(target);
    disk.freeBytes = stat.bavail * stat.bsize;
    disk.totalBytes = stat.blocks * stat.bsize;
    disk.freePercent = disk.totalBytes > 0
      ? Math.round((disk.freeBytes / disk.totalBytes) * 1000) / 10
      : null;
    const critical = disk.freeBytes < DISK_CRITICAL_FREE_BYTES
      || (disk.freePercent !== null && disk.freePercent < DISK_CRITICAL_FREE_PERCENT);
    const low = disk.freeBytes < DISK_LOW_FREE_BYTES
      || (disk.freePercent !== null && disk.freePercent < DISK_LOW_FREE_PERCENT);
    disk.ok = !low;
    if (critical) status = 'error';
    else if (low) degrade();
  } catch {
    degrade();
  }

  /* ---- Scheduler heartbeats ---- */
  let schedulers: HealthReport['checks']['schedulers'] = null;
  if (deps.heartbeats !== null) {
    const beats = deps.heartbeats ?? getHeartbeats();
    schedulers = beats.map((beat) => {
      const ageMs = Math.max(0, now - beat.lastRunAt);
      // Bughunt16: a scheduler throwing every tick is not healthy just
      // because it keeps ticking — unresolved error since last success
      // degrades health until a tick succeeds again.
      const unresolvedError = beat.lastErrorAt !== null
        && beat.lastErrorAt > (beat.lastSuccessAt ?? 0);
      const ok = ageMs <= beat.intervalMs * STALE_FACTOR + STALE_SLACK_MS
        && !unresolvedError;
      if (!ok) degrade();
      return {
        name: beat.name,
        ok,
        ageSec: Math.floor(ageMs / 1000),
        intervalSec: Math.round(beat.intervalMs / 1000),
        lastErrorAgeSec: beat.lastErrorAt ? Math.floor(Math.max(0, now - beat.lastErrorAt) / 1000) : null,
      };
    });
  }

  return {
    status,
    uptimeSec: Math.max(0, Math.floor((now - (deps.startedAt ?? now)) / 1000)),
    mode: env.MICAHOST_DEMO_MODE === '1' ? 'demo' : isProductionEnv(env) ? 'production' : 'development',
    checks: { db: dbCheck, disk, schedulers, nodes },
  };
}

export function healthHttpStatus(report: HealthReport): number {
  return report.status === 'error' ? 503 : 200;
}

/**
 * L10: public health view — status + coarse component flags only. DB size,
 * disk bytes, scheduler names/errors and node topology stay admin-only
 * (or behind MICAHOST_HEALTH_TOKEN for monitors).
 */
export function publicHealthReport(report: HealthReport) {
  return {
    ok: report.status !== 'error',
    db: report.checks.db.ok ? 'ok' : 'error',
    status: report.status,
    mode: report.mode,
    checks: {
      db: { ok: report.checks.db.ok },
      disk: { ok: report.checks.disk.ok },
      schedulers: report.checks.schedulers
        ? { ok: report.checks.schedulers.every((entry) => entry.ok) }
        : null,
      // Counts only publicly: how many agent nodes are live, never
      // which ones (names/endpoints stay in the gated report / admin).
      nodes: report.checks.nodes
        ? {
            ok: !report.checks.nodes.agents
              || (report.checks.nodes.agents.down === 0 && report.checks.nodes.agents.degraded === 0
              && report.checks.nodes.agents.stale === 0),
            // Clone: the cached report object is shared across
            // requests; callers must not mutate each other's view.
            agents: report.checks.nodes.agents ? { ...report.checks.nodes.agents } : null,
          }
        : null,
    },
  };
}

const healthCache = new Map<string, { at: number; report: HealthReport }>();
/** Cached collectHealth so unauthenticated polling cannot force a DB +
 *  statfs sweep on every request. Hunt64: one slot per process kind —
 *  a single shared slot let alternating web/API pollers evict each
 *  other and force a fresh sweep on every request. */
export function collectHealthCached(deps: HealthDeps = {}, maxAgeMs = 5_000): HealthReport {
  const now = Date.now();
  const key = deps.heartbeats === null ? 'web' : 'api';
  const cached = healthCache.get(key);
  if (cached && now - cached.at < maxAgeMs) {
    return cached.report;
  }
  const report = collectHealth(deps);
  healthCache.set(key, { at: now, report });
  return report;
}
