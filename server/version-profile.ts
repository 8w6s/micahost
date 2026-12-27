import { gameEggById } from './games-catalog';

/**
 * Bughunt48: one resolver for the provisioned version / server type.
 *
 * Provisioning (shop.ts) builds the container env as: product cfg.env
 * first, legacy environmentJson only for keys cfg.env does not set,
 * per-service overrides (recipe/snap) replacing, egg defaults filling
 * the rest. The addon installer and .micasnap used the reverse order
 * for cfg.env vs environmentJson, so their version/loader profile
 * could disagree with the jar actually provisioned. Everything that
 * needs "which version/type is this service" goes through here.
 */

/** Env keys that ARE the provisioned version/type identity. Changing
 *  one without reinstalling (upgrade, snap import) flips the addon /
 *  micasnap profile while the jar/world stay on the old version. */
export const VERSION_IDENTITY_KEYS = [
  'MINECRAFT_VERSION',
  'SERVER_SOFTWARE',
  'LOADER',
  'MODE',
  'SERVER_JARFILE',
] as const;

export function isVersionIdentityKey(key: string): boolean {
  return (VERSION_IDENTITY_KEYS as readonly string[]).includes(key);
}

export interface ProvisionEnvConfig {
  eggId?: string | null;
  env?: string | null;
  environmentJson?: string | null;
}

const ENV_KEY_RE = /^[A-Z][A-Z0-9_]*$/;

function parseEnvLines(raw: string | null | undefined, into: Record<string, string>) {
  if (!raw) return;
  for (const entry of raw.split(/[\r\n,;]+/)) {
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const key = entry.slice(0, eq).trim();
    if (ENV_KEY_RE.test(key)) into[key] = entry.slice(eq + 1).trim();
  }
}

/** Resolved provision env, mirroring provisioning precedence:
 *  egg defaults < environmentJson (legacy) < cfg.env < overrides. */
export function resolvedProvisionEnv(
  cfg: ProvisionEnvConfig | null | undefined,
  overrides?: Iterable<readonly [string, string]>,
): Record<string, string> {
  const env: Record<string, string> = {};
  const egg = cfg?.eggId ? gameEggById(cfg.eggId) : null;
  for (const variable of egg?.variables ?? []) {
    if (ENV_KEY_RE.test(variable.envVariable)) {
      env[variable.envVariable] = variable.defaultValue;
    }
  }
  if (typeof cfg?.environmentJson === 'string') {
    try {
      const parsed = JSON.parse(cfg.environmentJson) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed)) {
          if (ENV_KEY_RE.test(key)
            && (typeof value === 'string' || typeof value === 'number'
              || typeof value === 'boolean')) {
            env[key] = String(value);
          }
        }
      }
    } catch { /* sanitized at save time; ignore if broken */ }
  }
  parseEnvLines(cfg?.env, env);
  if (overrides) {
    for (const [key, value] of overrides) {
      if (ENV_KEY_RE.test(key)) env[key] = value;
    }
  }
  return env;
}

/** Stable identity of the provisioned version/type for one product
 *  config: egg + resolved identity keys. Two plans with the same
 *  identity can upgrade in place; different identity would be a
 *  version/type switch, which no self-serve path performs. */
export function versionIdentity(cfg: ProvisionEnvConfig | null | undefined): string {
  if (!cfg?.eggId) return '';
  const env = resolvedProvisionEnv(cfg);
  const parts = VERSION_IDENTITY_KEYS
    .filter((key) => env[key] !== undefined)
    .map((key) => `${key}=${env[key].trim().toLowerCase()}`);
  return `egg:${cfg.eggId}|${parts.join('|')}`;
}

const SOFTWARE_LABELS: Record<string, string> = {
  paper: 'Paper', folia: 'Folia', purpur: 'Purpur',
  fabric: 'Fabric', forge: 'Forge', neoforge: 'NeoForge',
  vanilla: 'Vanilla', tmodloader: 'tModLoader',
};

/** Human label of what a game plan actually provisions, e.g.
 *  "Paper 26.3", "Fabric 26.3", "Terraria tModLoader". Null when the
 *  plan has no egg (caller falls back to its generic label). */
export function provisionedVersionLabel(
  cfg: ProvisionEnvConfig | null | undefined,
  overrides?: Iterable<readonly [string, string]>,
): string | null {
  if (!cfg?.eggId) return null;
  const egg = gameEggById(cfg.eggId);
  if (!egg) return null;
  const env = resolvedProvisionEnv(cfg, overrides);
  if (cfg.eggId === 'minecraft-paper') {
    const software = SOFTWARE_LABELS[(env.SERVER_SOFTWARE ?? 'paper').trim().toLowerCase()] ?? 'Paper';
    return `Minecraft ${software} ${env.MINECRAFT_VERSION ?? ''}`.trim();
  }
  if (cfg.eggId === 'minecraft-modded') {
    const loader = SOFTWARE_LABELS[(env.LOADER ?? 'fabric').trim().toLowerCase()] ?? 'Fabric';
    return `Minecraft ${loader} ${env.MINECRAFT_VERSION ?? ''}`.trim();
  }
  if (cfg.eggId === 'terraria') {
    const mode = SOFTWARE_LABELS[(env.MODE ?? 'vanilla').trim().toLowerCase()] ?? 'Vanilla';
    return `Terraria ${mode}`;
  }
  return egg.name;
}

/** Label from a raw provision_config JSON string (session/recipe rows
 *  carry the config as text). Null when unparseable or eggless. */
export function provisionedVersionLabelFromJson(
  raw: string | null | undefined,
): string | null {
  if (!raw) return null;
  try {
    const cfg = JSON.parse(raw) as Record<string, unknown>;
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return null;
    return provisionedVersionLabel({
      eggId: typeof cfg.eggId === 'string' ? cfg.eggId : null,
      env: typeof cfg.env === 'string' ? cfg.env : undefined,
      environmentJson: typeof cfg.environmentJson === 'string' ? cfg.environmentJson : undefined,
    });
  } catch {
    return null;
  }
}

/** Ux16: what a community recipe provisions, e.g. "Minecraft Folia
 *  1.21.4" — runtimeVersion is pinned into MINECRAFT_VERSION at parse
 *  time (bughunt48), variables may override software/loader/mode. The
 *  recipe card/detail/use surfaces print this so the buyer sees the
 *  version/type before paying, not just raw variable rows. */
export function recipeVersionLabel(payload: {
  baseEggId: string;
  runtimeVersion?: string;
  variables?: Record<string, string>;
}): string | null {
  const vars = { ...(payload.variables ?? {}) };
  if (!vars.MINECRAFT_VERSION && payload.runtimeVersion?.trim()) {
    vars.MINECRAFT_VERSION = payload.runtimeVersion.trim();
  }
  const env = Object.entries(vars)
    .filter(([key]) => isVersionIdentityKey(key))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n');
  const label = provisionedVersionLabel({ eggId: payload.baseEggId, env });
  if (!label) return null;
  // A recipe with no runtimeVersion and no version variable provisions
  // the egg default; the label already says that default.
  return label;
}
