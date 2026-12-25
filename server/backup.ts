import { backupDatabase } from './db-backup';

const args = process.argv.slice(2).filter((arg) => arg !== '--');
const targetArg = args[0];

if (!targetArg) {
  console.error('Usage: bun run db:backup -- <destination.sqlite>');
  process.exit(1);
}

const source = process.env.MICAHOST_DB ?? 'data/micahost.sqlite';
const { target, sizeBytes } = backupDatabase(source, targetArg);
console.log(`Backup saved to ${target} (${sizeBytes} bytes, integrity ok)`);
