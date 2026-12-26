import { rotateAllStoredSecrets } from '../server/secret-box';

/**
 * `bun run secrets:rotate` — re-encrypt every stored secret under
 * MICAHOST_CONFIG_ENCRYPTION_KEY (decrypt also tries
 * MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS). Run after setting the new
 * key + previous key; exit 1 if any row could not be decrypted (those
 * rows are left untouched). Then remove PREVIOUS and restart.
 */
const report = rotateAllStoredSecrets();
console.log(`secrets:rotate rotated=${report.rotated} encryptedPlaintext=${report.encryptedPlaintext} failed=${report.failed}`);
for (const failure of report.failures) console.error(`  undecryptable: ${failure}`);
if (report.failed > 0) process.exit(1);
console.log('All stored secrets are under the current key; MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS can be removed.');
