import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'micahost-shutdown-'));
const dbPath = join(dir, 'test.sqlite');
const originalDb = process.env.MICAHOST_DB;
process.env.MICAHOST_DB = dbPath; // before shutdown/accounts import

afterAll(() => {
  if (originalDb === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDb;
  rmSync(dir, { recursive: true, force: true });
});

test('đợt23: drainWithBudget settles fast tasks and times out hung ones', async () => {
  const { drainWithBudget } = await import('./shutdown');
  const result = await drainWithBudget([
    { name: 'fast', run: async () => { await new Promise((r) => setTimeout(r, 5)); } },
    { name: 'hung', run: () => new Promise(() => {}) },
    { name: 'broken', run: async () => { throw new Error('boom'); } },
  ], 50);
  expect(result.settled.sort()).toEqual(['broken', 'fast']);
  expect(result.timedOut).toEqual(['hung']);
  expect(result.failed).toEqual(['broken']);
});

test('đợt23: checkpointAndCloseDatabase persists and closes cleanly', async () => {
  const accounts = await import('./accounts');
  const { checkpointAndCloseDatabase } = await import('./shutdown');
  accounts.closeDatabase();
  const db = accounts.database();
  db.run('CREATE TABLE IF NOT EXISTS shutdown_probe (v TEXT)');
  db.query('INSERT INTO shutdown_probe (v) VALUES (?)').run('kept');
  checkpointAndCloseDatabase();
  // Reopen: the row survived checkpoint+close.
  const reopened = accounts.database();
  expect(reopened.query<{ v: string }, []>('SELECT v FROM shutdown_probe').get()?.v)
    .toBe('kept');
  accounts.closeDatabase();
});
