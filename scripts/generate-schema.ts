import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Generate schema.sql from a throwaway fresh database so the dump is
// exactly what a new deployment creates — never from a live DB file.
const dir = mkdtempSync(join(tmpdir(), 'micahost-schema-'));
process.env.MICAHOST_DB = join(dir, 'schema.sqlite');
try {
  const { buildSchemaSql } = await import('../server/schema');
  const { closeDatabase } = await import('../server/accounts');
  const sql = buildSchemaSql();
  writeFileSync(join(import.meta.dir, '..', 'schema.sql'), sql);
  closeDatabase();
  const tables = (sql.match(/^CREATE TABLE/gm) ?? []).length;
  const indexes = (sql.match(/^CREATE (UNIQUE )?INDEX/gm) ?? []).length;
  console.log(`schema.sql written: ${tables} tables, ${indexes} indexes, ${sql.length} bytes`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
