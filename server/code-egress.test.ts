import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-codeegress-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let abuse: typeof import('./code-abuse');
let accountId: number;
let otherAccountId: number;
let nodeId: string;

// Activated 2026-11-15 10:00 VN => cycle anchor day 15.
const ACTIVATED = Date.UTC(2026, 10, 15, 3, 0, 0);

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  abuse = await import('./code-abuse');
  const db = database();
  accountId = Number(db.query("INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', 'customer')")
    .run('egress@example.test').lastInsertRowid);
  otherAccountId = Number(db.query("INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', 'customer')")
    .run('egress-other@example.test').lastInsertRowid);
  nodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, location, created_at, updated_at)
    VALUES (?, 'agent-egress', 'mica-agent', 'http://127.0.0.1:9710', ?, 'VN', 0, 0)`)
    .run(nodeId, 'x'.repeat(40));
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES ('code-egress-mini', 'hosting', 'code', 'Bot Mini', '-', '-', '-', '-', 19000, '[]', 1, 0, ?, 0)`)
    .run(JSON.stringify({ codeEggId: 'discord-bot-node', codeTier: 'mini' }));
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

function insertCodeService(panelType = 'code'): string {
  const db = database();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'code-egress-mini', 'Bot Mini', 'hosting', ?, 'VN', '-', '-', '-', 1, 19000, 19000, 'active', ?)`)
    .run(orderId, accountId, panelType, ACTIVATED);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, activated_at, expires_at, docker_container_id, infra_node_id)
    VALUES (?, ?, ?, 'Bot Mini', 'hosting', ?, 'VN', '-', '-', '-', 'active', ?, ?, ?, ?, ?)`)
    .run(serviceId, orderId, accountId, panelType, ACTIVATED, ACTIVATED,
      ACTIVATED + 90 * 86_400_000, `ctr-${serviceId.slice(0, 8)}`, nodeId);
  return serviceId;
}

function agentReport(over: Record<string, unknown> = {}) {
  return {
    name: 'bot', mbps: 5, quotaGb: 50, cycleAnchorDay: 15,
    periodKey: '2026-11-15', periodStart: 0, periodEnd: 0,
    txBytesPeriod: 0, rxBytesPeriod: 0, quotaBytes: 50 * 1024 ** 3,
    percent: 0, verdict: 'ok' as const, throttledMbps: null,
    shaping: { applied: true, method: 'tc-htb', rateMbps: 5, reason: '', veth: 'veth1', ifb: 'mifb1', updatedAt: 0 },
    lastSampleAt: null, updatedAt: 0,
    ...over,
  };
}

test('egress period is anchored to the service cycle day', () => {
  const p = abuse.egressPeriodFor(Date.UTC(2026, 11, 10), 15);
  expect(p.key).toBe('2026-11-15');
  expect(abuse.egressPeriodFor(Date.UTC(2026, 11, 20), 15).key).toBe('2026-12-15');
  expect(abuse.egressPeriodFor(Date.UTC(2027, 0, 5), 31).key).toBe('2026-12-28');
});

test('quota policy transitions: warn / throttle / stop / restore', () => {
  const d = abuse.decideEgressPolicy;
  expect(d({ verdict: 'ok', shapingApplied: true, throttledMbps: null })).toBe('ok');
  expect(d({ verdict: 'warn', shapingApplied: true, throttledMbps: null })).toBe('warn');
  expect(d({ verdict: 'exceeded', shapingApplied: true, throttledMbps: null })).toBe('throttle');
  expect(d({ verdict: 'exceeded', shapingApplied: true, throttledMbps: 1 })).toBe('throttle');
  expect(d({ verdict: 'exceeded', shapingApplied: false, throttledMbps: null })).toBe('stop');
  // Shaping vanished while throttled: reactive stop is the fallback.
  expect(d({ verdict: 'exceeded', shapingApplied: false, throttledMbps: 1 })).toBe('stop');
  expect(d({ verdict: 'ok', shapingApplied: true, throttledMbps: 1 })).toBe('restore');
  expect(d({ verdict: 'warn', shapingApplied: true, throttledMbps: 1 })).toBe('restore');
});

test('quota exceeded + shaping applied => throttle to 1 Mbps, no stop, then restore next period', async () => {
  const serviceId = insertCodeService();
  const cid = `ctr-${serviceId.slice(0, 8)}`;
  const t0 = Date.UTC(2026, 11, 10, 0, 0, 0); // period 2026-11-15
  let tx = 0;
  let stopped = 0;
  let throttledMbps: number | null = null;
  const pushes: unknown[] = [];
  let reportPeriod = '2026-11-15';
  const deps = {
    inspect: async (_n: unknown, id: string) => id === cid
      ? { state: 'running', cpuPercent: 1, netRxBytes: 0, netTxBytes: tx, restartCount: 0 }
      : { state: 'exited', cpuPercent: 0, netRxBytes: 0, netTxBytes: 0, restartCount: 0 },
    stop: async () => { stopped++; },
    egressReport: async (_n: unknown, id: string) => id === cid
      ? agentReport({ periodKey: reportPeriod, txBytesPeriod: reportPeriod === '2026-11-15' ? tx : 1024, throttledMbps })
      : null,
    egressThrottle: async (_n: unknown, id: string, action: { mbps: number } | { action: 'restore' }) => {
      if (id !== cid) return null;
      pushes.push(action);
      throttledMbps = 'mbps' in action ? action.mbps : null;
      return agentReport({
        periodKey: reportPeriod, txBytesPeriod: tx, throttledMbps,
        shaping: { applied: true, method: 'tc-htb', rateMbps: throttledMbps ?? 5, reason: '', veth: 'veth1', ifb: 'mifb1', updatedAt: 0 },
      });
    },
  };
  await abuse.runCodeAbuseSweep(t0, deps); // baseline
  tx = 55 * 1024 ** 3; // over mini 50 GB quota
  const over = await abuse.runCodeAbuseSweep(t0 + 86_400_000, deps);
  expect(over.egressThrottled).toBe(1);
  expect(over.egressStopped).toBe(0);
  expect(stopped).toBe(0);
  expect(pushes).toEqual([{ mbps: 1 }]);
  const reports = database().query<{ summary: string; status: string }, [string]>(
    'SELECT summary, status FROM abuse_reports WHERE service_id = ?',
  ).all(serviceId);
  expect(reports.some((r) => r.summary.includes('egress-throttled') && r.status === 'actioned')).toBe(true);

  // Usage mirror: throttled + shaping visible to the customer UI/API.
  const usage = abuse.getCodeEgressUsage(serviceId, accountId, false, t0 + 86_400_000);
  expect(usage.verdict).toBe('exceeded');
  expect(usage.throttledMbps).toBe(1);
  expect(usage.shaping).toMatchObject({ applied: true, method: 'tc-htb' });
  expect(usage.anchorDay).toBe(15);
  expect(usage.periodKey).toBe('2026-11-15');
  expect(usage.percent).toBeGreaterThan(100);

  // Still over quota next sweep: no duplicate push, still no stop.
  const again = await abuse.runCodeAbuseSweep(t0 + 2 * 86_400_000, deps);
  expect(again.egressThrottled).toBe(0);
  expect(stopped).toBe(0);
  expect(pushes.length).toBe(1);

  // New period (anchor 15th): agent still reports the old throttle,
  // panel pushes restore and the meter resets.
  reportPeriod = '2026-12-15';
  const restored = await abuse.runCodeAbuseSweep(Date.UTC(2026, 11, 20), deps);
  expect(restored.egressRestored).toBe(1);
  expect(pushes[1]).toEqual({ action: 'restore' });
  expect(stopped).toBe(0);
  const usage2 = abuse.getCodeEgressUsage(serviceId, accountId, false, Date.UTC(2026, 11, 20));
  expect(usage2.periodKey).toBe('2026-12-15');
  expect(usage2.throttledMbps).toBeNull();
  expect(usage2.verdict).toBe('ok');
});

test('quota exceeded + shaping unavailable => reactive stop fallback', async () => {
  const serviceId = insertCodeService();
  const cid = `ctr-${serviceId.slice(0, 8)}`;
  const t0 = Date.UTC(2026, 11, 10, 0, 0, 0);
  let tx = 0;
  let stopped = 0;
  const deps = {
    inspect: async (_n: unknown, id: string) => id === cid
      ? { state: 'running', cpuPercent: 1, netRxBytes: 0, netTxBytes: tx, restartCount: 0 }
      : { state: 'exited', cpuPercent: 0, netRxBytes: 0, netTxBytes: 0, restartCount: 0 },
    stop: async (_n: unknown, id: string) => { if (id === cid) stopped++; },
    egressReport: async (_n: unknown, id: string) => id === cid
      ? agentReport({
        txBytesPeriod: tx,
        shaping: { applied: false, method: null, rateMbps: null, reason: 'disabled', veth: null, ifb: 'mifb1', updatedAt: 0 },
      })
      : null,
    egressThrottle: async () => null,
  };
  await abuse.runCodeAbuseSweep(t0, deps);
  tx = 55 * 1024 ** 3;
  const over = await abuse.runCodeAbuseSweep(t0 + 86_400_000, deps);
  expect(over.egressThrottled).toBe(0);
  expect(stopped).toBe(1);
  const usage = abuse.getCodeEgressUsage(serviceId, accountId, false, t0 + 86_400_000);
  expect(usage.shaping).toMatchObject({ applied: false, reason: 'disabled' });
});

test('usage API ownership: owner and admin read, others and non-code refused', () => {
  const serviceId = insertCodeService();
  const now = Date.UTC(2026, 11, 10);
  expect(abuse.getCodeEgressUsage(serviceId, accountId, false, now).quotaGb).toBe(50);
  expect(abuse.getCodeEgressUsage(serviceId, otherAccountId, true, now).serviceId).toBe(serviceId);
  expect(() => abuse.getCodeEgressUsage(serviceId, otherAccountId, false, now)).toThrow(/không có quyền/);
  expect(() => abuse.getCodeEgressUsage('no-such-service', accountId, false, now)).toThrow(/Không tìm thấy/);
  const gameId = insertCodeService('game');
  expect(() => abuse.getCodeEgressUsage(gameId, accountId, false, now)).toThrow(/không phải gói code/);
});
