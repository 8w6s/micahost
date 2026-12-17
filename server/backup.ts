import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Database } from 'bun:sqlite';

const args = process.argv.slice(2).filter((arg) => arg !== '--');
const targetArg = args[0];

if (!targetArg) {
  console.error('Usage: bun run db:backup -- <destination.sqlite>');
  process.exit(1);
}

const configuredSource = process.env.MICAHOST_DB ?? 'data/micahost.sqlite';
if (configuredSource === ':memory:') throw new Error('cannot back up an in-memory database');

const source = resolve(configuredSource);
const target = resolve(targetArg);
if (source.toLowerCase() === target.toLowerCase()) throw new Error('backup destination must differ from the database');
if (!existsSync(source)) throw new Error('database file not found');
if (existsSync(target)) throw new Error('backup destination already exists');

mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, '', { flag: 'wx', mode: 0o600 });

let db: Database | undefined;
try {
  db = new Database(source, { strict: true });

  /* VACUUM INTO reads a consistent snapshot, including committed pages in the WAL. */
  db.query('VACUUM INTO ?').run(target);
} catch (error) {
  rmSync(target, { force: true });
  throw error;
} finally {
  db?.close();
}

const snapshot = new Database(target, { readonly: true, strict: true });
const result = snapshot.query('PRAGMA integrity_check').get() as { integrity_check: string };
snapshot.close();

if (result.integrity_check !== 'ok') {
  rmSync(target, { force: true });
  throw new Error('backup integrity check failed');
}

console.log('Backup saved to ' + target);
