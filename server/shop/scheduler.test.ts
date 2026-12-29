import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-scheduler-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
const originalEnv = {
  url: process.env.MICAHOST_PROXMOX_URL,
  tokenId: process.env.MICAHOST_PROXMOX_TOKEN_ID,
  tokenSecret: process.env.MICAHOST_PROXMOX_TOKEN_SECRET,
};
const originalFetch = globalThis.fetch;

let database: typeof import('../accounts').database;
let closeDatabase: typeof import('../accounts').closeDatabase;
let runDueServerSchedules: typeof import('../shop').runDueServerSchedules;
let accountId: number;

let fetchCalls = 0;
let failFetch = false;

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  process.env.MICAHOST_PROXMOX_URL = 'https://pve.example.test';
  process.env.MICAHOST_PROXMOX_TOKEN_ID = 'root@pam!test';
  process.env.MICAHOST_PROXMOX_TOKEN_SECRET = 'test-secret';
  globalThis.fetch = (async () => {
    fetchCalls++;
    if (failFetch) throw new TypeError('fetch failed');
    return new Response(JSON.stringify({ data: 'UPID:pve1:00000001:00000002:00000003:reboot:101:root@pam:' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;

  ({ database, closeDatabase } = await import('../accounts'));
  ({ runDueServerSchedules } = await import('../shop'));

  const db = database();
  accountId = Number(db.query("INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', 'customer')").run('scheduler@example.test').lastInsertRowid);
  db.query("INSERT INTO catalog_products (id, kind, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at) VALUES ('scheduler-test', 'vps', 'Scheduler test', '-', '-', '-', '-', 10_000, '[]', 0, 0, 0)").run();
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
  if (originalEnv.url === undefined) delete process.env.MICAHOST_PROXMOX_URL;
  else process.env.MICAHOST_PROXMOX_URL = originalEnv.url;
  if (originalEnv.tokenId === undefined) delete process.env.MICAHOST_PROXMOX_TOKEN_ID;
  else process.env.MICAHOST_PROXMOX_TOKEN_ID = originalEnv.tokenId;
  if (originalEnv.tokenSecret === undefined) delete process.env.MICAHOST_PROXMOX_TOKEN_SECRET;
  else process.env.MICAHOST_PROXMOX_TOKEN_SECRET = originalEnv.tokenSecret;
});

/* 10:00 giờ Việt Nam ngày 2026-01-15. */
const scheduledAt = Date.UTC(2026, 0, 15, 3, 0, 0);

let scheduleSeq = 0;
function insertSchedule(): string {
  scheduleSeq += 1;
  const db = database();
  const now = Date.now();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  const scheduleId = crypto.randomUUID();
  db.query("INSERT INTO orders (id, account_id, product_id, product_name, kind, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at) VALUES (?, ?, 'scheduler-test', 'Scheduler test', 'vps', 'test', '-', '-', '-', 1, 10_000, 10_000, 'active', ?)")
    .run(orderId, accountId, now);
  db.query("INSERT INTO services (id, order_id, account_id, product_name, kind, location, cpu, ram, disk, status, created_at, expires_at, proxmox_node, proxmox_vmid) VALUES (?, ?, ?, 'Scheduler test', 'vps', 'test', '-', '-', '-', 'active', ?, ?, 'pve1', ?)")
    .run(serviceId, orderId, accountId, now, scheduledAt + 30 * 86_400_000, 100 + scheduleSeq);
  // Hunt60: fixture schedule pre-exists its slot (a schedule created
  // after the slot must not retro-fire inside the catch-up window).
  db.query("INSERT INTO server_schedules (id, service_id, account_id, name, action, frequency, weekday, run_hour, run_minute, enabled, created_at) VALUES (?, ?, ?, 'Test reboot', 'reboot', 'daily', NULL, 10, 0, 1, ?)")
    .run(scheduleId, serviceId, accountId, scheduledAt - 86_400_000);
  return scheduleId;
}

function readSchedule(scheduleId: string) {
  return database().query<{
    last_run_at: number | null;
    last_status: string | null;
    last_attempt_at: number | null;
    attempt_count: number;
  }, [string]>('SELECT last_run_at, last_status, last_attempt_at, attempt_count FROM server_schedules WHERE id = ?').get(scheduleId)!;
}

test('retries a schedule after a transient Proxmox network failure', async () => {
  const scheduleId = insertSchedule();

  failFetch = true;
  const firstRun = scheduledAt + 60_000;
  expect(await runDueServerSchedules(firstRun)).toBe(0);

  let row = readSchedule(scheduleId);
  expect(row.last_run_at).toBeNull();
  expect(row.last_attempt_at).toBe(firstRun);
  expect(row.attempt_count).toBe(1);
  expect(row.last_status).toStartWith('Lỗi:');

  failFetch = false;
  const retryAt = firstRun + 15 * 60_000;
  expect(await runDueServerSchedules(retryAt)).toBe(1);

  row = readSchedule(scheduleId);
  expect(row.last_run_at).toBe(retryAt);
  expect(row.last_attempt_at).toBe(retryAt);
  expect(row.attempt_count).toBe(0);
  expect(row.last_status).toContain('UPID:pve1:');

  const callsAfterSuccess = fetchCalls;
  expect(await runDueServerSchedules(retryAt + 5 * 60_000)).toBe(0);
  expect(fetchCalls).toBe(callsAfterSuccess);

  database().query('UPDATE server_schedules SET enabled = 0 WHERE id = ?').run(scheduleId);
});

test('stops retrying after the attempt limit within the 30 minute window', async () => {
  const scheduleId = insertSchedule();
  failFetch = true;
  const before = fetchCalls;

  expect(await runDueServerSchedules(scheduledAt)).toBe(0);
  expect(await runDueServerSchedules(scheduledAt + 15 * 60_000)).toBe(0);
  expect(await runDueServerSchedules(scheduledAt + 30 * 60_000)).toBe(0);

  const row = readSchedule(scheduleId);
  expect(row.last_run_at).toBeNull();
  expect(row.attempt_count).toBe(3);
  expect(fetchCalls - before).toBe(3);

  expect(await runDueServerSchedules(scheduledAt + 30 * 60_000)).toBe(0);
  expect(fetchCalls - before).toBe(3);

  failFetch = false;
  database().query('UPDATE server_schedules SET enabled = 0 WHERE id = ?').run(scheduleId);
});
