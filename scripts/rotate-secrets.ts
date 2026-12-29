import { existsSync } from 'node:fs';
import { databasePath } from '../server/accounts';
import { rotateAllStoredSecrets } from '../server/secret-box';

/**
 * `bun run secrets:rotate` — re-encrypt every stored secret under
 * MICAHOST_CONFIG_ENCRYPTION_KEY (decrypt also tries
 * MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS). Run after setting the new
 * key + previous key; exit 1 if any row could not be decrypted (those
 * rows are left untouched). Then remove PREVIOUS and restart.
 *
 * Đợt 17 guards: refuse when current == PREVIOUS (rotation would be a
 * no-op reported as success), refuse when the DB file does not exist
 * yet (a typo'd MICAHOST_DB used to create an empty DB, sweep zero
 * rows, and print "PREVIOUS can be removed" — bricking real secrets),
 * print the resolved DB path, run atomically (any failure rolls the
 * whole sweep back), and never bless removing PREVIOUS when zero
 * secrets were found while PREVIOUS is set.
 */
const current = (process.env.MICAHOST_CONFIG_ENCRYPTION_KEY ?? '').trim();
const previous = (process.env.MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS ?? '').trim();
if (!/^[a-f0-9]{64}$/i.test(current)) {
  console.error('secrets:rotate: MICAHOST_CONFIG_ENCRYPTION_KEY (64 hex) must be set to the current key first; refusing to rotate under a session/dev fallback key.');
  process.exit(1);
}
if (previous && previous.toLowerCase() === current.toLowerCase()) {
  console.error('secrets:rotate: MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS equals the current key; rotation would change nothing. Set PREVIOUS to the OLD key.');
  process.exit(1);
}
const dbPath = databasePath();
if (dbPath !== ':memory:' && !existsSync(dbPath)) {
  console.error(`secrets:rotate: database file does not exist: ${dbPath}`);
  console.error('Refusing to create a fresh empty DB and report success. Check MICAHOST_DB / working directory.');
  process.exit(1);
}
console.log(`secrets:rotate: database ${dbPath}`);
const report = rotateAllStoredSecrets({ atomic: true });
console.log(`secrets:rotate rotated=${report.rotated} encryptedPlaintext=${report.encryptedPlaintext} failed=${report.failed}${report.rolledBack ? ' (rolled back: no rows changed)' : ''}`);
for (const failure of report.failures) console.error(`  undecryptable: ${failure}`);
if (report.failed > 0) {
  console.error('secrets:rotate: DO NOT remove MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS; fix the failures above first.');
  process.exit(1);
}
if (previous && report.rotated + report.encryptedPlaintext === 0) {
  console.error('secrets:rotate: zero stored secrets found while PREVIOUS is set — this is probably the wrong database. NOT safe to remove PREVIOUS.');
  process.exit(1);
}
console.log('All stored secrets are under the current key; MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS can be removed.');
