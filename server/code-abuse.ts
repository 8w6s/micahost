import { randomUUID } from 'node:crypto';
import { database } from './accounts';
import {
  codeTier,
  evaluateCrashLoop,
  evaluateEgressUsage,
  evaluateSustainedCpu,
  isCodeIdle,
} from './code-hosting';
import { inspectContainerCore, runContainerCorePower } from './mica-agent';
import type { InfraNode } from './shop';
import { recordHeartbeat, recordHeartbeatError } from './heartbeat';
import { createLogger } from './logger';
import { recordSchedulerRun } from './metrics';

const log = createLogger({ component: 'code-abuse' });

/**
 * H2: wire the code-hosting evaluators into a real sampler/enforcer.
 *
 * Every minute the scheduler samples each active code container (agent or
 * direct Docker) and:
 *  - accumulates egress TX bytes per calendar month (Asia/Ho_Chi_Minh),
 *    warning at >=80% of tier quota and stopping the container at >=100%
 *    (reactive throttle: it stays stopped until an admin resolves the
 *    abuse report / next period — there is no tc/nft shaping on nodes yet,
 *    so stopping is the enforceable bound, and it caps overage to at most
 *    one sampling interval of traffic);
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
}

export interface CodeAbuseDeps {
  inspect?: (node: InfraNode, containerId: string) => Promise<CodeUsageSample>;
  stop?: (node: InfraNode, containerId: string) => Promise<void>;
}

export interface CodeAbuseSummary {
  sampled: number;
  egressWarned: number;
  egressStopped: number;
  rateStopped: number;
  miningFlagged: number;
  crashHeld: number;
  idle: number;
  errors: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function ensureCodeAbuseSchema(db = database()) {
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
}

/** Calendar month in Vietnam time, e.g. "2026-12". */
export function egressPeriodKey(now: number): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit',
  }).formatToParts(new Date(now));
  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  return `${year}-${month}`;
}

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
      input.actioned ? 'Tự động dừng container (hệ thống giám sát code/tool)' : '',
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
}

export async function runCodeAbuseSweep(
  now = Date.now(),
  deps: CodeAbuseDeps = {},
): Promise<CodeAbuseSummary> {
  const db = database();
  ensureCodeAbuseSchema(db);
  const summary: CodeAbuseSummary = {
    sampled: 0, egressWarned: 0, egressStopped: 0, rateStopped: 0,
    miningFlagged: 0, crashHeld: 0, idle: 0, errors: 0,
  };
  const services = db.query<CodeServiceRow, []>(`
    SELECT s.id, s.account_id, s.docker_container_id, s.infra_node_id, cp.provision_config
    FROM services s
    JOIN orders o ON o.id = s.order_id
    LEFT JOIN catalog_products cp ON cp.id = o.product_id
    WHERE s.panel_type = 'code' AND s.status = 'active'
      AND s.docker_container_id IS NOT NULL AND s.infra_node_id IS NOT NULL
  `).all();
  const inspect = deps.inspect ?? inspectContainerCore;
  const stop = deps.stop ?? ((node: InfraNode, id: string) => runContainerCorePower(node, id, 'stop'));
  const periodKey = egressPeriodKey(now);

  for (const svc of services) {
    try {
      const node = db.query<InfraNode, [string]>('SELECT * FROM infra_nodes WHERE id = ?')
        .get(svc.infra_node_id);
      if (!node) continue;
      let tierId: string | undefined;
      try {
        tierId = (JSON.parse(svc.provision_config ?? '{}') as { codeTier?: string }).codeTier;
      } catch { /* fall back to standard tier */ }
      const tier = codeTier(tierId);
      const sample = await inspect(node, svc.docker_container_id);
      summary.sampled++;

      const prev = db.query<{
        period_key: string; tx_bytes_period: number;
        last_tx_counter: number | null; last_rx_counter: number | null;
        last_sample_at: number | null; last_restart_count: number | null;
        crash_timestamps: string; rate_breaches: number;
      }, [string]>('SELECT * FROM code_usage_state WHERE service_id = ?').get(svc.id);

      const samePeriod = prev?.period_key === periodKey;
      let txPeriod = samePeriod ? prev.tx_bytes_period : 0;
      let txDelta = 0;
      let rxDelta = 0;
      if (prev && prev.last_tx_counter !== null) {
        // Counter reset (container recreated) => current counter is the delta.
        txDelta = sample.netTxBytes >= prev.last_tx_counter
          ? sample.netTxBytes - prev.last_tx_counter
          : sample.netTxBytes;
        rxDelta = prev.last_rx_counter !== null && sample.netRxBytes >= prev.last_rx_counter
          ? sample.netRxBytes - prev.last_rx_counter
          : 0;
        txPeriod += txDelta;
      }
      const intervalMs = prev?.last_sample_at ? now - prev.last_sample_at : 0;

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
      if (sample.state === 'running') {
        const pctOfCap = tier.cpuPercent > 0
          ? Math.min(400, (sample.cpuPercent / tier.cpuPercent) * 100)
          : 0;
        db.query('INSERT INTO code_cpu_samples (service_id, at, cpu_pct_of_cap) VALUES (?, ?, ?)')
          .run(svc.id, now, pctOfCap);
      }
      db.query('DELETE FROM code_cpu_samples WHERE service_id = ? AND at < ?')
        .run(svc.id, now - 60 * 60_000);
      const cpuSamples = db.query<{ at: number; cpu_pct_of_cap: number }, [string, number]>(
        'SELECT at, cpu_pct_of_cap FROM code_cpu_samples WHERE service_id = ? AND at >= ? ORDER BY at',
      ).all(svc.id, now - 45 * 60_000)
        .map((r) => ({ at: r.at, cpuPercentOfCap: r.cpu_pct_of_cap }));
      const mining = evaluateSustainedCpu(cpuSamples);

      /* Egress quota + rate. */
      const egress = evaluateEgressUsage({ txBytesThisPeriod: txPeriod, tier });
      const rateBytesPerSec = intervalMs >= 30_000 ? txDelta / (intervalMs / 1000) : 0;
      const rateCapBytesPerSec = (tier.egressMbps * 1_000_000) / 8;
      const rateBreach = rateBytesPerSec > rateCapBytesPerSec * 1.25;
      let rateBreaches = rateBreach ? (prev?.rate_breaches ?? 0) + 1 : 0;

      let mustStop: { kind: string; summary: string; counter: 'egressStopped' | 'rateStopped' | 'crashHeld' } | null = null;
      if (egress.verdict === 'exceeded') {
        mustStop = {
          kind: 'egress-exceeded', counter: 'egressStopped',
          summary: `Đã dùng ${egress.usedGb}/${egress.quotaGb} GB egress tháng này (gói ${tier.name}) — hệ thống đã dừng container để bảo vệ node; liên hệ hỗ trợ hoặc chờ kỳ sau.`,
        };
      } else if (rateBreaches >= 2) {
        mustStop = {
          kind: 'egress-rate', counter: 'rateStopped',
          summary: `Egress vượt trần tốc độ gói ${tier.name} (${tier.egressMbps} Mbps) liên tục — hệ thống đã dừng container; kiểm tra code có vòng lặp gửi dữ liệu không.`,
        };
        rateBreaches = 0;
      } else if (crashVerdict.hold) {
        mustStop = {
          kind: 'crash-loop', counter: 'crashHeld',
          summary: `Container crash ${crashVerdict.crashesInWindow} lần trong 10 phút — hệ thống giữ ở trạng thái dừng; kiểm tra log/token rồi khởi động lại thủ công.`,
        };
        crashes = [];
      }

      if (mustStop && sample.state === 'running') {
        await stop(node, svc.docker_container_id);
        summary[mustStop.counter]++;
        flagReport(db, {
          serviceId: svc.id, accountId: svc.account_id, kind: mustStop.kind,
          category: 'resource_abuse', severity: 'high',
          summary: mustStop.summary, actioned: true, now,
        });
      } else if (egress.verdict === 'warn') {
        if (flagReport(db, {
          serviceId: svc.id, accountId: svc.account_id, kind: 'egress-warn',
          category: 'resource_abuse', severity: 'low',
          summary: `Đã dùng ${egress.percent}% quota egress tháng (${egress.usedGb}/${egress.quotaGb} GB, gói ${tier.name}). Vượt 100% hệ thống sẽ dừng container tới kỳ sau.`,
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

      db.query(`INSERT INTO code_usage_state
        (service_id, period_key, tx_bytes_period, last_tx_counter, last_rx_counter,
         last_sample_at, last_restart_count, crash_timestamps, rate_breaches, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(service_id) DO UPDATE SET
          period_key = excluded.period_key,
          tx_bytes_period = excluded.tx_bytes_period,
          last_tx_counter = excluded.last_tx_counter,
          last_rx_counter = excluded.last_rx_counter,
          last_sample_at = excluded.last_sample_at,
          last_restart_count = excluded.last_restart_count,
          crash_timestamps = excluded.crash_timestamps,
          rate_breaches = excluded.rate_breaches,
          updated_at = excluded.updated_at`)
        .run(
          svc.id, periodKey, txPeriod, sample.netTxBytes, sample.netRxBytes,
          now, restartCount, JSON.stringify(crashes), rateBreaches, now,
        );
    } catch (error) {
      summary.errors++;
      log.warn('code-abuse.sweep_failed', { serviceId: svc.id, err: error });
    }
  }
  return summary;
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
      if (s.egressStopped || s.rateStopped || s.crashHeld || s.miningFlagged || s.egressWarned) {
        log.info('code-abuse.sweep', { sampled: s.sampled, egressWarned: s.egressWarned, egressStopped: s.egressStopped, rateStopped: s.rateStopped, crashHeld: s.crashHeld, miningFlagged: s.miningFlagged });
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
