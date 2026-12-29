import { randomBytes } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import type { MicaEgg, MicaEggVariable } from './mica-egg';

/**
 * Security round5: known default admin passwords.
 *
 * Several game eggs ship placeholder defaults (`doi-mat-khau-admin`,
 * `doi-mat-khau-rcon`, … — "change the password" in Vietnamese) and
 * provisioning used them verbatim when the plan config set nothing.
 * The panel has no startup-variable editor, so every such server
 * kept the publicly known password forever: ARK/DayZ/Project
 * Zomboid in-game admin, CS2 Source RCON on the published game port,
 * Valheim's join password. Admin-only ports being unpublished never
 * covered those.
 *
 * Provisioning now replaces a placeholder default with a unique
 * per-service secret, persisted in service_env_overrides so
 * reprovisioning reuses it and the owner panel can show it. A value
 * the plan config / recipe / snap already set (anything that is not
 * the placeholder) is left untouched.
 */

export const KNOWN_PLACEHOLDER_SECRET_PREFIX = 'doi-mat-khau';

export function isPlaceholderSecretVariable(
  variable: Pick<MicaEggVariable, 'envVariable' | 'defaultValue'>,
): boolean {
  return /(PASSWORD|PASSWD)/.test(variable.envVariable)
    && variable.defaultValue.startsWith(KNOWN_PLACEHOLDER_SECRET_PREFIX);
}

export function generateEggSecret(): string {
  /* Hex: shell-safe, satisfies every shipped min/max length rule,
     never starts with '-' (option-injection shaped). */
  return randomBytes(16).toString('hex');
}

type SecretDb = Pick<Database, 'query' | 'run'>;

/**
 * Ensure every placeholder-secret variable of `egg` has a unique
 * value in `envList` (mutated in place, provisioning order preserved:
 * an existing non-placeholder entry wins). Returns the keys whose
 * secret was generated or restored from the override store.
 */
export function ensureEggSecrets(
  db: SecretDb,
  serviceId: string,
  egg: MicaEgg | null | undefined,
  envList: string[],
): string[] {
  if (!egg) return [];
  const ensured: string[] = [];
  for (const variable of egg.variables) {
    if (!isPlaceholderSecretVariable(variable)) continue;
    const key = variable.envVariable;
    const idx = envList.findIndex((entry) => entry.startsWith(`${key}=`));
    const current = idx >= 0 ? envList[idx].slice(key.length + 1) : null;
    if (current && !current.startsWith(KNOWN_PLACEHOLDER_SECRET_PREFIX)) continue;
    let secret: string | null = null;
    try {
      db.run(`CREATE TABLE IF NOT EXISTS service_env_overrides (
        service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (service_id, key)
      )`);
      const stored = db.query<{ value: string }, [string, string]>(
        'SELECT value FROM service_env_overrides WHERE service_id = ? AND key = ?',
      ).get(serviceId, key);
      if (stored?.value
        && !stored.value.startsWith(KNOWN_PLACEHOLDER_SECRET_PREFIX)) {
        secret = stored.value;
      } else {
        secret = generateEggSecret();
        db.query(
          'INSERT OR REPLACE INTO service_env_overrides (service_id, key, value) VALUES (?, ?, ?)',
        ).run(serviceId, key, secret);
      }
    } catch {
      /* Override store unavailable: still never provision the known
         placeholder — a one-off secret beats a public password. */
      secret = generateEggSecret();
    }
    if (idx >= 0) envList[idx] = `${key}=${secret}`;
    else envList.push(`${key}=${secret}`);
    ensured.push(key);
  }
  return ensured;
}

/** Placeholder-secret variables of an egg, for owner-panel display. */
export function placeholderSecretKeys(egg: MicaEgg | null | undefined): string[] {
  return egg
    ? egg.variables.filter(isPlaceholderSecretVariable).map((v) => v.envVariable)
    : [];
}
