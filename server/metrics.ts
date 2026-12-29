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

/** Hard cap per metric family (bughunt5 M2): label values must come from
 *  fixed vocabularies, but if a future caller passes user input the Maps
 *  still cannot grow without bound — new series fold into one overflow
 *  series per metric name instead of allocating forever. */
export const MAX_METRIC_SERIES = 512;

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
  // Round6: JSON encoding — the old `k=v,k=v` join collided
  // {a:'b,c=d'} with {a:'b',c:'d'} into one merged series.
  const parts = Object.keys(labels).sort().map((key) => [key, labels[key]]);
  return JSON.stringify([name, parts]);
}

const METRIC_NAME_RE = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const MAX_LABELS = 16;
const MAX_LABEL_VALUE = 128;

/** Round6: label keys were emitted raw — a key containing `"} 999\n`
 *  forged extra samples and broke the whole scrape, and unbounded
 *  label count/value length minted unbounded series keys. Drop
 *  invalid keys, cap count, fold overlong values. */
export function sanitizeLabels(labels: MetricLabels = {}): MetricLabels {
  const out: MetricLabels = {};
  for (const key of Object.keys(labels).sort()) {
    if (Object.keys(out).length >= MAX_LABELS) break;
    if (!LABEL_NAME_RE.test(key)) continue;
    const value = String(labels[key] ?? '');
    out[key] = value.length > MAX_LABEL_VALUE ? '__too_long__' : value;
  }
  return out;
}

/* Round6: the series cap was per-Map but overflow was per metric
   NAME — 600 distinct names minted 600 series past the cap. A name
   already present keeps its own overflow series; a brand-new name
   at the cap folds into one fixed overflow family. */
const counterNames = new Set<string>();
const histogramNames = new Set<string>();
const OVERFLOW_COUNTER = 'micahost_metrics_overflow_total';
const OVERFLOW_HISTOGRAM = 'micahost_metrics_overflow_seconds';

export function incCounter(name: string, rawLabels: MetricLabels = {}, by = 1): void {
  // Round4: counters are monotonic (a negative increment corrupts
  // rate()) and an invalid metric name would break the whole
  // exposition — refuse both instead of emitting them.
  if (!METRIC_NAME_RE.test(name) || !Number.isFinite(by) || by <= 0) return;
  const labels = sanitizeLabels(rawLabels);
  let key = seriesKey(name, labels);
  let existing = counters.get(key);
  if (!existing && counters.size >= MAX_METRIC_SERIES) {
    const overflowName = counterNames.has(name) ? name : OVERFLOW_COUNTER;
    const overflowLabels = { overflow: 'true' };
    key = seriesKey(overflowName, overflowLabels);
    existing = counters.get(key);
    if (!existing) {
      counters.set(key, { name: overflowName, labels: overflowLabels, value: by });
      counterNames.add(overflowName);
      return;
    }
    existing.value += by;
    return;
  }
  if (existing) existing.value += by;
  else {
    counters.set(key, { name, labels, value: by });
    counterNames.add(name);
  }
}

export function observeHistogram(name: string, rawLabels: MetricLabels, seconds: number): void {
  if (!METRIC_NAME_RE.test(name) || !Number.isFinite(seconds) || seconds < 0) return;
  const labels = sanitizeLabels(rawLabels);
  let key = seriesKey(name, labels);
  let series = histograms.get(key);
  if (!series && histograms.size >= MAX_METRIC_SERIES) {
    const overflowName = histogramNames.has(name) ? name : OVERFLOW_HISTOGRAM;
    const overflowLabels = { overflow: 'true' };
    key = seriesKey(overflowName, overflowLabels);
    series = histograms.get(key);
    if (!series) {
      series = { name: overflowName, labels: overflowLabels, buckets: BUCKETS.map(() => 0), count: 0, sum: 0 };
      histograms.set(key, series);
      histogramNames.add(overflowName);
    }
  }
  if (!series) {
    series = { name, labels, buckets: BUCKETS.map(() => 0), count: 0, sum: 0 };
    histograms.set(key, series);
    histogramNames.add(name);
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
  counterNames.clear();
  histogramNames.clear();
}
export function counterValue(name: string, labels: MetricLabels = {}): number {
  return counters.get(seriesKey(name, sanitizeLabels(labels)))?.value ?? 0;
}

/* ------------------------------------------------------------------ */
/* Domain recorders (fixed label vocabularies)                         */
/* ------------------------------------------------------------------ */

/** Route templates (bughunt5 M2): route labels come from this allowlist
 *  ONLY. Unknown paths collapse to `:other`, dynamic segments to
 *  `:id`/`:action`/`:token`, so unauthenticated junk URLs (and service
 *  ids / invite-adjacent segments) can never mint new series. Panel
 *  actions keep their name only when in the fixed action vocabulary. */
const PANEL_ACTIONS = new Set([
  'status', 'resources', 'config', 'rrd', 'snapshots', 'backups', 'tasks',
  'logs', 'files', 'files-list', 'files-read', 'files-write', 'files-mkdir',
  'files-delete', 'file', 'file-folder', 'file-rename', 'file-delete',
  'file-chmod', 'file-upload', 'power', 'command', 'exec', 'console', 'vnc',
  'snapshot-create', 'snapshot-rollback', 'snapshot-delete',
  'backup-create', 'backup-restore', 'backup-delete',
  'game-backups', 'game-backup-create', 'game-backup-restore',
  'game-backup-delete', 'game-backup-download',
  'sleep', 'sleep-wake', 'sleep-now', 'sleep-toggle', 'sleep-convert',
  'sleep-link-rotate', 'sleep-link-revoke',
]);

const EXACT_ROUTES = new Set([
  '/', '/health', '/metrics',
  '/api/health', '/api/metrics', '/api/catalog',
  '/api/admin/export', '/api/coupons/validate', '/api/telemetry/device',
  '/api/payments/card/callback',
  '/api/payments/crypto/create', '/api/payments/crypto/webhook',
  '/api/payments/paypal/capture', '/api/payments/paypal/create-order',
  '/api/payments/paypal/webhook', '/api/payments/sepay/webhook',
  '/api/recipes', '/api/sessions', '/api/sessions/join', '/api/sessions/bundles',
]);

export function normalizeRoute(pathname: string): string {
  const raw = (pathname.split('?')[0] || '/').replace(/\/+$/, '') || '/';
  if (EXACT_ROUTES.has(raw)) return raw;
  const seg = raw.split('/').filter(Boolean);
  const [a, b, c, d, e] = seg;
  if (a === 'api') {
    if (b === 'panel' && seg.length === 4) {
      return `/api/panel/:id/${PANEL_ACTIONS.has(d) ? d : ':action'}`;
    }
    if (b === 'auth' && seg.length === 3) return '/api/auth/:action';
    if (b === 'auth' && c === 'oauth' && seg.length === 4) return '/api/auth/oauth/:provider';
    if (b === 'auth' && c === 'oauth' && e === 'callback' && seg.length === 5) {
      return '/api/auth/oauth/:provider/callback';
    }
    if (b === 'code' && seg.length === 4 && (d === 'env' || d === 'usage')) {
      return `/api/code/:id/${d}`;
    }
    if (b === 'invoices' && seg.length === 4 && d === 'status') return '/api/invoices/:id/status';
    if (b === 'recipes' && seg.length === 3) return '/api/recipes/:id';
    if (b === 'recipes' && seg.length === 4) return '/api/recipes/:id/:action';
    if (b === 'sessions' && c === 'guest' && seg.length === 4) return '/api/sessions/guest/:token';
    if (b === 'sessions' && c === 'guest' && e === 'pay' && seg.length === 5) {
      return '/api/sessions/guest/:token/pay';
    }
    if (b === 'sessions' && c === 'bundles' && seg.length === 5) {
      return '/api/sessions/bundles/:id/:action';
    }
    if (b === 'sessions' && c === 'notices' && e === 'read' && seg.length === 5) {
      return '/api/sessions/notices/:id/read';
    }
    if (b === 'sessions' && seg.length === 3) return '/api/sessions/:id';
    if (b === 'sessions' && seg.length === 4) return '/api/sessions/:id/:action';
    if (b === 'wake' && seg.length === 3) return '/api/wake/:token';
    return '/api/:other';
  }
  if (a === 'wake' && seg.length === 2) return '/wake/:token';
  if (a === 'sessions' && b === 'guest' && seg.length === 3) return '/sessions/guest/:token';
  if (a === 'customer' && b === 'sessions' && c === 'join' && seg.length === 4) {
    return '/customer/sessions/join/:code';
  }
  if (a === 'panel' && seg.length >= 2) return '/panel/:id/:other';
  return '/:other';
}

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
export function normalizeMethod(method: string): string {
  const upper = String(method ?? '').toUpperCase();
  return HTTP_METHODS.has(upper) ? upper : 'OTHER';
}

export function statusClass(status: number): string {
  const cls = Math.floor(status / 100);
  return cls >= 1 && cls <= 5 ? `${cls}xx` : '0xx';
}

export function recordHttpRequest(
  processName: string, route: string, method: string, status: number, durationSec: number,
): void {
  const labels = {
    process: processName === 'web' || processName === 'api' ? processName : 'other',
    route: normalizeRoute(route),
    method: normalizeMethod(method),
    status_class: statusClass(status),
  };
  incCounter('micahost_http_requests_total', labels);
  observeHistogram('micahost_http_request_duration_seconds',
    { process: labels.process, route: labels.route }, durationSec);
}

/* Round6: domain label values are a fixed vocabulary in code, but the
   recorders accepted any string — one future caller passing a job /
   provider / reason derived from input would mint series (and leak
   the value to every metrics reader). Fold non-vocabulary to other. */
const vocab = (value: string): string =>
  /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value) ? value : 'other';

export function recordSchedulerRun(job: string, outcome: 'ok' | 'error', durationSec: number): void {
  incCounter('micahost_scheduler_runs_total', { job: vocab(job), outcome });
  observeHistogram('micahost_scheduler_run_duration_seconds', { job: vocab(job) }, durationSec);
}

export function recordBackupOutcome(kind: string, outcome: 'ready' | 'failed'): void {
  incCounter('micahost_backups_total', { kind: vocab(kind), outcome });
}

export function recordPaymentWebhook(provider: string, outcome: string): void {
  incCounter('micahost_payment_webhooks_total', { provider: vocab(provider), outcome: vocab(outcome) });
}

export function recordSleepTransition(transition: 'sleep' | 'wake' | 'sleep_failed' | 'wake_failed', reason?: string): void {
  incCounter('micahost_sleep_transitions_total',
    reason ? { transition, reason: vocab(reason) } : { transition });
}

export function recordAgentProbe(outcome: 'up' | 'degraded' | 'down'): void {
  incCounter('micahost_agent_probes_total', { outcome });
}

/* ------------------------------------------------------------------ */
/* Exposition                                                          */
/* ------------------------------------------------------------------ */

function escapeLabel(value: string): string {
  // Round4: a raw CR (or other C0 control) in a label value splits
  // the exposition line and can forge extra samples; Prometheus
  // label escapes only define \\, \" and \n, so other controls
  // are dropped rather than emitted.
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
}

function formatLabels(rawLabels: MetricLabels): string {
  const labels = sanitizeLabels(rawLabels);
  const keys = Object.keys(labels).sort();
  if (!keys.length) return '';
  return `{${keys.map((key) => `${key}="${escapeLabel(labels[key])}"`).join(',')}}`;
}

function formatNumber(value: number): string {
  // Prometheus spellings; JS 'Infinity' is a scrape parse error.
  if (Number.isNaN(value)) return 'NaN';
  if (value === Number.POSITIVE_INFINITY) return '+Inf';
  if (value === Number.NEGATIVE_INFINITY) return '-Inf';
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
  // Round4: duplicate gauge series (same name+labels from two gauge
  // sources) make Prometheus reject the whole scrape; last wins.
  // Invalid names are skipped and HELP text cannot break lines.
  const dedupedGauges = [...new Map(
    gauges.filter((g) => METRIC_NAME_RE.test(g.name))
      .map((g) => ({ ...g, labels: sanitizeLabels(g.labels ?? {}) }))
      .map((g) => [seriesKey(g.name, g.labels), g]),
  ).values()];
  const gaugeNames = [...new Set(dedupedGauges.map((g) => g.name))].sort();
  for (const name of gaugeNames) {
    const help = dedupedGauges.find((g) => g.name === name)?.help;
    // Round6: HELP escapes are \\ and \n in Prometheus text format;
    // a raw backslash can corrupt the line for strict parsers.
    if (help) lines.push(`# HELP ${name} ${help.replace(/\\/g, '\\\\').replace(/[\r\n]+/g, ' ')}`);
    lines.push(`# TYPE ${name} gauge`);
    for (const gauge of dedupedGauges.filter((g) => g.name === name)) {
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
