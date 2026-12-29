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
  if (previous) {
    // Rotation half-configured: silently falling through to the
    // session/dev key would encrypt new secrets under a different key
    // than the operator believes, splitting the keyspace.
    throw new Error(
      'MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS is set but MICAHOST_CONFIG_ENCRYPTION_KEY is missing; refusing to fall back to a different key.',
    );
  }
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
  // Pin the v1 wire format: 12-byte IV, 16-byte GCM tag, canonical
  // base64url. Buffer.from(..., 'base64url') silently ignores junk
  // characters, and some runtimes accept truncated auth tags — a
  // shortened tag must never verify at reduced strength.
  const b64url = /^[A-Za-z0-9_-]*$/;
  const iv = Buffer.from(ivB64, 'base64url');
  const tag = Buffer.from(tagB64, 'base64url');
  if (!b64url.test(ivB64) || !b64url.test(tagB64) || !b64url.test(dataB64)
    || iv.length !== 12 || tag.length !== 16) {
    throw new Error('stored secret is corrupt');
  }
  let lastError: unknown = null;
  for (const key of secretBoxKeys()) {
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
      decipher.setAAD(Buffer.from(aad, 'utf8'));
      decipher.setAuthTag(tag);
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
  // M7 (bughunt11): never overwrite an undecryptable stored ciphertext
  // with blank/masked input — that destroys recoverability once the
  // correct key is restored. Providing a fresh secret is allowed.
  let stored: Record<string, unknown> = {};
  try {
    const row = database().query<{ value: string }, [string]>(
      'SELECT value FROM shop_settings WHERE key = ?').get(settingKey);
    if (row) stored = JSON.parse(row.value) as Record<string, unknown>;
  } catch { stored = {}; }
  for (const field of secretFields) {
    const raw = out[field];
    const prev = stored[field];
    if (typeof prev === 'string' && isEncryptedSecret(prev)) {
      let decryptable = true;
      try { decryptSecret(prev, `setting:${settingKey}:${field}`); } catch { decryptable = false; }
      if (!decryptable) {
        if (typeof raw !== 'string' || !raw || raw.includes('••••') || raw === prev) {
          throw new Error(
            `Stored secret ${settingKey}.${field} cannot be decrypted with the current key; `
            + 'refusing to overwrite it. Restore MICAHOST_CONFIG_ENCRYPTION_KEY(_PREVIOUS) or enter a fresh secret.');
        }
      } else if (raw === prev) {
        continue; // already the stored ciphertext; do not double-encrypt
      }
    }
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
      // M7: fail loud instead of blanking — a blanked secret silently
      // overwrites ciphertext on the next keep-secret save.
      out[field] = decryptSecret(raw, `setting:${settingKey}:${field}`);
    } else {
      hadPlaintextSecret = true;
    }
  }
  return { value: out as T, hadPlaintextSecret };
}

/* ------------------------------------------------------------------ */
/* Rotation sweep (M7 bughunt11)                                       */
/* ------------------------------------------------------------------ */

export interface SecretRotationReport {
  rotated: number;
  encryptedPlaintext: number;
  failed: number;
  failures: string[];
  /** Atomic mode only: failures rolled every write back. */
  rolledBack?: boolean;
}

/**
 * shop_settings keys whose named fields hold secrets (keep in sync
 * with payments.ts / card-topup.ts / ovhcloud.ts / proxmox.ts /
 * notifications.ts writers). Used to encrypt legacy plaintext rows.
 */
const KNOWN_SETTING_SECRET_FIELDS: Record<string, string[]> = {
  sepay_settings: ['webhook_token'],
  crypto_settings: ['nowpayments_api_key', 'nowpayments_ipn_secret'],
  paypal_settings: ['client_secret'],
  // Round11: the retained previous PayPal config (payments.ts) was
  // missing here, so a legacy plaintext client_secret survived the
  // sweep (encrypted rows rotated via the generic enc: path).
  paypal_settings_previous: ['client_secret'],
  card_topup_settings_v1: ['api_key', 'callback_secret'],
  card_hash_pepper_v1: ['pepper'],
  ovhcloud_settings: ['appSecret', 'consumerKey'],
  proxmox_api_config: ['tokenSecret'],
  internal_vnc_hmac_secret: ['secret'],
  internal_guest_link_hmac_secret: ['secret'],
  internal_otp_hmac_key: ['secret'],
  smtp_config: ['password'],
};

/**
 * Re-encrypt every stored secret under the current key (decrypt tries
 * current then PREVIOUS). Covers shop_settings JSON secret fields,
 * code-env secrets, per-service generated egg secrets, OVH
 * provisioning agent tokens, node token rotations and infra node
 * auth tokens (plaintext legacy rows are encrypted in place).
 * Undecryptable rows are left untouched and
 * reported — never blanked. Safe to run on every boot; also exposed
 * as `bun run secrets:rotate` for operator-driven rotation.
 */
export function rotateAllStoredSecrets(options: { atomic?: boolean } = {}): SecretRotationReport {
  if (options.atomic) {
    // Đợt 17 (operator CLI): all-or-nothing. A sweep that encrypted
    // plaintext legacy rows under the new key but failed on rows
    // still under a forgotten PREVIOUS left a half-rotated DB that
    // reverting env could no longer decrypt. Roll back on any failure.
    const db = database();
    let report: SecretRotationReport = { rotated: 0, encryptedPlaintext: 0, failed: 0, failures: [] };
    const run = db.transaction(() => {
      report = rotateAllStoredSecrets();
      if (report.failed > 0) throw new Error('__rotate_rollback__');
    });
    try {
      run.immediate();
    } catch (error) {
      if (!(error instanceof Error) || error.message !== '__rotate_rollback__') throw error;
      return { ...report, rotated: 0, encryptedPlaintext: 0, rolledBack: true };
    }
    return report;
  }
  const db = database();
  const report: SecretRotationReport = { rotated: 0, encryptedPlaintext: 0, failed: 0, failures: [] };
  const tableExists = (name: string) => Boolean(db.query<{ name: string }, [string]>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  // Re-encrypt without counting yet: a value only counts once its
  // compare-and-swap UPDATE lands. The sweep may run while the server
  // is live (secrets:rotate), so every UPDATE is guarded by the exact
  // value that was read — a token/settings change racing the sweep
  // must win, never be overwritten by the stale re-encryption (which
  // could resurrect a just-revoked token).
  const rotateValue = (stored: string, aad: string, label: string): string | null => {
    if (!stored) return null;
    try {
      return rotateSecretValue(stored, aad);
    } catch {
      report.failed += 1;
      report.failures.push(label);
      return null;
    }
  };
  const countApplied = (storedValues: string[]) => {
    for (const stored of storedValues) {
      if (isEncryptedSecret(stored)) report.rotated += 1;
      else report.encryptedPlaintext += 1;
    }
  };
  const countConflict = (labels: string[]) => {
    for (const label of labels) {
      report.failed += 1;
      report.failures.push(label);
    }
  };

  if (tableExists('shop_settings')) {
    const rows = db.query<{ key: string; value: string }, []>(
      'SELECT key, value FROM shop_settings').all();
    for (const row of rows) {
      // Round11: the OTP HMAC key was stored as bare hex (not JSON),
      // so the JSON sweep below skipped it and it stayed plaintext
      // through a rotation. Wrap it as {secret: enc:v1:…} preserving
      // the value, like accounts.ts migrates it on OTP use.
      if (row.key === 'internal_otp_hmac_key' && /^[a-f0-9]{64}$/i.test(row.value.trim())) {
        const label = 'internal_otp_hmac_key.secret';
        const next = rotateValue(row.value.trim(), 'setting:internal_otp_hmac_key:secret', label);
        if (next) {
          const res = db.query('UPDATE shop_settings SET value = ?, updated_at = ? WHERE key = ? AND value = ?')
            .run(JSON.stringify({ secret: next }), Date.now(), row.key, row.value);
          if (res.changes > 0) countApplied([row.value.trim()]);
          else countConflict([label]);
        }
        continue;
      }
      let parsed: unknown;
      try { parsed = JSON.parse(row.value); } catch { continue; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const obj = parsed as Record<string, unknown>;
      const applied: string[] = [];
      const labels: string[] = [];
      // Đợt 17: legacy plaintext in KNOWN secret fields must be
      // encrypted by the sweep too (comment above promised it, code
      // skipped non-ciphertext). Unknown fields stay untouched so a
      // non-secret string is never rewritten.
      const knownPlaintextFields = KNOWN_SETTING_SECRET_FIELDS[row.key] ?? [];
      for (const [field, raw] of Object.entries(obj)) {
        if (typeof raw !== 'string' || !raw) continue;
        if (!isEncryptedSecret(raw) && !knownPlaintextFields.includes(field)) continue;
        const next = rotateValue(raw, `setting:${row.key}:${field}`, `${row.key}.${field}`);
        if (next) { obj[field] = next; applied.push(raw); labels.push(`${row.key}.${field}`); }
      }
      if (applied.length) {
        const res = db.query('UPDATE shop_settings SET value = ?, updated_at = ? WHERE key = ? AND value = ?')
          .run(JSON.stringify(obj), Date.now(), row.key, row.value);
        if (res.changes > 0) countApplied(applied);
        else countConflict(labels);
      }
    }
  }
  if (tableExists('service_code_env')) {
    const rows = db.query<{ service_id: string; key: string; value: string }, []>(
      "SELECT service_id, key, value FROM service_code_env WHERE is_secret = 1 AND value <> ''").all();
    for (const row of rows) {
      const label = `code-env:${row.service_id}:${row.key}`;
      const next = rotateValue(row.value, label, label);
      if (next) {
        const res = db.query('UPDATE service_code_env SET value = ? WHERE service_id = ? AND key = ? AND value = ?')
          .run(next, row.service_id, row.key, row.value);
        if (res.changes > 0) countApplied([row.value]);
        else countConflict([label]);
      }
    }
  }
  if (tableExists('service_generated_secrets')) {
    // Round11: per-service generated egg passwords (RCON/admin) were
    // missing from the sweep — dropping PREVIOUS after a "successful"
    // rotation bricked every stored service password. AAD must match
    // shop.ts serviceSecretAad.
    const rows = db.query<{ service_id: string; key: string; value_enc: string }, []>(
      "SELECT service_id, key, value_enc FROM service_generated_secrets WHERE value_enc <> ''").all();
    for (const row of rows) {
      const label = `service-secret:${row.service_id}:${row.key}`;
      const next = rotateValue(row.value_enc, label, label);
      if (next) {
        const res = db.query(
          'UPDATE service_generated_secrets SET value_enc = ?, updated_at = ? WHERE service_id = ? AND key = ? AND value_enc = ?')
          .run(next, Date.now(), row.service_id, row.key, row.value_enc);
        if (res.changes > 0) countApplied([row.value_enc]);
        else countConflict([label]);
      }
    }
  }
  if (tableExists('ovh_provisioning')) {
    const rows = db.query<{ id: string; agent_token: string }, []>(
      "SELECT id, agent_token FROM ovh_provisioning WHERE agent_token <> ''").all();
    for (const row of rows) {
      const label = `ovh-provisioning:${row.id}`;
      const next = rotateValue(row.agent_token, label, label);
      if (next) {
        const res = db.query('UPDATE ovh_provisioning SET agent_token = ? WHERE id = ? AND agent_token = ?')
          .run(next, row.id, row.agent_token);
        if (res.changes > 0) countApplied([row.agent_token]);
        else countConflict([label]);
      }
    }
  }
  if (tableExists('node_token_rotations')) {
    const rows = db.query<{ node_id: string; pending_token: string; previous_token: string }, []>(
      'SELECT node_id, pending_token, previous_token FROM node_token_rotations').all();
    for (const row of rows) {
      for (const field of ['pending_token', 'previous_token'] as const) {
        const label = `node-rotation:${row.node_id}.${field}`;
        const next = rotateValue(row[field], `node-rotation:${row.node_id}`, label);
        if (next) {
          const res = db.query(`UPDATE node_token_rotations SET ${field} = ? WHERE node_id = ? AND ${field} = ?`)
            .run(next, row.node_id, row[field]);
          if (res.changes > 0) countApplied([row[field]]);
          else countConflict([label]);
        }
      }
    }
  }
  if (tableExists('infra_nodes')) {
    const rows = db.query<{ id: string; auth_token: string }, []>(
      "SELECT id, auth_token FROM infra_nodes WHERE auth_token <> ''").all();
    for (const row of rows) {
      const label = `infra-node:${row.id}`;
      const next = rotateValue(row.auth_token, label, label);
      if (next) {
        const res = db.query('UPDATE infra_nodes SET auth_token = ? WHERE id = ? AND auth_token = ?')
          .run(next, row.id, row.auth_token);
        if (res.changes > 0) countApplied([row.auth_token]);
        else countConflict([label]);
      }
    }
  }
  if (tableExists('proxmox_provision_jobs')) {
    // Đợt 17: in-flight jobs carry ciPassword (root credential)
    // encrypted in input_json; skipping them bricked the job when
    // PREVIOUS was removed after a "successful" rotation.
    const rows = db.query<{ id: string; input_json: string }, []>(
      "SELECT id, input_json FROM proxmox_provision_jobs WHERE status IN ('starting', 'running')").all();
    for (const row of rows) {
      let parsed: unknown;
      try { parsed = JSON.parse(row.input_json); } catch { continue; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const obj = parsed as Record<string, unknown>;
      const raw = obj.ciPassword;
      if (typeof raw !== 'string' || !raw) continue;
      const label = `proxmox-provision-job:${row.id}.ciPassword`;
      const next = rotateValue(raw, 'setting:proxmox_provision_job:ciPassword', label);
      if (!next) continue;
      obj.ciPassword = next;
      const res = db.query('UPDATE proxmox_provision_jobs SET input_json = ? WHERE id = ? AND input_json = ?')
        .run(JSON.stringify(obj), row.id, row.input_json);
      if (res.changes > 0) countApplied([raw]);
      else countConflict([label]);
    }
  }
  return report;
}

/** Infra node auth token at-rest helpers (AAD bound to node id). */
export function encryptInfraNodeToken(nodeId: string, token: string): string {
  return token ? encryptSecret(token, `infra-node:${nodeId}`) : '';
}
export function decryptInfraNodeToken(nodeId: string, stored: string): string {
  return stored ? decryptSecret(stored, `infra-node:${nodeId}`) : '';
}
