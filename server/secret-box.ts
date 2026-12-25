import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { database } from './accounts';

/**
 * At-rest encryption for secrets stored in SQLite (code-env bot tokens,
 * OVH agent tokens — bug-hunt round 2 M12/L4).
 *
 * Key resolution, strongest first:
 *  1. MICAHOST_CONFIG_ENCRYPTION_KEY (64 hex chars = 32 bytes). Required
 *     in production by env-validation, so a DB/backup leak alone does not
 *     reveal secrets there.
 *  2. MICAHOST_SESSION_SECRET (>= 32 chars), hashed to 32 bytes.
 *  3. Dev only: a random key generated into shop_settings. This keeps
 *     plaintext out of rows/logs/dumps but does NOT protect against a
 *     full DB leak — production refuses this fallback (fail closed).
 *
 * Format: `enc:v1:<iv b64url>:<tag b64url>:<ciphertext b64url>` with the
 * caller-supplied AAD bound into AES-256-GCM, so a ciphertext copied to a
 * different row/key does not decrypt.
 */

const PREFIX = 'enc:v1:';
const DEV_KEY_SETTING = 'internal_secret_box_dev_key';
let devKeyCache: { db: ReturnType<typeof database>; key: Buffer } | null = null;

export function isEncryptedSecret(value: string): boolean {
  return value.startsWith(PREFIX);
}

function secretBoxKey(): Buffer {
  const configKey = (process.env.MICAHOST_CONFIG_ENCRYPTION_KEY ?? '').trim();
  if (/^[a-f0-9]{64}$/i.test(configKey)) return Buffer.from(configKey, 'hex');
  const sessionSecret = (process.env.MICAHOST_SESSION_SECRET ?? '').trim();
  if (sessionSecret.length >= 32) {
    return createHash('sha256').update(`micahost-secret-box:${sessionSecret}`).digest();
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'MICAHOST_CONFIG_ENCRYPTION_KEY (64 hex) is required to store secrets in production.',
    );
  }
  const db = database();
  if (devKeyCache?.db === db) return devKeyCache.key;
  const row = db.query<{ value: string }, [string]>(
    'SELECT value FROM shop_settings WHERE key = ?',
  ).get(DEV_KEY_SETTING);
  let hex = row?.value ?? '';
  if (!/^[a-f0-9]{64}$/i.test(hex)) {
    hex = randomBytes(32).toString('hex');
    db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO NOTHING`).run(DEV_KEY_SETTING, hex, Date.now());
    hex = db.query<{ value: string }, [string]>(
      'SELECT value FROM shop_settings WHERE key = ?',
    ).get(DEV_KEY_SETTING)?.value ?? hex;
  }
  const key = Buffer.from(hex, 'hex');
  devKeyCache = { db, key };
  return key;
}

export function encryptSecret(plaintext: string, aad: string): string {
  if (isEncryptedSecret(plaintext)) return plaintext;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secretBoxKey(), iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `${PREFIX}${iv.toString('base64url')}:${cipher.getAuthTag().toString('base64url')}:${ciphertext.toString('base64url')}`;
}

/** Decrypts `enc:v1:` values; legacy plaintext passes through unchanged so
 *  pre-encryption rows keep working until the migration sweep rewrites them. */
export function decryptSecret(stored: string, aad: string): string {
  if (!isEncryptedSecret(stored)) return stored;
  const [ivB64, tagB64, dataB64] = stored.slice(PREFIX.length).split(':');
  if (!ivB64 || !tagB64 || !dataB64) throw new Error('stored secret is corrupt');
  const decipher = createDecipheriv('aes-256-gcm', secretBoxKey(), Buffer.from(ivB64, 'base64url'));
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64url')),
    decipher.final(),
  ]).toString('utf8');
}
