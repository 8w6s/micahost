import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * In-process metrics, Prometheus text exposition, no external deps.
 *
 * Counters + a histograms-lite (fixed buckets, count/sum) live in module
 * state; each process (web, API) exposes its own at a token/admin-gated
 * /metrics (API) and /api/metrics (web) — scrape both, they are labelled
 * by `process`. Counters reset on restart, which Prometheus rate()
 * handles. Label cardinality is kept bounded on purpose: routes are
 * normalised (ids collapsed), and job/provider/kind labels come from
 * fixed vocabularies in code, never from user input.
 */

export type MetricLabels = Record<string, string>;

const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const;

interface CounterSeries { name: string; labels: MetricLabels; value: number }
interface HistogramSeries {
  name: string;
  labels: MetricLabels;
  buckets: number[]; // per-bucket (non-cumulative) counts
  count: number;
  sum: number;
}
export interface GaugeSample { name: string; help: string; labels?: MetricLabels; value: number }

const counters = new Map<string, CounterSeries>();
const histograms = new Map<string, HistogramSeries>();

const HELP: Record<string, string> = {
  micahost_http_requests_total: 'HTTP requests by process, route, method and status class.',
  micahost_http_request_duration_seconds: 'HTTP request duration in seconds.',
  micahost_scheduler_runs_total: 'Scheduler job runs by job and outcome.',
  micahost_scheduler_run_duration_seconds: 'Scheduler job run duration in seconds.',
  micahost_backups_total: 'Service file backups by kind and outcome.',
  micahost_payment_webhooks_total: 'Payment webhook deliveries by provider and outcome.',
  micahost_sleep_transitions_total: 'Auto-sleep state transitions (sleep/wake and failures).',
  micahost_agent_probes_total: 'Mica Agent health probes by outcome.',
};

function seriesKey(name: string, labels: MetricLabels): string {
  const parts = Object.keys(labels).sort().map((key) => `${key}=${labels[key]}`);
  return `${name}{${parts.join(',')}}`;
}

export function incCounter(name: string, labels: MetricLabels = {}, by = 1): void {
  if (!Number.isFinite(by) || by === 0) return;
  const key = seriesKey(name, labels);
  const existing = counters.get(key);
  if (existing) existing.value += by;
  else counters.set(key, { name, labels: { ...labels }, value: by });
}

export function observeHistogram(name: string, labels: MetricLabels, seconds: number): void {
  if (!Number.isFinite(seconds) || seconds < 0) return;
  const key = seriesKey(name, labels);
  let series = histograms.get(key);
  if (!series) {
    series = { name, labels: { ...labels }, buckets: BUCKETS.map(() => 0), count: 0, sum: 0 };
    histograms.set(key, series);
  }
  const idx = BUCKETS.findIndex((bound) => seconds <= bound);
  if (idx >= 0) series.buckets[idx] += 1;
  series.count += 1;
  series.sum += seconds;
}

/** Test helper / snapshot. */
export function resetMetrics(): void {
  counters.clear();
  histograms.clear();
}
export function counterValue(name: string, labels: MetricLabels = {}): number {
  return counters.get(seriesKey(name, labels))?.value ?? 0;
}

/* ------------------------------------------------------------------ */
/* Domain recorders (fixed label vocabularies)                         */
/* ------------------------------------------------------------------ */

/** Collapse id-like path segments so route cardinality stays bounded:
 *  /api/panel/svc-123/power -> /api/panel/:id/power is NOT attempted
 *  (slugs are bounded-ish); numeric / uuid / long-token segments are. */
export function normalizeRoute(pathname: string): string {
  const path = pathname.split('?')[0] || '/';
  const segments = path.split('/').map((segment) => {
    if (/^\d+$/.test(segment)) return ':id';
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) return ':id';
    if (/^[0-9a-f]{24,}$/i.test(segment)) return ':id';
    if (segment.length > 48) return ':id';
    return segment;
  });
  return segments.join('/') || '/';
}

export function statusClass(status: number): string {
  return `${Math.floor(status / 100)}xx`;
}

export function recordHttpRequest(
  processName: string, route: string, method: string, status: number, durationSec: number,
): void {
  const labels = {
    process: processName,
    route: normalizeRoute(route),
    method: method.toUpperCase(),
    status_class: statusClass(status),
  };
  incCounter('micahost_http_requests_total', labels);
  observeHistogram('micahost_http_request_duration_seconds',
    { process: processName, route: labels.route }, durationSec);
}

export function recordSchedulerRun(job: string, outcome: 'ok' | 'error', durationSec: number): void {
  incCounter('micahost_scheduler_runs_total', { job, outcome });
  observeHistogram('micahost_scheduler_run_duration_seconds', { job }, durationSec);
}

export function recordBackupOutcome(kind: string, outcome: 'ready' | 'failed'): void {
  incCounter('micahost_backups_total', { kind, outcome });
}

export function recordPaymentWebhook(provider: string, outcome: string): void {
  incCounter('micahost_payment_webhooks_total', { provider, outcome });
}

export function recordSleepTransition(transition: 'sleep' | 'wake' | 'sleep_failed' | 'wake_failed', reason?: string): void {
  incCounter('micahost_sleep_transitions_total', reason ? { transition, reason } : { transition });
}

export function recordAgentProbe(outcome: 'up' | 'degraded' | 'down'): void {
  incCounter('micahost_agent_probes_total', { outcome });
}

/* ------------------------------------------------------------------ */
/* Exposition                                                          */
/* ------------------------------------------------------------------ */

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function formatLabels(labels: MetricLabels): string {
  const keys = Object.keys(labels).sort();
  if (!keys.length) return '';
  return `{${keys.map((key) => `${key}="${escapeLabel(labels[key])}"`).join(',')}}`;
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 1e6) / 1e6);
}

/** Prometheus text format. `gauges` are sampled by the caller at scrape
 *  time (uptime, agent-node counts, heartbeat ages) so they are always
 *  current even between events. */
export function renderPrometheus(gauges: GaugeSample[] = []): string {
  const lines: string[] = [];
  const counterNames = [...new Set([...counters.values()].map((s) => s.name))].sort();
  for (const name of counterNames) {
    if (HELP[name]) lines.push(`# HELP ${name} ${HELP[name]}`);
    lines.push(`# TYPE ${name} counter`);
    const series = [...counters.values()].filter((s) => s.name === name)
      .sort((a, b) => seriesKey(a.name, a.labels).localeCompare(seriesKey(b.name, b.labels)));
    for (const s of series) lines.push(`${name}${formatLabels(s.labels)} ${formatNumber(s.value)}`);
  }
  const histogramNames = [...new Set([...histograms.values()].map((s) => s.name))].sort();
  for (const name of histogramNames) {
    if (HELP[name]) lines.push(`# HELP ${name} ${HELP[name]}`);
    lines.push(`# TYPE ${name} histogram`);
    const series = [...histograms.values()].filter((s) => s.name === name)
      .sort((a, b) => seriesKey(a.name, a.labels).localeCompare(seriesKey(b.name, b.labels)));
    for (const s of series) {
      let cumulative = 0;
      BUCKETS.forEach((bound, i) => {
        cumulative += s.buckets[i];
        lines.push(`${name}_bucket${formatLabels({ ...s.labels, le: String(bound) })} ${cumulative}`);
      });
      lines.push(`${name}_bucket${formatLabels({ ...s.labels, le: '+Inf' })} ${s.count}`);
      lines.push(`${name}_sum${formatLabels(s.labels)} ${formatNumber(s.sum)}`);
      lines.push(`${name}_count${formatLabels(s.labels)} ${s.count}`);
    }
  }
  const gaugeNames = [...new Set(gauges.map((g) => g.name))].sort();
  for (const name of gaugeNames) {
    const help = gauges.find((g) => g.name === name)?.help;
    if (help) lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} gauge`);
    for (const gauge of gauges.filter((g) => g.name === name)) {
      lines.push(`${name}${formatLabels(gauge.labels ?? {})} ${formatNumber(gauge.value)}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/* ------------------------------------------------------------------ */
/* Gating: /metrics is never public                                    */
/* ------------------------------------------------------------------ */

/** Token for scraping: MICAHOST_METRICS_TOKEN, falling back to the health
 *  monitor token so one secret can cover both. */
export function metricsToken(env: Record<string, string | undefined> = process.env): string {
  return (env.MICAHOST_METRICS_TOKEN ?? '').trim() || (env.MICAHOST_HEALTH_TOKEN ?? '').trim();
}

/** Timing-safe check of a presented token (Bearer value or raw header). */
export function metricsTokenMatches(
  presented: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const expected = metricsToken(env);
  const value = (presented ?? '').trim().replace(/^Bearer\s+/i, '');
  if (!expected || !value) return false;
  const a = createHash('sha256').update(value).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}
