import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-holds-bulk-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let bulk: typeof import('./payment-holds-bulk');
let guest: typeof import('./guest-refund-holds');
let adminId = 0;

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  bulk = await import('./payment-holds-bulk');
  guest = await import('./guest-refund-holds');
  closeDatabase();
  adminId = Number(database().query(
    "INSERT INTO accounts (email, password_hash, role) VALUES ('admin@holds.test', 'test', 'admin')",
  ).run().lastInsertRowid);
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

function seedGuestHold(): string {
  const db = database();
  guest.ensureGuestRefundHoldSchema(db);
  const id = crypto.randomUUID();
  db.query(`INSERT INTO rental_guest_refund_holds
    (id, display_name, amount, reason, status, created_at)
    VALUES (?, 'guest', 50000, 'test', 'pending_refund', ?)`)
    .run(id, Date.now());
  return id;
}

test('L1 bulk holds: resolve+audit atomic, partial success reported, truncation explicit', () => {
  const a = seedGuestHold();
  const b = seedGuestHold();
  const result = bulk.resolveHoldsBulk({
    guestHoldIds: [a, b, a, 'missing-id'],
    reconHoldIds: [],
    adminId,
    adminEmail: 'admin@holds.test',
    note: 'đã hoàn tiền khách',
  });
  expect(result).toMatchObject({ resolved: 2, total: 3, truncated: 0, failed: 0, skipped: 1 });
  const audits = database().query<{ n: number }, []>(
    "SELECT COUNT(*) AS n FROM admin_audit_logs WHERE target_type = 'payment-hold'",
  ).get();
  expect(audits?.n).toBe(2);
  /* Double-submit: already resolved are skipped, not failures. */
  const again = bulk.resolveHoldsBulk({
    guestHoldIds: [a, b], reconHoldIds: [], adminId, note: 'lại',
  });
  expect(again).toMatchObject({ resolved: 0, failed: 0, skipped: 2 });

  const many = Array.from({ length: 55 }, () => seedGuestHold());
  const capped = bulk.resolveHoldsBulk({
    guestHoldIds: many, reconHoldIds: [], adminId, note: 'bulk',
  });
  expect(capped).toMatchObject({ resolved: 50, total: 55, truncated: 5, skipped: 0 });
  // Totals reconcile.
  expect(capped.resolved + capped.failed + capped.skipped + capped.truncated)
    .toBe(capped.total);
});
