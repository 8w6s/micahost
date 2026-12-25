import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { Database } from 'bun:sqlite';
import {
  createLogger, redactFields, resolveRequestId, runWithRequestId, scrubSecrets,
} from './logger';
import {
  counterValue, metricsTokenMatches, normalizeRoute, recordHttpRequest,
  recordPaymentWebhook, recordSchedulerRun, renderPrometheus, resetMetrics,
} from './metrics';
import {
  agentProbeBackoffMs, listAgentHealth, probeDueAgentNodes, summarizeAgentHealth,
} from './agent-health';
import { collectHealth, publicHealthReport } from './health';
import type { InfraNode } from './shop';

/* ---------------- logger ---------------- */

test('logger emits one JSON line with ts/level/msg/fields', () => {
  const lines: string[] = [];
  const log = createLogger({
    component: 'test', sink: (line) => lines.push(line), now: () => 1_700_000_000_000,
  });
  log.info('http.request', { route: '/api/health', status: 200 });
  expect(lines).toHaveLength(1);
  const parsed = JSON.parse(lines[0]);
  expect(parsed).toMatchObject({
    ts: new Date(1_700_000_000_000).toISOString(),
    level: 'info', msg: 'http.request', component: 'test',
    route: '/api/health', status: 200,
  });
});

test('logger respects level and text format', () => {
  const lines: string[] = [];
  const log = createLogger({ level: 'warn', format: 'text', sink: (line) => lines.push(line) });
  log.info('quiet');
  log.debug('quieter');
  log.warn('loud', { job: 'billing' });
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('WARN loud');
  expect(lines[0]).toContain('job=billing');
});

test('logger redacts secret keys, nested values and prose secrets', () => {
  const lines: string[] = [];
  const log = createLogger({ sink: (line) => lines.push(line) });
  log.error('payment.failed', {
    authorization: 'Apikey super-secret-1',
    nested: { password: 'hunter2', pin: '123456', note: 'token=abc123xyz' },
    err: new Error('connect failed Bearer abc.def.ghi password: p@ss'),
    safe: 'invoice INV-1',
  });
  const text = lines[0];
  for (const secret of ['super-secret-1', 'hunter2', '123456', 'abc123xyz', 'abc.def.ghi', 'p@ss']) {
    expect(text).not.toContain(secret);
  }
  expect(text).toContain('[REDACTED]');
  expect(text).toContain('INV-1');
  expect(redactFields({ api_key: 'x', count: 3 })).toEqual({ api_key: '[REDACTED]', count: 3 });
  expect(scrubSecrets('https://user:pass@host/x')).not.toContain('pass');
});

test('request id correlation: context, validation, child fields', () => {
  const lines: string[] = [];
  const log = createLogger({ sink: (line) => lines.push(line) });
  runWithRequestId('req-42', () => log.info('inside'));
  log.info('outside');
  expect(JSON.parse(lines[0]).requestId).toBe('req-42');
  expect(JSON.parse(lines[1]).requestId).toBeUndefined();
  expect(resolveRequestId('abc-123_OK.1')).toBe('ext-abc-123_OK.1'); // namespaced (L3)
  expect(resolveRequestId('bad id with spaces')).not.toBe('bad id with spaces');
  expect(resolveRequestId(null)).toMatch(/^[0-9a-f-]{36}$/);
});

/* ---------------- metrics ---------------- */

test('metrics exposition: counters, histogram buckets, gauges, escaping', () => {
  resetMetrics();
  recordHttpRequest('web', '/api/panel/12345/power', 'POST', 200, 0.03);
  recordHttpRequest('web', '/api/panel/678/power', 'POST', 503, 1.2);
  recordSchedulerRun('billing', 'ok', 0.5);
  recordSchedulerRun('billing', 'error', 2);
  recordPaymentWebhook('sepay', 'ok');
  const text = renderPrometheus([{
    name: 'micahost_agent_nodes', help: 'nodes', labels: { status: 'up' }, value: 2,
  }]);
  expect(text).toContain('# TYPE micahost_http_requests_total counter');
  // numeric ids collapse to one route series
  expect(text).toContain('route="/api/panel/:id/power"');
  expect(text).toContain('status_class="2xx"');
  expect(text).toContain('status_class="5xx"');
  expect(text).toContain('micahost_http_request_duration_seconds_bucket');
  expect(text).toContain('le="+Inf"');
  expect(text).toContain('micahost_scheduler_runs_total{job="billing",outcome="error"} 1');
  expect(text).toContain('micahost_payment_webhooks_total{outcome="ok",provider="sepay"} 1');
  expect(text).toContain('micahost_agent_nodes{status="up"} 2');
  expect(counterValue('micahost_scheduler_runs_total', { job: 'billing', outcome: 'ok' })).toBe(1);
  resetMetrics();
});

test('normalizeRoute bounds cardinality', () => {
  expect(normalizeRoute('/api/health')).toBe('/api/health');
  expect(normalizeRoute('/customer/services/42/?x=1')).toBe('/:other');
  expect(normalizeRoute('/wake/0123456789abcdef0123456789abcdef')).toBe('/wake/:token');
  expect(normalizeRoute('/panel/svc-abc/power')).toBe('/panel/:id/:other');
  expect(normalizeRoute('/api/panel/svc-abc/power')).toBe('/api/panel/:id/power');
});

test('metrics gating: token required, Bearer accepted, health-token fallback', () => {
  const env = { MICAHOST_METRICS_TOKEN: 'metrics-secret-0123456789' };
  expect(metricsTokenMatches('metrics-secret-0123456789', env)).toBe(true);
  expect(metricsTokenMatches('Bearer metrics-secret-0123456789', env)).toBe(true);
  expect(metricsTokenMatches('wrong', env)).toBe(false);
  expect(metricsTokenMatches(null, env)).toBe(false);
  expect(metricsTokenMatches('anything', {})).toBe(false);
  expect(metricsTokenMatches('health-secret', { MICAHOST_HEALTH_TOKEN: 'health-secret' })).toBe(true);
});

/* ---------------- agent health ---------------- */

function agentDb(): Database {
  const db = new Database(':memory:', { create: true, strict: true });
  db.run(`CREATE TABLE infra_nodes (
    id TEXT PRIMARY KEY, name TEXT, driver TEXT, endpoint TEXT, auth_token TEXT,
    default_node TEXT DEFAULT '', location TEXT DEFAULT '', cpu_cores INTEGER DEFAULT 1,
    ram_gb INTEGER DEFAULT 1, disk_gb INTEGER DEFAULT 1, nat_enabled INTEGER DEFAULT 0,
    nat_public_host TEXT DEFAULT '', nat_port_start INTEGER DEFAULT 0,
    nat_port_end INTEGER DEFAULT 0, nat_ports_per_vps INTEGER DEFAULT 0,
    nat_internal_cidr TEXT DEFAULT '', enabled INTEGER DEFAULT 1,
    created_at INTEGER DEFAULT 0, updated_at INTEGER DEFAULT 0,
    agent_status TEXT DEFAULT 'unknown', agent_last_seen_at INTEGER,
    agent_last_probe_at INTEGER, agent_latency_ms INTEGER,
    agent_consecutive_failures INTEGER DEFAULT 0, agent_last_error TEXT,
    agent_version TEXT, agent_next_probe_at INTEGER
  )`);
  db.run(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token)
    VALUES ('node-1', 'sg-1', 'mica-agent', 'https://node1.example', 'tok')`);
  db.run(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, enabled)
    VALUES ('node-off', 'off', 'mica-agent', 'https://off.example', 'tok', 0)`);
  db.run(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token)
    VALUES ('node-docker', 'dk', 'docker', 'unix:///sock', '')`);
  return db;
}

const dbs: Database[] = [];
afterAll(() => { for (const db of dbs) db.close(); });

test('agent probe: up -> degraded -> down transitions, backoff, recovery', async () => {
  const db = agentDb(); dbs.push(db);
  const t0 = 1_700_000_000_000;
  let behavior: 'up' | 'degraded' | 'down' = 'up';
  const probe = async (_node: InfraNode) => {
    if (behavior === 'down') throw new Error('Không kết nối được Mica Agent (sg-1).');
    return { ok: behavior === 'up', version: '1.2.3', latencyMs: 42 };
  };

  let summary = await probeDueAgentNodes({ db, now: t0, intervalMs: 60_000, probe });
  expect(summary).toMatchObject({ probed: 1, up: 1, down: 0 });
  let row = listAgentHealth(db, t0).get('node-1')!;
  expect(row).toMatchObject({
    status: 'up', lastSeenAt: t0, latencyMs: 42, consecutiveFailures: 0, version: '1.2.3',
  });

  behavior = 'degraded';
  summary = await probeDueAgentNodes({ db, now: t0 + 60_000, intervalMs: 60_000, probe });
  expect(summary).toMatchObject({ probed: 1, degraded: 1 });
  expect(listAgentHealth(db, t0).get('node-1')!.status).toBe('degraded');

  // L11: degraded accumulated a failure + backoff (next due t0+180s).
  expect(listAgentHealth(db, t0).get('node-1')!.consecutiveFailures).toBe(1);
  behavior = 'down';
  summary = await probeDueAgentNodes({ db, now: t0 + 180_000, intervalMs: 60_000, probe });
  expect(summary).toMatchObject({ probed: 1, down: 1 });
  row = listAgentHealth(db, t0).get('node-1')!;
  expect(row.status).toBe('down');
  expect(row.consecutiveFailures).toBe(2);
  expect(row.lastSeenAt).toBe(t0 + 60_000); // last successful sighting kept
  expect(row.nextProbeAt).toBe(t0 + 180_000 + agentProbeBackoffMs(2, 60_000));

  // Backoff: not due yet -> skipped, no probe, no crash.
  summary = await probeDueAgentNodes({ db, now: t0 + 210_000, intervalMs: 60_000, probe });
  expect(summary).toMatchObject({ probed: 0, skippedBackoff: 1 });

  // Recovery after backoff resets failures.
  behavior = 'up';
  summary = await probeDueAgentNodes({ db, now: row.nextProbeAt!, intervalMs: 60_000, probe });
  expect(summary).toMatchObject({ probed: 1, up: 1 });
  row = listAgentHealth(db, t0).get('node-1')!;
  expect(row).toMatchObject({ status: 'up', consecutiveFailures: 0, lastError: null });
});

test('agent probe failures never throw; summary counts + stale', async () => {
  const db = agentDb(); dbs.push(db);
  const t0 = 1_700_000_000_000;
  const summary = await probeDueAgentNodes({
    db, now: t0, intervalMs: 60_000,
    probe: async () => { throw new Error('boom token=should-not-matter'); },
  });
  expect(summary.down).toBe(1);
  expect(summarizeAgentHealth(db, t0, 60_000)).toEqual({
    total: 1, up: 0, degraded: 0, down: 1, unknown: 0, stale: 0,
  });
  // 10 minutes without a probe at a 1-minute cadence = stale.
  expect(summarizeAgentHealth(db, t0 + 10 * 60_000, 60_000)!.stale).toBe(1);
  expect(listAgentHealth(db, t0 + 10 * 60_000, 60_000).get('node-1')!.stale).toBe(true);
  expect(agentProbeBackoffMs(0, 60_000)).toBe(60_000);
  expect(agentProbeBackoffMs(3, 60_000)).toBe(480_000);
  expect(agentProbeBackoffMs(99, 60_000)).toBe(15 * 60_000);
});

test('deep health includes agent liveness counts; public view counts only', async () => {
  const db = agentDb(); dbs.push(db);
  const now = 1_700_000_000_000;
  await probeDueAgentNodes({
    db, now, intervalMs: 60_000,
    probe: async () => { throw new Error('down'); },
  });
  const report = collectHealth({
    db: () => db, dbPath: ':memory:', now, startedAt: now, heartbeats: [],
    statfs: () => ({ bavail: 50_000_000, blocks: 100_000_000, bsize: 4096 }), env: {},
  });
  expect(report.status).toBe('degraded'); // enabled agent down
  expect(report.checks.nodes!.agents).toMatchObject({ total: 1, down: 1, up: 0 });
  const pub = publicHealthReport(report);
  expect(pub.checks.nodes).toMatchObject({ ok: false, agents: { total: 1, down: 1 } });
  const text = JSON.stringify(pub);
  expect(text).not.toContain('node1.example');
  expect(text).not.toContain('sg-1');
});
