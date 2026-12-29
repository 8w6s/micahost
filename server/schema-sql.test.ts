import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(60_000);
import { Database } from 'bun:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** schema.sql must stay in sync with the live application schema and
 *  deploy cleanly onto a fresh SQLite database. */
const dir = mkdtempSync(join(tmpdir(), 'micahost-schema-sql-'));
process.env.MICAHOST_DB = join(dir, 'live.sqlite');
const accounts = await import('./accounts');
const { buildSchemaSql, ensureAllSchema } = await import('./schema');
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

const schemaPath = join(import.meta.dir, '..', 'schema.sql');

function objects(db: Database) {
  return db.query<{ type: string; name: string; sql: string }, []>(`
    SELECT type, name, sql FROM sqlite_master
    WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'
    ORDER BY type, name`).all()
    .map((r) => ({ ...r, sql: r.sql.replace(/\s+/g, ' ').trim() }));
}

test('schema.sql matches the live application schema (run bun run db:schema)', () => {
  ensureAllSchema();
  expect(readFileSync(schemaPath, 'utf8')).toBe(buildSchemaSql());
});

test('schema.sql deploys on a fresh database with every table and index', () => {
  const fresh = new Database(join(dir, 'fresh.sqlite'), { create: true });
  try {
    fresh.run(readFileSync(schemaPath, 'utf8'));
    const live = objects(accounts.database());
    const deployed = objects(fresh);
    expect(deployed).toEqual(live);
    expect(deployed.filter((o) => o.type === 'table').length).toBeGreaterThan(50);
    expect(deployed.filter((o) => o.type === 'index').length).toBeGreaterThan(50);
    expect(fresh.query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version)
      .toBe(accounts.database().query<{ user_version: number }, []>('PRAGMA user_version').get()?.user_version);
    expect(fresh.query<{ integrity_check: string }, []>('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
    expect(fresh.query('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally {
    fresh.close();
  }
});
