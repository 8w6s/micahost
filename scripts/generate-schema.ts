import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
  // Atomic publish: a crash mid-write must not leave a truncated
  // schema.sql in the repo.
  const target = join(import.meta.dir, '..', 'schema.sql');
  writeFileSync(`${target}.tmp`, sql);
  renameSync(`${target}.tmp`, target);
  closeDatabase();
  const tables = (sql.match(/^CREATE TABLE/gm) ?? []).length;
  const indexes = (sql.match(/^CREATE (UNIQUE )?INDEX/gm) ?? []).length;
  console.log(`schema.sql written: ${tables} tables, ${indexes} indexes, ${sql.length} bytes`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
