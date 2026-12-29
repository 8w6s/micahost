import { randomUUID } from 'node:crypto';
import { database } from './accounts';
import {
  assertCodeServiceAccess,
  codeTierStrict,
  FREE_CODE_TIER,
  egressCycleAnchorDayFor,
  evaluateCrashLoop,
  evaluateEgressUsage,
  evaluateSustainedCpu,
  isCodeIdle,
} from './code-hosting';
import {
  getAgentEgress,
  inspectContainerCore,
  runContainerCorePower,
  setAgentEgressThrottle,
  type AgentEgressReport,
} from './mica-agent';
import { getInfraNodeWithToken, type InfraNode } from './shop';
import { recordHeartbeat, recordHeartbeatError } from './heartbeat';
import { createLogger } from './logger';
import { recordSchedulerRun } from './metrics';

const log = createLogger({ component: 'code-abuse' });

/**
 * H2: wire the code-hosting evaluators into a real sampler/enforcer.
 *
 * Every minute the scheduler samples each active code container (agent or
 * direct Docker) and:
 *  - accumulates egress TX bytes per monthly period anchored to the
 *    service cycle day (Asia/Ho_Chi_Minh), warning at >=80% of tier
 *    quota; at >=100% it throttles to 1 Mbps on the node when agent
 *    egress shaping (tc HTB/IFB or nft, flag-gated) reports applied,
 *    otherwise stops the container (reactive fallback, caps overage to
 *    at most one sampling interval). Agent-side accounting is merged
 *    in when the node reports it, so panel outages lose no bytes.
 *    Throttle auto-restores when a new period starts. No auto-ban:
 *    every action files an abuse report + customer-visible event;
 *  - flags sustained egress rate above the tier cap (2 consecutive
 *    breaching intervals => stop + report), bounding a flooder to ~2 min;
 *  - feeds CPU samples (as % of tier cap) to the mining evaluator over a
 *    rolling 45-minute window and files a `mining` abuse report;
 *  - tracks Docker RestartCount deltas into the crash-loop evaluator and
 *    holds (stops) crash-looping containers with a report.
 * Reports land in the existing abuse_reports queue (created_by NULL =
 * system) deduplicated per service+kind per 24h; service_events mirror
 * every action so the customer sees why their bot stopped.
 */

export interface CodeUsageSample {
  state: string;
  cpuPercent: number;
  netRxBytes: number;
  netTxBytes: number;
  restartCount?: number;
  /** Bughunt8: false when the stats read failed and counters/CPU are
   *  placeholder zeros (Hunt72). Such a sample must never be metered:
   *  recording last_tx_counter=0 makes the next real counter count
   *  the whole period again (double-count -> wrongful stop), and a
   *  0% CPU row poisons the mining window. */
  statsAvailable?: boolean;
}

export interface CodeAbuseDeps {
  inspect?: (node: InfraNode, containerId: string) => Promise<CodeUsageSample>;
  stop?: (node: InfraNode, containerId: string) => Promise<void>;
  /** Agent egress report/throttle transport. Defaults to the real agent
   *  API only when no deps are injected at all, so unit tests that mock
   *  inspect/stop never touch the network. */
  egressReport?: (node: InfraNode, containerId: string) => Promise<AgentEgressReport | null>;
  egressThrottle?: (
    node: InfraNode,
    containerId: string,
    action: { mbps: number } | { action: 'restore' },
  ) => Promise<AgentEgressReport | null>;
}

export interface CodeAbuseSummary {
  sampled: number;
  egressWarned: number;
  egressStopped: number;
  egressThrottled: number;
  egressRestored: number;
  rateStopped: number;
  miningFlagged: number;
  crashHeld: number;
  idle: number;
  errors: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/* Round9: this ran full DDL + PRAGMA + 11 column checks on every
   call, including every code-panel egress-usage poll. Same per-DB
   ready guard as ensurePublishSchema/ensureSleepSchema. */
const codeAbuseSchemaReadyFor = new WeakSet<object>();
export function ensureCodeAbuseSchema(db = database()) {
  if (codeAbuseSchemaReadyFor.has(db)) return;
  db.run(`CREATE TABLE IF NOT EXISTS code_usage_state (
    service_id TEXT PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,
    period_key TEXT NOT NULL,
    tx_bytes_period INTEGER NOT NULL DEFAULT 0,
    last_tx_counter INTEGER,
    last_rx_counter INTEGER,
    last_sample_at INTEGER,
    last_restart_count INTEGER,
    crash_timestamps TEXT NOT NULL DEFAULT '[]',
    rate_breaches INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS code_cpu_samples (
    service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
    at INTEGER NOT NULL,
    cpu_pct_of_cap REAL NOT NULL
  )`);
  db.run('CREATE INDEX IF NOT EXISTS code_cpu_samples_idx ON code_cpu_samples(service_id, at)');
  // Egress shaping/accounting columns (agent report mirror for the UI).
  const cols = db.query<{ name: string }, []>('PRAGMA table_info(code_usage_state)')
    .all().map((r) => r.name);
  const add = (name: string, ddl: string) => {
    if (!cols.includes(name)) db.run(`ALTER TABLE code_usage_state ADD COLUMN ${name} ${ddl}`);
  };
  add('rx_bytes_period', 'INTEGER NOT NULL DEFAULT 0');
  add('period_start', 'INTEGER');
  add('period_end', 'INTEGER');
  add('anchor_day', 'INTEGER');
  add('quota_gb', 'INTEGER');
  add('egress_mbps', 'INTEGER');
  add('throttled_mbps', 'INTEGER');
  add('shaping_applied', 'INTEGER NOT NULL DEFAULT 0');
  add('shaping_method', 'TEXT');
  add('shaping_reason', 'TEXT');
  add('accounting_source', "TEXT NOT NULL DEFAULT 'sampler'");
  codeAbuseSchemaReadyFor.add(db);
}

/** Monthly egress period anchored to the service cycle day, in Vietnam
 *  time. Identical to agent/agent.ts egressPeriodFor — keep in sync.
 *  Key is the period start date, e.g. "2026-12-15". */
export function egressPeriodFor(now: number, anchorDay: number): { key: string; start: number; end: number } {
  const anchor = Math.min(28, Math.max(1, Math.floor(anchorDay) || 1));
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(now));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  let year = get('year');
  let month = get('month');
  if (get('day') < anchor) {
    month -= 1;
    if (month < 1) { month = 12; year -= 1; }
  }
  const start = Date.UTC(year, month - 1, anchor) - 7 * 3_600_000;
  const endMonth = month === 12 ? 1 : month + 1;
  const endYear = month === 12 ? year + 1 : year;
  const end = Date.UTC(endYear, endMonth - 1, anchor) - 7 * 3_600_000;
  const key = `${year}-${String(month).padStart(2, '0')}-${String(anchor).padStart(2, '0')}`;
  return { key, start, end };
}

/** @deprecated calendar-month key; periods are cycle-anchored now. */
export function egressPeriodKey(now: number): string {
  return egressPeriodFor(now, 1).key.slice(0, 7);
}

export type EgressPolicyAction = 'ok' | 'warn' | 'throttle' | 'stop' | 'restore';

/** Quota policy transitions. At >=100%: throttle to the 1 Mbps floor
 *  when node shaping is really applied, else stop (reactive fallback).
 *  A throttled service back under quota (new period) restores. */
export function decideEgressPolicy(input: {
  verdict: 'ok' | 'warn' | 'exceeded';
  shapingApplied: boolean;
  throttledMbps: number | null;
}): EgressPolicyAction {
  if (input.verdict === 'exceeded') {
    if (input.throttledMbps !== null && input.shapingApplied) return 'throttle';
    return input.shapingApplied ? 'throttle' : 'stop';
  }
  if (input.throttledMbps !== null) return 'restore';
  return input.verdict === 'warn' ? 'warn' : 'ok';
}

export const EGRESS_THROTTLE_FLOOR_MBPS = 1;

function flagReport(
  db: ReturnType<typeof database>,
  input: {
    serviceId: string;
    accountId: number;
    kind: string;
    category: 'mining' | 'resource_abuse';
    severity: 'low' | 'medium' | 'high';
    summary: string;
    actioned: boolean;
    actionTaken?: string;
    now: number;
  },
): boolean {
  const marker = `[code-abuse:${input.kind}]`;
  const recent = db.query<{ id: string }, [string, string, number]>(
    `SELECT id FROM abuse_reports WHERE service_id = ? AND summary LIKE ? AND created_at > ? LIMIT 1`,
  ).get(input.serviceId, `%${marker}%`, input.now - DAY_MS);
  if (recent) return false;
  db.query(`INSERT INTO abuse_reports
    (id, service_id, account_id, category, severity, summary, status, action_taken,
     resolution_note, created_by_admin_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', NULL, ?, ?)`)
    .run(
      randomUUID(), input.serviceId, input.accountId, input.category, input.severity,
      `${marker} ${input.summary}`.slice(0, 1000),
      input.actioned ? 'actioned' : 'pending',
      input.actioned ? (input.actionTaken ?? 'Tự động dừng container (hệ thống giám sát code/tool)') : '',
      input.now, input.now,
    );
  try {
    db.query(`INSERT INTO service_events
      (service_id, actor_account_id, event_type, from_status, to_status, note, created_at)
      VALUES (?, NULL, 'status', 'active', 'active', ?, ?)`)
      .run(input.serviceId, input.summary.slice(0, 500), input.now);
  } catch { /* event log best-effort */ }
  return true;
}

interface CodeServiceRow {
  id: string;
  account_id: number;
  docker_container_id: string;
  infra_node_id: string;
  provision_config: string | null;
  created_at: number;
  activated_at: number | null;
}

export async function runCodeAbuseSweep(
  now = Date.now(),
  deps: CodeAbuseDeps = {},
): Promise<CodeAbuseSummary> {
  const db = database();
  ensureCodeAbuseSchema(db);
  const summary: CodeAbuseSummary = {
    sampled: 0, egressWarned: 0, egressStopped: 0, egressThrottled: 0,
    egressRestored: 0, rateStopped: 0, miningFlagged: 0, crashHeld: 0,
    idle: 0, errors: 0,
  };
  /* Bughunt8: purge retained secrets/usage of terminated code services.
     assertEnvWritable already refuses NEW tokens on a terminated
     service as a retention risk, but the old token rows (and usage
     state) lived forever unless the service row itself was deleted. */
  try {
    db.run(`DELETE FROM service_code_env WHERE service_id IN
      (SELECT id FROM services WHERE panel_type = 'code' AND status = 'terminated')`);
    db.run(`DELETE FROM code_usage_state WHERE service_id IN
      (SELECT id FROM services WHERE panel_type = 'code' AND status = 'terminated')`);
    db.run(`DELETE FROM code_cpu_samples WHERE service_id IN
      (SELECT id FROM services WHERE panel_type = 'code' AND status IN ('terminated', 'suspended'))`);
  } catch { /* tables may not exist on a fresh DB; schema ensured above */ }
  /* Bughunt8: rotate the 500-service window by oldest sample first.
     A bare LIMIT 500 returned the same set every minute, so service
     501+ was never metered at all (permanent quota bypass). */
  const services = db.query<CodeServiceRow, []>(`
    SELECT s.id, s.account_id, s.docker_container_id, s.infra_node_id, cp.provision_config, s.created_at, s.activated_at
    FROM services s
    JOIN orders o ON o.id = s.order_id
    LEFT JOIN catalog_products cp ON cp.id = o.product_id
    LEFT JOIN code_usage_state u ON u.service_id = s.id
    WHERE s.panel_type = 'code' AND s.status = 'active'
      AND s.docker_container_id IS NOT NULL AND s.infra_node_id IS NOT NULL
    ORDER BY COALESCE(u.last_sample_at, 0) ASC
    LIMIT 500
  `).all();
  // L11: refresh `now` per service on live sweeps (a long sequential
  // sweep must not meter everything at the start timestamp); fake-now
  // test sweeps keep their fixed clock.
  const liveClock = Math.abs(Date.now() - now) < 5 * 60_000;
  const inspect = deps.inspect ?? inspectContainerCore;
  const stop = deps.stop ?? ((node: InfraNode, id: string) => runContainerCorePower(node, id, 'stop'));
  const useAgentEgress = deps.egressReport !== undefined || deps.egressThrottle !== undefined
    || (deps.inspect === undefined && deps.stop === undefined);
  const egressReport = deps.egressReport
    ?? (useAgentEgress
      ? async (node: InfraNode, id: string) => node.driver === 'mica-agent'
        ? getAgentEgress(node, id).catch(() => null)
        : null
      : async () => null);
  const egressThrottle = deps.egressThrottle
    ?? (useAgentEgress
      ? async (node: InfraNode, id: string, action: { mbps: number } | { action: 'restore' }) =>
        node.driver === 'mica-agent'
          ? setAgentEgressThrottle(node, id, action).catch(() => null)
          : null
      : async () => null);

  /* Bounded concurrency (same head-of-line concern as the sleep
     tick): each sample awaits inspect + egress report against a
     node (30s timeouts); sequentially, a few dead nodes stretch
     the 60s sweep past its interval and the tail of the 500-row
     window is metered late or never. Per-service state is
     independent, so a pool of 4 preserves semantics. */
  const processOne = async (svc: CodeServiceRow, now: number): Promise<void> => {
    try {
      const node = getInfraNodeWithToken(svc.infra_node_id);
      if (!node) {
        /* Bughunt8: a deleted node silently unmonitored the service
           while the scheduler heartbeat stayed ok. Count it. */
        summary.errors++;
        log.warn('code-abuse.node_missing', { serviceId: svc.id, nodeId: svc.infra_node_id });
        return;
      }
      let tierId: string | undefined;
      try {
        tierId = (JSON.parse(svc.provision_config ?? '{}') as { codeTier?: string }).codeTier;
      } catch { /* fall back to standard tier */ }
      /* Bughunt8: an unresolvable tier enforces the most restrictive
         (Free) limits, never Standard fail-open. */
      const tier = codeTierStrict(tierId) ?? FREE_CODE_TIER;
      const rawSample = await inspect(node, svc.docker_container_id);
      /* Bughunt8: sanitize daemon/agent numbers — NaN/negative counters
         used to flow into metering and evaluate as verdict 'ok'. */
      const sane = (v: number) => (Number.isFinite(v) && v >= 0 ? v : 0);
      const sample: CodeUsageSample = {
        ...rawSample,
        cpuPercent: sane(rawSample.cpuPercent),
        netRxBytes: sane(rawSample.netRxBytes),
        netTxBytes: sane(rawSample.netTxBytes),
        restartCount: rawSample.restartCount === undefined ? undefined : sane(rawSample.restartCount),
        statsAvailable: rawSample.statsAvailable !== false
          && [rawSample.cpuPercent, rawSample.netRxBytes, rawSample.netTxBytes].every((v) => Number.isFinite(v) && v >= 0),
      };
      const statsOk = sample.statsAvailable !== false;
      summary.sampled++;

      /* Bughunt8: anchor on created_at everywhere. Provisioning sends the
         agent its anchor before activated_at exists (so the agent anchors
         on the order day); anchoring the panel on activated_at made the
         period keys diverge forever and silently killed agent merging. */
      const anchorDay = egressCycleAnchorDayFor(svc.created_at);
      const period = egressPeriodFor(now, anchorDay);
      const periodKey = period.key;

      const prev = db.query<{
        period_key: string; tx_bytes_period: number; rx_bytes_period: number;
        last_tx_counter: number | null; last_rx_counter: number | null;
        last_sample_at: number | null; last_restart_count: number | null;
        crash_timestamps: string; rate_breaches: number;
        throttled_mbps: number | null; shaping_applied: number;
        shaping_method: string | null; shaping_reason: string | null;
      }, [string]>('SELECT * FROM code_usage_state WHERE service_id = ?').get(svc.id);

      const samePeriod = prev?.period_key === periodKey;
      let txPeriod = samePeriod ? prev.tx_bytes_period : 0;
      let rxPeriod = samePeriod ? (prev.rx_bytes_period ?? 0) : 0;
      let txDelta = 0;
      let rxDelta = 0;
      if (!statsOk) {
        /* Bughunt8: placeholder-zero sample — keep the previous counters
           and period totals untouched (see CodeUsageSample). */
        txDelta = 0;
        rxDelta = 0;
      } else if (!prev) {
        /* Bughunt8: first sample of a freshly activated service counts
           the counter so far — flooding between container start and
           the first sweep used to be free. An old service first seen
           by a newly deployed sampler keeps the baseline behaviour. */
        const bornAt = svc.activated_at ?? svc.created_at;
        if (now - bornAt <= 10 * 60_000) {
          txDelta = sample.netTxBytes;
          rxDelta = sample.netRxBytes;
          txPeriod += txDelta;
          rxPeriod += rxDelta;
        }
      } else if (prev.last_tx_counter !== null) {
        // Round5: counter reset (restart/recreate between sweeps) made
        // the interval's traffic invisible on the panel sampler —
        // flood 50s, restart, repeat and quota/rate never saw it
        // (docker-direct nodes have no agent meter to merge). Mirror
        // the agent F6 rule: charge at least elapsed x effective rate
        // (elapsed capped 5 min), never just the new counter. Deltas
        // also cap at 1 TiB/sample like the agent sanity bound.
        const elapsedMs = prev.last_sample_at ? Math.min(now - prev.last_sample_at, 5 * 60_000) : 0;
        const resetMinimum = elapsedMs > 0
          ? Math.ceil((elapsedMs / 1000) * (((prev.throttled_mbps ?? tier.egressMbps) * 1_000_000) / 8))
          : 0;
        const delta = (current: number, previous: number | null) => {
          if (previous === null) return Math.min(current, 1024 ** 4);
          return current >= previous
            ? Math.min(current - previous, 1024 ** 4)
            : Math.min(Math.max(current, resetMinimum), 1024 ** 4);
        };
        txDelta = delta(sample.netTxBytes, prev.last_tx_counter);
        rxDelta = delta(sample.netRxBytes, prev.last_rx_counter);
        if (!samePeriod && prev.last_sample_at && prev.last_sample_at < period.start && now > period.start) {
          // L11: the delta spans the period boundary — only the share
          // after period.start belongs to the new period (prorated by
          // time), instead of dumping the whole gap into it.
          const fraction = Math.min(1, (now - period.start) / Math.max(1, now - prev.last_sample_at));
          txDelta = Math.floor(txDelta * fraction);
          rxDelta = Math.floor(rxDelta * fraction);
        }
        txPeriod += txDelta;
        rxPeriod += rxDelta;
      }
      const intervalMs = prev?.last_sample_at ? now - prev.last_sample_at : 0;

      /* Agent-side accounting/shaping report (mica-agent nodes). The node
       * accumulates even while the panel is down, so its total wins when
       * it is ahead for the same period; the sampler total wins otherwise
       * (e.g. agent state reset). Shaping status mirrors into the DB for
       * the customer usage UI + audit. */
      let agentReport: AgentEgressReport | null = null;
      try {
        agentReport = await egressReport(node, svc.docker_container_id);
      } catch { agentReport = null; }
      let accountingSource: 'agent' | 'sampler' = 'sampler';
      if (agentReport && agentReport.periodKey === periodKey) {
        if (agentReport.txBytesPeriod > txPeriod) {
          txPeriod = agentReport.txBytesPeriod;
          accountingSource = 'agent';
        }
        if (agentReport.rxBytesPeriod > rxPeriod) rxPeriod = agentReport.rxBytesPeriod;
      }
      let shapingApplied = agentReport?.shaping.applied ?? (prev?.shaping_applied === 1);
      let shapingMethod = agentReport?.shaping.method ?? prev?.shaping_method ?? null;
      let shapingReason = agentReport?.shaping.reason ?? prev?.shaping_reason ?? null;
      let throttledMbps: number | null = samePeriod
        ? (agentReport?.throttledMbps ?? prev?.throttled_mbps ?? null)
        : (agentReport?.throttledMbps ?? null);
      if (!samePeriod && prev?.throttled_mbps !== null && prev?.throttled_mbps !== undefined
        && agentReport?.throttledMbps === null) {
        // Agent already rolled the period and cleared its throttle.
        throttledMbps = null;
      }

      if (isCodeIdle({
        lastEventAt: txDelta + rxDelta > 0 ? now : (prev?.last_sample_at ?? null),
        netDeltaBytes: txDelta + rxDelta,
        idleMinutes: 15,
        now,
      }) && intervalMs >= 15 * 60_000) summary.idle++;

      /* Crash-loop: RestartCount deltas become crash timestamps. */
      let crashes: number[] = [];
      try { crashes = JSON.parse(prev?.crash_timestamps ?? '[]') as number[]; } catch { crashes = []; }
      const restartCount = sample.restartCount ?? 0;
      if (prev?.last_restart_count !== null && prev?.last_restart_count !== undefined
        && restartCount > prev.last_restart_count) {
        const fresh = Math.min(restartCount - prev.last_restart_count, 20);
        for (let i = 0; i < fresh; i++) crashes.push(now);
      }
      crashes = crashes.filter((t) => now - t <= 10 * 60_000).slice(-50);
      const crashVerdict = evaluateCrashLoop(crashes, now);

      /* CPU samples for mining detection (only while running). */
      if (sample.state === 'running' && statsOk) {
        const pctOfCap = tier.cpuPercent > 0
          ? Math.min(400, (sample.cpuPercent / tier.cpuPercent) * 100)
          : 0;
        db.query('INSERT INTO code_cpu_samples (service_id, at, cpu_pct_of_cap) VALUES (?, ?, ?)')
          .run(svc.id, now, pctOfCap);
      }
      // Round5: retain/query 2h so the duty-cycle mining window
      // (>=90 min) has samples; 1 row/min/service is trivial.
      db.query('DELETE FROM code_cpu_samples WHERE service_id = ? AND at < ?')
        .run(svc.id, now - 150 * 60_000);
      const cpuSamples = db.query<{ at: number; cpu_pct_of_cap: number }, [string, number]>(
        'SELECT at, cpu_pct_of_cap FROM code_cpu_samples WHERE service_id = ? AND at >= ? ORDER BY at',
      ).all(svc.id, now - 125 * 60_000)
        .map((r) => ({ at: r.at, cpuPercentOfCap: r.cpu_pct_of_cap }));
      const mining = evaluateSustainedCpu(cpuSamples);

      /* Egress quota + rate. */
      const egress = evaluateEgressUsage({ txBytesThisPeriod: txPeriod, tier });
      // Round5: ingress counts for the rate cap too — quota is TX
      // (sold egress), but an unshaped download flood saturates the
      // node link exactly like an upload flood.
      const rateBytesPerSec = intervalMs >= 30_000
        ? Math.max(txDelta, rxDelta) / (intervalMs / 1000) : 0;
      const rateCapBytesPerSec = (tier.egressMbps * 1_000_000) / 8;
      const rateBreach = statsOk && rateBytesPerSec > rateCapBytesPerSec * 1.25;
      /* Bughunt8: score instead of consecutive-count. Breach +2, clean
         interval -1, stop at >=4: two consecutive breaches still stop,
         but flood/rest/flood alternation no longer resets forever.
         A long sampling gap expires stale evidence. */
      const prevBreaches = intervalMs > 5 * 60_000 ? 0 : (prev?.rate_breaches ?? 0);
      let rateBreaches = !statsOk ? prevBreaches
        : rateBreach ? prevBreaches + 2 : Math.max(0, prevBreaches - 1);

      const policy = decideEgressPolicy({
        verdict: egress.verdict, shapingApplied, throttledMbps,
      });

      /* Restore after period rollover (throttle was for the old period). */
      if (policy === 'restore' && sample.state === 'running') {
        const restored = await egressThrottle(node, svc.docker_container_id, { action: 'restore' })
          .catch(() => null);
        if (restored) {
          shapingApplied = restored.shaping.applied;
          shapingMethod = restored.shaping.method;
          shapingReason = restored.shaping.reason;
          throttledMbps = null;
          summary.egressRestored++;
        }
        // L11: a failed restore keeps throttledMbps so the next sweep
        // retries instead of believing the cap is gone.
        if (restored) flagReport(db, {
          serviceId: svc.id, accountId: svc.account_id, kind: 'egress-restored',
          category: 'resource_abuse', severity: 'low',
          summary: `Kỳ egress mới đã bắt đầu (gói ${tier.name}) — hệ thống đã khôi phục tốc độ egress ${tier.egressMbps} Mbps.`,
          actioned: true,
          actionTaken: 'Khôi phục tốc độ egress đầu kỳ mới (hệ thống giám sát code/tool)',
          now,
        });
      }

      let mustStop: { kind: string; summary: string; counter: 'egressStopped' | 'rateStopped' | 'crashHeld' } | null = null;
      let throttledNow = false;
      if (policy === 'throttle' && sample.state === 'running'
        && throttledMbps !== EGRESS_THROTTLE_FLOOR_MBPS) {
        // Quota exceeded but node shaping works: cap to the floor instead
        // of stopping the bot. If the push reports not-applied (flag
        // turned off, tools vanished), fall through to the stop below.
        const pushed = await egressThrottle(node, svc.docker_container_id, { mbps: EGRESS_THROTTLE_FLOOR_MBPS })
          .catch(() => null);
        if (pushed?.shaping.applied) {
          throttledNow = true;
          throttledMbps = EGRESS_THROTTLE_FLOOR_MBPS;
          shapingApplied = true;
          shapingMethod = pushed.shaping.method;
          shapingReason = pushed.shaping.reason;
          summary.egressThrottled++;
          flagReport(db, {
            serviceId: svc.id, accountId: svc.account_id, kind: 'egress-throttled',
            category: 'resource_abuse', severity: 'medium',
            summary: `Đã dùng ${egress.usedGb}/${egress.quotaGb} GB egress kỳ này (gói ${tier.name}) — hệ thống đã bóp tốc độ egress xuống ${EGRESS_THROTTLE_FLOOR_MBPS} Mbps tới kỳ sau thay vì dừng container; nâng gói hoặc chờ kỳ mới để khôi phục ${tier.egressMbps} Mbps.`,
            actioned: true,
            actionTaken: `Bóp egress xuống ${EGRESS_THROTTLE_FLOOR_MBPS} Mbps tới kỳ sau (hệ thống giám sát code/tool)`,
            now,
          });
        } else if (pushed) {
          shapingApplied = false;
          shapingMethod = pushed.shaping.method;
          shapingReason = pushed.shaping.reason;
        }
      }
      if (egress.verdict === 'exceeded' && !throttledNow
        && !(policy === 'throttle' && throttledMbps === EGRESS_THROTTLE_FLOOR_MBPS && shapingApplied)) {
        mustStop = {
          kind: 'egress-exceeded', counter: 'egressStopped',
          summary: `Đã dùng ${egress.usedGb}/${egress.quotaGb} GB egress kỳ này (gói ${tier.name}) — hệ thống đã dừng container để bảo vệ node; liên hệ hỗ trợ hoặc chờ kỳ sau.`,
        };
      } else if (rateBreaches >= 4) {
        // Sustained rate above cap despite shaping (or without it): the
        // reactive stop stays as the bound against a flooder.
        mustStop = {
          kind: 'egress-rate', counter: 'rateStopped',
          summary: `Lưu lượng mạng (gửi hoặc tải vào) vượt trần tốc độ gói ${tier.name} (${tier.egressMbps} Mbps) liên tục — hệ thống đã dừng container; kiểm tra code có vòng lặp gửi/tải dữ liệu không.`,
        };
      } else if (crashVerdict.hold) {
        mustStop = {
          kind: 'crash-loop', counter: 'crashHeld',
          summary: `Container crash ${crashVerdict.crashesInWindow} lần trong 10 phút — hệ thống giữ ở trạng thái dừng; kiểm tra log/token rồi khởi động lại thủ công.`,
        };
      }

      /* Bughunt8: persist metering BEFORE enforcing. Previously the
         upsert ran after stop/report, so a stop failure (or crash)
         discarded the sample: the flood that triggered the stop was
         never metered and the customer got that quota back. Evidence
         (crashes/rate score) is cleared only after the stop+report
         actually happened — a sample taken while the container was
         'restarting'/'exited' used to erase it silently. */
      const persistState = () => {
        db.query(`INSERT INTO code_usage_state
          (service_id, period_key, tx_bytes_period, rx_bytes_period, last_tx_counter, last_rx_counter,
           last_sample_at, last_restart_count, crash_timestamps, rate_breaches, updated_at,
           period_start, period_end, anchor_day, quota_gb, egress_mbps, throttled_mbps,
           shaping_applied, shaping_method, shaping_reason, accounting_source)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(service_id) DO UPDATE SET
            period_key = excluded.period_key,
            tx_bytes_period = excluded.tx_bytes_period,
            rx_bytes_period = excluded.rx_bytes_period,
            last_tx_counter = excluded.last_tx_counter,
            last_rx_counter = excluded.last_rx_counter,
            last_sample_at = excluded.last_sample_at,
            last_restart_count = excluded.last_restart_count,
            crash_timestamps = excluded.crash_timestamps,
            rate_breaches = excluded.rate_breaches,
            updated_at = excluded.updated_at,
            period_start = excluded.period_start,
            period_end = excluded.period_end,
            anchor_day = excluded.anchor_day,
            quota_gb = excluded.quota_gb,
            egress_mbps = excluded.egress_mbps,
            throttled_mbps = excluded.throttled_mbps,
            shaping_applied = excluded.shaping_applied,
            shaping_method = excluded.shaping_method,
            shaping_reason = excluded.shaping_reason,
            accounting_source = excluded.accounting_source`)
          .run(
            svc.id, periodKey, txPeriod, rxPeriod,
            statsOk ? sample.netTxBytes : (prev?.last_tx_counter ?? null),
            statsOk ? sample.netRxBytes : (prev?.last_rx_counter ?? null),
            now, restartCount, JSON.stringify(crashes), rateBreaches, now,
            period.start, period.end, anchorDay, tier.egressQuotaGbPerMonth,
            tier.egressMbps, throttledMbps, shapingApplied ? 1 : 0,
            shapingMethod, shapingReason, accountingSource,
          );
      };
      persistState();

      if (mustStop && sample.state === 'running') {
        try {
          await stop(node, svc.docker_container_id);
          summary[mustStop.counter]++;
          flagReport(db, {
            serviceId: svc.id, accountId: svc.account_id, kind: mustStop.kind,
            category: 'resource_abuse', severity: 'high',
            summary: mustStop.summary, actioned: true, now,
          });
          if (mustStop.kind === 'crash-loop') crashes = [];
          if (mustStop.kind === 'egress-rate') rateBreaches = 0;
          persistState();
        } catch (error) {
          /* Stop failed: metering is already persisted, evidence stays
             for the next sweep, and the failure is counted — not a
             silent retry loop with no trace. */
          summary.errors++;
          log.warn('code-abuse.stop_failed', { serviceId: svc.id, kind: mustStop.kind, err: error });
          flagReport(db, {
            serviceId: svc.id, accountId: svc.account_id, kind: `${mustStop.kind}-stop-failed`,
            category: 'resource_abuse', severity: 'high',
            summary: `Hệ thống không dừng được container (${mustStop.kind}) — cần admin kiểm tra node. ${mustStop.summary}`,
            actioned: false, now,
          });
        }
      } else if (mustStop) {
        /* Not running (crash-looping 'restarting', already exited):
           still file the report and clear the evidence it covers. */
        flagReport(db, {
          serviceId: svc.id, accountId: svc.account_id, kind: mustStop.kind,
          category: 'resource_abuse', severity: 'high',
          summary: mustStop.summary, actioned: true, now,
        });
        if (mustStop.kind === 'crash-loop') { crashes = []; summary.crashHeld++; }
        if (mustStop.kind === 'egress-rate') rateBreaches = 0;
        persistState();
      } else if (egress.verdict === 'warn') {
        if (flagReport(db, {
          serviceId: svc.id, accountId: svc.account_id, kind: 'egress-warn',
          category: 'resource_abuse', severity: 'low',
          summary: `Đã dùng ${egress.percent}% quota egress kỳ này (${egress.usedGb}/${egress.quotaGb} GB, gói ${tier.name}). Vượt 100% hệ thống sẽ bóp tốc độ egress xuống ${EGRESS_THROTTLE_FLOOR_MBPS} Mbps (hoặc dừng container nếu node chưa bật shaping) tới kỳ sau.`,
          actioned: false, now,
        })) summary.egressWarned++;
      }
      if (mining.flagged) {
        if (flagReport(db, {
          serviceId: svc.id, accountId: svc.account_id, kind: 'mining-suspect',
          category: 'mining', severity: 'high',
          summary: mining.reason, actioned: false, now,
        })) summary.miningFlagged++;
      }

    } catch (error) {
      summary.errors++;
      log.warn('code-abuse.sweep_failed', { serviceId: svc.id, err: error });
    }
  };
  const queue = [...services];
  await Promise.all(Array.from(
    { length: Math.min(4, queue.length) },
    async () => {
      for (;;) {
        const svc = queue.shift();
        if (!svc) return;
        await processOne(svc, liveClock ? Date.now() : now);
      }
    },
  ));
  return summary;
}

export interface CodeEgressUsage {
  serviceId: string;
  tierId: string;
  tierName: string;
  egressMbps: number;
  quotaGb: number;
  quotaBytes: number;
  txBytesPeriod: number;
  rxBytesPeriod: number;
  usedGb: number;
  percent: number;
  verdict: 'ok' | 'warn' | 'exceeded';
  periodKey: string;
  periodStart: number;
  periodEnd: number;
  anchorDay: number;
  throttledMbps: number | null;
  shaping: { applied: boolean; method: string | null; reason: string | null };
  accountingSource: string;
  updatedAt: number | null;
}

/** Customer-facing egress usage for the code panel + usage API.
 *  Ownership enforced exactly like the env API (owner, or staff/admin
 *  read bit passed in as isAdmin). Reads the sampler/agent mirror row;
 *  a service with no samples yet reports a zeroed current period. */
export function getCodeEgressUsage(
  serviceId: string,
  accountId: number,
  isAdmin = false,
  now = Date.now(),
): CodeEgressUsage {
  assertCodeServiceAccess(serviceId, accountId, isAdmin);
  const db = database();
  ensureCodeAbuseSchema(db);
  const svc = db.query<{
    provision_config: string | null; created_at: number; activated_at: number | null;
  }, [string]>(`
    SELECT cp.provision_config, s.created_at, s.activated_at
    FROM services s
    JOIN orders o ON o.id = s.order_id
    LEFT JOIN catalog_products cp ON cp.id = o.product_id
    WHERE s.id = ?
  `).get(serviceId);
  let tierId: string | undefined;
  try {
    tierId = (JSON.parse(svc?.provision_config ?? '{}') as { codeTier?: string }).codeTier;
  } catch { /* standard tier fallback */ }
  const tier = codeTierStrict(tierId) ?? FREE_CODE_TIER;
  const anchorDay = egressCycleAnchorDayFor(svc?.created_at ?? now);
  const period = egressPeriodFor(now, anchorDay);
  const row = db.query<{
    period_key: string; tx_bytes_period: number; rx_bytes_period: number;
    throttled_mbps: number | null; shaping_applied: number;
    shaping_method: string | null; shaping_reason: string | null;
    accounting_source: string; updated_at: number;
  }, [string]>('SELECT * FROM code_usage_state WHERE service_id = ?').get(serviceId);
  const current = row?.period_key === period.key ? row : null;
  const txBytesPeriod = current?.tx_bytes_period ?? 0;
  const evaluated = evaluateEgressUsage({ txBytesThisPeriod: txBytesPeriod, tier });
  return {
    serviceId,
    tierId: tier.id,
    tierName: tier.name,
    egressMbps: tier.egressMbps,
    quotaGb: tier.egressQuotaGbPerMonth,
    quotaBytes: tier.egressQuotaGbPerMonth * 1024 ** 3,
    txBytesPeriod,
    rxBytesPeriod: current?.rx_bytes_period ?? 0,
    usedGb: evaluated.usedGb,
    percent: evaluated.percent,
    verdict: evaluated.verdict,
    periodKey: period.key,
    periodStart: period.start,
    periodEnd: period.end,
    anchorDay,
    throttledMbps: current?.throttled_mbps ?? null,
    shaping: {
      applied: current?.shaping_applied === 1,
      method: current?.shaping_method ?? null,
      reason: current?.shaping_reason ?? null,
    },
    accountingSource: current?.accounting_source ?? 'sampler',
    updatedAt: current?.updated_at ?? null,
  };
}



/** Bughunt8: egress hold for panel power. Exceeding the period quota
 *  used to only stop the container once; the customer pressed start
 *  and flooded until the next sweep, repeatably. While the current
 *  period is at/over quota (and not throttled-with-shaping, which is
 *  the sanctioned degraded mode), start/restart is refused. The hold
 *  lifts by itself next period or on upgrade (quota read live). */
export function codeEgressPowerHold(serviceId: string, now = Date.now()): string | null {
  let confirmedCode = false;
  try {
    const db = database();
    const svc = db.query<{ panel_type: string; provision_config: string | null; created_at: number }, [string]>(`
      SELECT s.panel_type, cp.provision_config, s.created_at
      FROM services s
      JOIN orders o ON o.id = s.order_id
      LEFT JOIN catalog_products cp ON cp.id = o.product_id
      WHERE s.id = ?
    `).get(serviceId);
    if (!svc || svc.panel_type !== 'code') return null;
    confirmedCode = true;
    let tierId: string | undefined;
    try {
      tierId = (JSON.parse(svc.provision_config ?? '{}') as { codeTier?: string }).codeTier;
    } catch { /* strict fallback below */ }
    const tier = codeTierStrict(tierId) ?? FREE_CODE_TIER;
    const period = egressPeriodFor(now, egressCycleAnchorDayFor(svc.created_at));
    ensureCodeAbuseSchema(db);
    const row = db.query<{
      period_key: string; tx_bytes_period: number;
      throttled_mbps: number | null; shaping_applied: number;
    }, [string]>('SELECT * FROM code_usage_state WHERE service_id = ?').get(serviceId);
    if (!row || row.period_key !== period.key) return null;
    if (row.throttled_mbps !== null && row.shaping_applied === 1) return null;
    const quotaBytes = tier.egressQuotaGbPerMonth * 1024 ** 3;
    if (row.tx_bytes_period < quotaBytes) return null;
    return `Đã dùng hết quota egress kỳ này (${tier.egressQuotaGbPerMonth} GB, gói ${tier.name}). Container được khởi động lại khi sang kỳ mới hoặc nâng gói.`;
  } catch {
    /* Round11 fail-closed: once the service is known to be a code
       service, a DB failure reading its usage must not wave an
       over-quota container back on. Unknown/non-code stays null so
       game power is never blocked by this guard. */
    return confirmedCode
      ? 'Chưa kiểm tra được quota egress lúc này; thử khởi động lại sau ít phút.'
      : null;
  }
}

let codeAbuseScheduler: ReturnType<typeof setInterval> | undefined;

export function startCodeAbuseScheduler() {
  if (codeAbuseScheduler) return;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    recordHeartbeat('code-abuse', 60_000);
    const abuseStarted = performance.now();
    try {
      const s = await runCodeAbuseSweep();
      recordSchedulerRun('code-abuse', s.errors > 0 ? 'error' : 'ok', (performance.now() - abuseStarted) / 1000);
      if (s.egressStopped || s.egressThrottled || s.egressRestored || s.rateStopped || s.crashHeld || s.miningFlagged || s.egressWarned) {
        log.info('code-abuse.sweep', { sampled: s.sampled, egressWarned: s.egressWarned, egressStopped: s.egressStopped, egressThrottled: s.egressThrottled, egressRestored: s.egressRestored, rateStopped: s.rateStopped, crashHeld: s.crashHeld, miningFlagged: s.miningFlagged });
      }
    } catch (error) {
      recordHeartbeatError('code-abuse', 60_000);
      recordSchedulerRun('code-abuse', 'error', (performance.now() - abuseStarted) / 1000);
      log.error('code-abuse.scheduler_failed', { err: error });
    } finally {
      running = false;
    }
  };
  void run();
  codeAbuseScheduler = setInterval(() => void run(), 60_000);
  log.info('code-abuse.scheduler_started');
}
