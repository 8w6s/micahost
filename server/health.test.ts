import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { collectHealth, healthHttpStatus } from './health';
import { clearHeartbeats, getHeartbeats, recordHeartbeat } from './heartbeat';

const dir = mkdtempSync(join(tmpdir(), 'micahost-health-'));
const dbPath = join(dir, 'micahost.sqlite');
const db = new Database(dbPath, { create: true, strict: true });
db.run(`
  CREATE TABLE infra_nodes (id TEXT PRIMARY KEY, driver TEXT, enabled INTEGER, endpoint TEXT, auth_token TEXT);
  INSERT INTO infra_nodes VALUES ('n1', 'mica-agent', 1, 'https://10.0.0.1:9710', 'super-secret-token');
  INSERT INTO infra_nodes VALUES ('n2', 'mica-agent', 0, 'https://10.0.0.2:9710', 'other-secret');
  INSERT INTO infra_nodes VALUES ('n3', 'docker', 1, 'unix:///var/run/docker.sock', '');
`);

afterAll(() => {
  db.close();
  clearHeartbeats();
  rmSync(dir, { recursive: true, force: true });
});

const plentyDisk = () => ({ bavail: 50_000_000, blocks: 100_000_000, bsize: 4096 });

test('healthy report: db, disk, nodes summary, fresh schedulers', () => {
  const now = 1_700_000_000_000;
  const report = collectHealth({
    db: () => db,
    dbPath,
    now,
    startedAt: now - 90_000,
    heartbeats: [{ name: 'billing', intervalMs: 900_000, lastRunAt: now - 60_000, runs: 3, lastErrorAt: null }],
    statfs: plentyDisk,
    env: {},
  });
  expect(report.status).toBe('ok');
  expect(healthHttpStatus(report)).toBe(200);
  expect(report.uptimeSec).toBe(90);
  expect(report.checks.db.ok).toBe(true);
  expect(report.checks.disk.freePercent).toBe(50);
  expect(report.checks.nodes).toEqual({ total: 3, enabled: 2, byDriver: { 'mica-agent': 2, docker: 1 }, agents: null });
  expect(report.checks.schedulers?.[0]).toMatchObject({ name: 'billing', ok: true, ageSec: 60 });
});

test('health report never leaks node endpoints or tokens', () => {
  const report = collectHealth({ db: () => db, dbPath, heartbeats: [], statfs: plentyDisk, env: {} });
  const text = JSON.stringify(report);
  expect(text).not.toContain('super-secret-token');
  expect(text).not.toContain('10.0.0.1');
  expect(text).not.toContain(dir);
});

test('stale scheduler heartbeat degrades but stays HTTP 200', () => {
  const now = 1_700_000_000_000;
  const report = collectHealth({
    db: () => db,
    dbPath,
    now,
    heartbeats: [{ name: 'auto-sleep', intervalMs: 60_000, lastRunAt: now - 10 * 60_000, runs: 1, lastErrorAt: now - 5 * 60_000 }],
    statfs: plentyDisk,
    env: {},
  });
  expect(report.status).toBe('degraded');
  expect(healthHttpStatus(report)).toBe(200);
  expect(report.checks.schedulers?.[0].ok).toBe(false);
  expect(report.checks.schedulers?.[0].lastErrorAgeSec).toBe(300);
});

test('low disk degrades, critical disk errors with 503', () => {
  const low = collectHealth({
    db: () => db, dbPath, heartbeats: [], env: {},
    statfs: () => ({ bavail: 8_000_000, blocks: 100_000_000, bsize: 4096 }), // 8% free
  });
  expect(low.status).toBe('degraded');

  const critical = collectHealth({
    db: () => db, dbPath, heartbeats: [], env: {},
    statfs: () => ({ bavail: 1_000_000, blocks: 100_000_000, bsize: 4096 }), // 1% free
  });
  expect(critical.status).toBe('error');
  expect(healthHttpStatus(critical)).toBe(503);
});

test('db failure is an error; web mode omits schedulers', () => {
  const report = collectHealth({
    db: () => { throw new Error('boom'); },
    dbPath,
    heartbeats: null,
    statfs: plentyDisk,
    env: { MICAHOST_DEMO_MODE: '1' },
  });
  expect(report.status).toBe('error');
  expect(report.checks.db.ok).toBe(false);
  expect(report.checks.schedulers).toBeNull();
  expect(report.mode).toBe('demo');
});

test('heartbeat registry records and sorts', () => {
  clearHeartbeats();
  recordHeartbeat('billing', 900_000, 1000);
  recordHeartbeat('billing', 900_000, 2000);
  recordHeartbeat('auto-sleep', 60_000, 2000);
  const beats = getHeartbeats();
  expect(beats.map((b) => b.name)).toEqual(['auto-sleep', 'billing']);
  expect(beats[1]).toMatchObject({ lastRunAt: 2000, runs: 2 });
  clearHeartbeats();
});
