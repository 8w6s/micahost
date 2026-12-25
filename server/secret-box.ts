import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { database } from './accounts';
import { isProductionEnv } from './env-validation';

/**
 * At-rest encryption for secrets stored in SQLite (code-env bot tokens,
 * OVH agent tokens, payment/SMTP/Proxmox settings secrets — M11).
 *
 * Key resolution, strongest first:
 *  1. MICAHOST_CONFIG_ENCRYPTION_KEY (64 hex chars = 32 bytes). Required
 *     in production by env-validation, so a DB/backup leak alone does not
 *     reveal secrets there. A malformed value FAILS CLOSED instead of
 *     silently falling back (fixing a typo later would brick ciphertexts).
 *  2. MICAHOST_SESSION_SECRET (>= 32 chars), hashed to 32 bytes.
 *  3. Dev only: a random key generated into shop_settings. This keeps
 *     plaintext out of rows/logs/dumps but does NOT protect against a
 *     full DB leak — production refuses this fallback (fail closed).
 *
 * Rotation: set MICAHOST_CONFIG_ENCRYPTION_KEY to the new key and
 * MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS to the old one; decrypt tries
 * current then previous, encrypt always uses current. Re-encrypt rows
 * with rotateSecretValue() (settings/code-env migrate lazily on write),
 * then drop the previous key.
 *
 * Format: `enc:v1:<iv b64url>:<tag b64url>:<ciphertext b64url>` with the
 * caller-supplied AAD bound into AES-256-GCM, so a ciphertext copied to a
 * different row/key does not decrypt. Encryption NEVER passes through a
 * plaintext that merely starts with `enc:v1:` — such a user token is
 * encrypted like any other value and round-trips exactly.
 */

const PREFIX = 'enc:v1:';
const DEV_KEY_SETTING = 'internal_secret_box_dev_key';
let devKeyCache: { db: ReturnType<typeof database>; key: Buffer } | null = null;

export function isEncryptedSecret(value: string): boolean {
  return value.startsWith(PREFIX);
}

function configKeyFromEnv(name: string): Buffer | null {
  const raw = (process.env[name] ?? '').trim();
  if (!raw) return null;
  if (!/^[a-f0-9]{64}$/i.test(raw)) {
    throw new Error(`${name} is set but is not 64 hex chars; refusing to fall back to a different key.`);
  }
  return Buffer.from(raw, 'hex');
}

function secretBoxKeys(): Buffer[] {
  const current = configKeyFromEnv('MICAHOST_CONFIG_ENCRYPTION_KEY');
  const previous = configKeyFromEnv('MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS');
  if (current) return previous ? [current, previous] : [current];
  const sessionSecret = (process.env.MICAHOST_SESSION_SECRET ?? '').trim();
  if (sessionSecret.length >= 32) {
    return [createHash('sha256').update(`micahost-secret-box:${sessionSecret}`).digest()];
  }
  if (isProductionEnv()) {
    throw new Error(
      'MICAHOST_CONFIG_ENCRYPTION_KEY (64 hex) is required to store secrets in production.',
    );
  }
  const db = database();
  if (devKeyCache?.db === db) return [devKeyCache.key];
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
  return [key];
}

export function encryptSecret(plaintext: string, aad: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secretBoxKeys()[0], iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return `${PREFIX}${iv.toString('base64url')}:${cipher.getAuthTag().toString('base64url')}:${ciphertext.toString('base64url')}`;
}

/** Decrypts `enc:v1:` values; legacy plaintext passes through unchanged so
 *  pre-encryption rows keep working until the migration sweep rewrites them. */
export function decryptSecret(stored: string, aad: string): string {
  if (!isEncryptedSecret(stored)) return stored;
  const parts = stored.slice(PREFIX.length).split(':');
  // Empty plaintext encrypts to an empty ciphertext segment — allow it.
  if (parts.length !== 3 || !parts[0] || !parts[1]) {
    throw new Error('stored secret is corrupt');
  }
  const [ivB64, tagB64, dataB64] = parts;
  let lastError: unknown = null;
  for (const key of secretBoxKeys()) {
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64url'));
      decipher.setAAD(Buffer.from(aad, 'utf8'));
      decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
      return Buffer.concat([
        decipher.update(Buffer.from(dataB64, 'base64url')),
        decipher.final(),
      ]).toString('utf8');
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('stored secret is corrupt');
}

/** Re-encrypt a stored value under the current key (rotation sweep). */
export function rotateSecretValue(stored: string, aad: string): string {
  return encryptSecret(decryptSecret(stored, aad), aad);
}

/* ------------------------------------------------------------------ */
/* shop_settings JSON secrets                                          */
/* ------------------------------------------------------------------ */

/**
 * Encrypt/decrypt named string fields inside a settings JSON object.
 * AAD binds each field to its setting key + field name. Decrypt is
 * tolerant of legacy plaintext (returned as-is; callers rewrite on save
 * or lazy-migrate). Encrypt always encrypts, even `enc:v1:`-looking
 * plaintext, and leaves empty strings empty.
 */
export function encryptSettingSecrets<T extends Record<string, unknown>>(
  settingKey: string,
  value: T,
  secretFields: string[],
): T {
  const out: Record<string, unknown> = { ...value };
  for (const field of secretFields) {
    const raw = out[field];
    if (typeof raw === 'string' && raw) {
      out[field] = encryptSecret(raw, `setting:${settingKey}:${field}`);
    }
  }
  return out as T;
}

export function decryptSettingSecrets<T extends Record<string, unknown>>(
  settingKey: string,
  value: T,
  secretFields: string[],
): { value: T; hadPlaintextSecret: boolean } {
  const out: Record<string, unknown> = { ...value };
  let hadPlaintextSecret = false;
  for (const field of secretFields) {
    const raw = out[field];
    if (typeof raw !== 'string' || !raw) continue;
    if (isEncryptedSecret(raw)) {
      try {
        out[field] = decryptSecret(raw, `setting:${settingKey}:${field}`);
      } catch {
        out[field] = '';
      }
    } else {
      hadPlaintextSecret = true;
    }
  }
  return { value: out as T, hadPlaintextSecret };
}
