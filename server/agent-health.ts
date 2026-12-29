import type { Database } from 'bun:sqlite';
import { database } from './accounts';
import { recordHeartbeat, recordHeartbeatError } from './heartbeat';
import { createLogger } from './logger';
import { recordAgentProbe, recordSchedulerRun, type GaugeSample } from './metrics';
import { probeAgentHealth, type AgentHealthProbe } from './mica-agent';
import { parseAgentFeatures } from './agent-version';
import type { InfraNode } from './shop';
import { decryptInfraNodeToken } from './secret-box';

/**
 * Live Mica Agent health: the API-process scheduler probes every enabled
 * mica-agent node's /v1/health, records last-seen / latency / status in
 * infra_nodes, and backs off per node while it stays down. Admin
 * infrastructure UI and the deep /health summary read that state, so a
 * dead node is visible before a customer hits it.
 *
 * Probe failures never crash the scheduler: each node is isolated, the
 * tick as a whole is guarded, and a DB hiccup just skips the round.
 */

const log = createLogger({ component: 'agent-health' });

export type AgentNodeStatus = 'unknown' | 'up' | 'degraded' | 'down';

export interface AgentHealthRow {
  nodeId: string;
  status: AgentNodeStatus;
  lastSeenAt: number | null;
  lastProbeAt: number | null;
  latencyMs: number | null;
  consecutiveFailures: number;
  lastError: string | null;
  version: string | null;
  features: string[] | null;
  protocol: number | null;
  nextProbeAt: number | null;
  /** Probed before, but not recently (scheduler wedged / long backoff). */
  stale: boolean;
}

export interface AgentHealthSummary {
  total: number;
  up: number;
  degraded: number;
  down: number;
  unknown: number;
  stale: number;
}

export function agentProbeIntervalMs(env: Record<string, string | undefined> = process.env): number {
  const raw = Number(env.MICAHOST_AGENT_PROBE_INTERVAL_MS);
  return Number.isFinite(raw) && raw >= 5_000 ? Math.min(raw, 3_600_000) : 60_000;
}

function agentProbeTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const raw = Number(env.MICAHOST_AGENT_PROBE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 500 ? Math.min(raw, 60_000) : 5_000;
}

/** Stale = last probe older than 3 intervals (+60s slack), same rule as
 *  scheduler heartbeats in /health. Hunt64: a never-probed node is only
 *  briefly `unknown` (the scheduler probes immediately on boot); once the
 *  node itself is older than the stale window with no probe ever recorded,
 *  the probe scheduler is dead or wedged, so it counts as stale too —
 *  otherwise health/status/launch stay green forever on `unknown`. */
export function isAgentHealthStale(
  lastProbeAt: number | null,
  now: number,
  intervalMs: number,
  createdAt?: number | null,
): boolean {
  const reference = lastProbeAt ?? createdAt ?? null;
  return reference !== null && now - reference > intervalMs * 3 + 60_000;
}

/** Exponential backoff per failing node: interval, 2x, 4x … capped 15m,
 *  so a dead node is not hammered every tick but recovery is noticed
 *  within minutes. */
export function agentProbeBackoffMs(consecutiveFailures: number, intervalMs: number): number {
  if (consecutiveFailures <= 0) return intervalMs;
  return Math.min(intervalMs * 2 ** Math.min(consecutiveFailures, 8), 15 * 60_000);
}

interface StoredRow {
  id: string;
  agent_status: string | null;
  agent_last_seen_at: number | null;
  agent_last_probe_at: number | null;
  agent_latency_ms: number | null;
  agent_consecutive_failures: number | null;
  agent_last_error: string | null;
  agent_version: string | null;
  agent_next_probe_at: number | null;
  agent_features?: string | null;
  agent_protocol?: number | null;
  created_at?: number | null;
  location?: string | null;
}

function toRow(row: StoredRow, now: number, intervalMs: number): AgentHealthRow {
  const status: AgentNodeStatus = row.agent_status === 'up' || row.agent_status === 'degraded'
    || row.agent_status === 'down' ? row.agent_status : 'unknown';
  return {
    nodeId: row.id,
    status,
    lastSeenAt: row.agent_last_seen_at,
    lastProbeAt: row.agent_last_probe_at,
    latencyMs: row.agent_latency_ms,
    consecutiveFailures: row.agent_consecutive_failures ?? 0,
    lastError: row.agent_last_error,
    version: row.agent_version,
    features: parseAgentFeatures(row.agent_features),
    protocol: row.agent_protocol ?? null,
    nextProbeAt: row.agent_next_probe_at,
    stale: isAgentHealthStale(row.agent_last_probe_at, now, intervalMs, row.created_at),
  };
}

const HEALTH_COLUMNS = `id, agent_status, agent_last_seen_at, agent_last_probe_at,
  agent_latency_ms, agent_consecutive_failures, agent_last_error, agent_version,
  agent_next_probe_at, agent_features, agent_protocol, created_at, location`;
const HEALTH_COLUMNS_LEGACY = `id, agent_status, agent_last_seen_at, agent_last_probe_at,
  agent_latency_ms, agent_consecutive_failures, agent_last_error, agent_version,
  agent_next_probe_at, created_at, location`;

/** Pre-migration DBs lack agent_features/agent_protocol: fall back. */
function queryHealthRows(db: Database, where: string): StoredRow[] {
  try {
    return db.query<StoredRow, []>(
      `SELECT ${HEALTH_COLUMNS} FROM infra_nodes WHERE ${where}`,
    ).all();
  } catch {
    return db.query<StoredRow, []>(
      `SELECT ${HEALTH_COLUMNS_LEGACY} FROM infra_nodes WHERE ${where}`,
    ).all();
  }
}

/** Health rows for enabled mica-agent nodes, keyed by node id (admin UI).
 *  Returns an empty map on a pre-migration DB instead of throwing. */
export function listAgentHealth(
  db: Database = database(),
  now = Date.now(),
  intervalMs = agentProbeIntervalMs(),
): Map<string, AgentHealthRow> {
  try {
    const rows = queryHealthRows(db, "driver = 'mica-agent'");
    return new Map(rows.map((row) => [row.id, toRow(row, now, intervalMs)]));
  } catch {
    return new Map();
  }
}

/** Counts-only summary for /health + metrics gauges. Null when the
 *  health columns do not exist yet (very old DB). */
export function summarizeAgentHealth(
  db: Database,
  now = Date.now(),
  intervalMs = agentProbeIntervalMs(),
): AgentHealthSummary | null {
  try {
    const rows = queryHealthRows(db, "driver = 'mica-agent' AND enabled = 1");
    const summary: AgentHealthSummary = {
      total: rows.length, up: 0, degraded: 0, down: 0, unknown: 0, stale: 0,
    };
    for (const stored of rows) {
      const row = toRow(stored, now, intervalMs);
      summary[row.status] += 1;
      if (row.stale) summary.stale += 1;
    }
    return summary;
  } catch {
    return null;
  }
}

/** UX30: timestamp of the most recent agent probe across enabled
 *  mica-agent nodes, for the public status page freshness line. Time
 *  only — no node identity. Null when never probed / pre-migration DB. */
export function latestAgentProbeAt(db: Database): number | null {
  try {
    const row = db.query<{ latest: number | null }, []>(
      "SELECT MAX(agent_last_probe_at) AS latest FROM infra_nodes WHERE driver = 'mica-agent' AND enabled = 1",
    ).get();
    return row?.latest ?? null;
  } catch {
    return null;
  }
}

/** Hunt64: counts-only agent summary per node location, for the public
 *  status page region rows. Locations are the marketing region labels
 *  already shown there; node names/endpoints never leave the admin UI.
 *  Empty map when the health columns do not exist yet. */
export function summarizeAgentHealthByLocation(
  db: Database,
  now = Date.now(),
  intervalMs = agentProbeIntervalMs(),
): Map<string, AgentHealthSummary> {
  const byLocation = new Map<string, AgentHealthSummary>();
  try {
    const rows = queryHealthRows(db, "driver = 'mica-agent' AND enabled = 1");
    for (const stored of rows) {
      const row = toRow(stored, now, intervalMs);
      const location = (stored.location ?? '').trim();
      const summary = byLocation.get(location)
        ?? { total: 0, up: 0, degraded: 0, down: 0, unknown: 0, stale: 0 };
      summary.total += 1;
      summary[row.status] += 1;
      if (row.stale) summary.stale += 1;
      byLocation.set(location, summary);
    }
  } catch { /* pre-migration DB: no live state to report */ }
  return byLocation;
}

export function agentHealthGauges(db: Database = database(), now = Date.now()): GaugeSample[] {
  const summary = summarizeAgentHealth(db, now);
  if (!summary) return [];
  return (['up', 'degraded', 'down', 'unknown', 'stale'] as const).map((status) => ({
    name: 'micahost_agent_nodes',
    help: 'Enabled Mica Agent nodes by live health status (stale overlaps the others).',
    labels: { status },
    value: summary[status],
  }));
}

export interface AgentProbeDeps {
  db?: Database;
  now?: number;
  intervalMs?: number;
  timeoutMs?: number;
  /** Injectable for tests (mock agent). */
  probe?: (node: InfraNode, timeoutMs: number) => Promise<AgentHealthProbe>;
  /** Probe even nodes still in backoff. */
  force?: boolean;
}

export interface AgentProbeTickSummary {
  probed: number;
  up: number;
  degraded: number;
  down: number;
  skippedBackoff: number;
}

/** One probe round over due nodes (bounded concurrency). Never throws. */
export async function probeDueAgentNodes(deps: AgentProbeDeps = {}): Promise<AgentProbeTickSummary> {
  const summary: AgentProbeTickSummary = { probed: 0, up: 0, degraded: 0, down: 0, skippedBackoff: 0 };
  const now = deps.now ?? Date.now();
  const intervalMs = deps.intervalMs ?? agentProbeIntervalMs();
  const timeoutMs = deps.timeoutMs ?? agentProbeTimeoutMs();
  const probe = deps.probe ?? probeAgentHealth;
  let nodes: InfraNode[];
  try {
    const db = deps.db ?? database();
    nodes = db.query<InfraNode, []>(
      "SELECT * FROM infra_nodes WHERE driver = 'mica-agent' AND enabled = 1 ORDER BY name",
    ).all().map((node) => ({ ...node, auth_token: decryptInfraNodeToken(node.id, node.auth_token) }));
  } catch (error) {
    log.error('agent-health.tick_failed', { err: error });
    return summary;
  }
  const db = deps.db ?? database();
  const due = nodes.filter((node) => {
    const next = (node as InfraNode & { agent_next_probe_at?: number | null }).agent_next_probe_at;
    if (!deps.force && next !== null && next !== undefined && next > now) {
      summary.skippedBackoff += 1;
      return false;
    }
    return true;
  });

  const queue = [...due];
  const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
    for (;;) {
      const node = queue.shift();
      if (!node) return;
      summary.probed += 1;
      const previous = (node as InfraNode & { agent_status?: string }).agent_status ?? 'unknown';
      const prevFailures = (node as InfraNode & { agent_consecutive_failures?: number })
        .agent_consecutive_failures ?? 0;
      try {
        const result = await probe(node, timeoutMs);
        // Reachable but below the supported version floor is degraded,
        // not up: config pushes will refuse until the agent upgrades.
        const unsupported = result.skew === 'unsupported';
        const status: AgentNodeStatus = result.ok && !unsupported ? 'up' : 'degraded';
        summary[status] += 1;
        recordAgentProbe(status);
        // L11: degraded is still a failure — it must accumulate toward
        // backoff instead of resetting the counter every probe.
        const failures = result.ok && !unsupported ? 0 : prevFailures + 1;
        const version = result.version
          ? result.version.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 64) || null
          : null;
        /* L4: persist reported features/protocol so push gates use
           what the agent actually reported, not version inference.
           Absent (pre-0.5/downgrade) clears to NULL. */
        const errorText = unsupported
          ? `Agent version ${result.version ?? '?'} (protocol ${result.protocol ?? '?'}) not supported by this panel; upgrade agent or panel`
          : result.ok ? null : 'Agent reachable but Docker ping failed';
        try {
          db.query(`UPDATE infra_nodes SET agent_status = ?, agent_last_seen_at = ?,
              agent_last_probe_at = ?, agent_latency_ms = ?, agent_consecutive_failures = ?,
              agent_last_error = ?, agent_version = COALESCE(?, agent_version),
              agent_features = ?, agent_protocol = ?,
              agent_next_probe_at = ? WHERE id = ? AND endpoint = ? AND updated_at = ?`)
            .run(status, now, now, result.latencyMs, failures, errorText, version,
              result.features ? JSON.stringify(result.features) : null,
              result.protocol ?? null,
              now + agentProbeBackoffMs(failures, intervalMs), node.id, node.endpoint, node.updated_at);
        } catch {
          // Pre-migration schema without agent_features/agent_protocol.
          db.query(`UPDATE infra_nodes SET agent_status = ?, agent_last_seen_at = ?,
              agent_last_probe_at = ?, agent_latency_ms = ?, agent_consecutive_failures = ?,
              agent_last_error = ?, agent_version = COALESCE(?, agent_version),
              agent_next_probe_at = ? WHERE id = ? AND endpoint = ? AND updated_at = ?`)
            .run(status, now, now, result.latencyMs, failures, errorText, version,
              now + agentProbeBackoffMs(failures, intervalMs), node.id, node.endpoint, node.updated_at);
        }
        if (previous !== status) {
          log.info('agent-health.transition', {
            nodeId: node.id, nodeName: node.name, from: previous, to: status,
            latencyMs: result.latencyMs, version: result.version,
          });
        }
      } catch (error) {
        const failures = prevFailures + 1;
        summary.down += 1;
        recordAgentProbe('down');
        const message = (error instanceof Error ? error.message : String(error)).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 300);
        try {
          db.query(`UPDATE infra_nodes SET agent_status = 'down', agent_last_probe_at = ?,
              agent_latency_ms = NULL, agent_consecutive_failures = ?,
              agent_last_error = ?, agent_next_probe_at = ? WHERE id = ? AND endpoint = ? AND updated_at = ?`)
            .run(now, failures, message, now + agentProbeBackoffMs(failures, intervalMs), node.id, node.endpoint, node.updated_at);
        } catch { /* DB gone mid-tick: next tick retries */ }
        if (previous !== 'down') {
          log.warn('agent-health.transition', {
            nodeId: node.id, nodeName: node.name, from: previous, to: 'down',
            consecutiveFailures: failures, err: error,
          });
        } else {
          log.debug('agent-health.probe_failed', {
            nodeId: node.id, consecutiveFailures: failures, err: error,
          });
        }
      }
    }
  });
  await Promise.allSettled(workers);
  return summary;
}

let agentHealthScheduler: ReturnType<typeof setInterval> | undefined;

export function startAgentHealthScheduler(intervalMs = agentProbeIntervalMs()): void {
  if (agentHealthScheduler) return;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    recordHeartbeat('agent-health', intervalMs);
    const started = performance.now();
    try {
      await probeDueAgentNodes({ intervalMs });
      recordSchedulerRun('agent-health', 'ok', (performance.now() - started) / 1000);
    } catch (error) {
      // probeDueAgentNodes is designed not to throw; belt-and-braces so a
      // surprise can never take the API process down with it.
      recordHeartbeatError('agent-health', intervalMs);
      recordSchedulerRun('agent-health', 'error', (performance.now() - started) / 1000);
      log.error('agent-health.scheduler_failed', { err: error });
    } finally {
      running = false;
    }
  };
  void run();
  agentHealthScheduler = setInterval(() => void run(), intervalMs);
  agentHealthScheduler.unref?.();
  log.info('agent-health.scheduler_started', { intervalMs });
}
