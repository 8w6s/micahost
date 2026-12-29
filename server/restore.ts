import { restoreDatabase, verifyDatabaseFile } from './db-backup';

/**
 * Restore a `db:backup` snapshot over the live database.
 *
 *   bun run db:restore -- <backup.sqlite> [--force] [--verify-only]
 *
 * Target is MICAHOST_DB (default data/micahost.sqlite). STOP the web+API
 * services first: restoring under a running panel leaves its open SQLite
 * handle pointing at the old file. With --force the current DB is first
 * snapshotted to `<db>.pre-restore-<timestamp>`.
 */

const args = process.argv.slice(2).filter((arg) => arg !== '--');
const force = args.includes('--force');
const verifyOnly = args.includes('--verify-only');
const backupArg = args.find((arg) => !arg.startsWith('--'));

if (!backupArg) {
  console.error('Usage: bun run db:restore -- <backup.sqlite> [--force] [--verify-only]');
  process.exit(1);
}

if (verifyOnly) {
  const { sizeBytes, tables } = verifyDatabaseFile(backupArg);
  console.log(`Backup OK: ${backupArg} (${sizeBytes} bytes, ${tables.length} tables, integrity ok)`);
  process.exit(0);
}

const target = process.env.MICAHOST_DB ?? 'data/micahost.sqlite';
const result = restoreDatabase(backupArg, target, { force });
for (const warning of result.warnings) console.error(`Warning: ${warning}`);
if (result.preRestoreSnapshot) {
  console.log(`Previous database snapshotted to ${result.preRestoreSnapshot}`);
}
console.log(`Restored ${backupArg} -> ${result.target} (${result.sizeBytes} bytes, integrity ok)`);
console.log('Start the services again and run: bun run smoke -- <base-url>');
