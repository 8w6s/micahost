import { gameEggById } from './games-catalog';
import { hasShellMetacharacters, isBlockedContainerEnvKey } from './startup-quote';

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

/** Resolved provision env, mirroring provisioning (shop.ts) exactly:
 *  cfg.env entries first (trimmed whole, key/value spacing kept — a
 *  space around '=' makes the key unusable there), legacy
 *  environmentJson only for keys cfg.env does not name, per-service
 *  overrides replacing the first matching entry (shell-metachar
 *  values never reach the container), egg defaults filling the rest.
 *  Bughunt49: the label resolver used to trim keys/values and accept
 *  overrides provisioning drops, so it could name a version/type
 *  that was never provisioned. */
export function resolvedProvisionEnv(
  cfg: ProvisionEnvConfig | null | undefined,
  overrides?: Iterable<readonly [string, string]>,
): Record<string, string> {
  const envList: string[] = cfg?.env
    ? cfg.env.split(/[\r\n,;]+/).map((entry) => entry.trim()).filter(Boolean)
    : [];
  if (typeof cfg?.environmentJson === 'string' && cfg.environmentJson) {
    try {
      const parsed = JSON.parse(cfg.environmentJson) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const existingKeys = new Set(envList.map((entry) => entry.split('=')[0]));
        for (const [key, value] of Object.entries(parsed)) {
          if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && !existingKeys.has(key)
            && (typeof value === 'string' || typeof value === 'number'
              || typeof value === 'boolean')) {
            envList.push(`${key}=${String(value)}`);
          }
        }
      }
    } catch { /* sanitized at save time; ignore if broken */ }
  }
  if (overrides) {
    for (const [key, value] of overrides) {
      if (!ENV_KEY_RE.test(key) || isBlockedContainerEnvKey(key)
        || hasShellMetacharacters(value)) continue;
      // Replace every duplicate entry: a later duplicate would win when
      // the env record is built and silently swallow the override.
      for (let i = envList.length - 1; i >= 0; i -= 1) {
        if (envList[i].startsWith(`${key}=`)) envList.splice(i, 1);
      }
      envList.push(`${key}=${value}`);
    }
  }
  const egg = cfg?.eggId ? gameEggById(cfg.eggId) : null;
  if (egg) {
    const existingKeys = new Set(envList.map((entry) => entry.split('=')[0]));
    for (const variable of egg.variables) {
      if (ENV_KEY_RE.test(variable.envVariable)
        && !existingKeys.has(variable.envVariable)) {
        envList.push(`${variable.envVariable}=${variable.defaultValue}`);
      }
    }
  }
  const env: Record<string, string> = {};
  for (const entry of envList) {
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const key = entry.slice(0, eq);
    if (!ENV_KEY_RE.test(key) || isBlockedContainerEnvKey(key)) continue;
    env[key] = entry.slice(eq + 1);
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
    .map((key) => `${key}=${env[key]}`); // exact: profile/label checks are exact, identity must match
  return `egg:${cfg.eggId}|${parts.join('|')}`;
}

const SOFTWARE_LABELS: Record<string, string> = {
  paper: 'Paper', folia: 'Folia', purpur: 'Purpur',
  fabric: 'Fabric', forge: 'Forge', neoforge: 'NeoForge',
  vanilla: 'Vanilla', tmodloader: 'tModLoader',
};

/** Exact Minecraft version a buyer can join with (same rule as the
 *  addon installer profile). 'latest', empty and quoted values are
 *  not a version: Paper/Folia installs reject them and Purpur
 *  resolves 'latest' to a version the label cannot name. */
const MC_VERSION_RE = /^(?:[0-9]|[0-9](?!.*\.\.)[0-9A-Za-z._-]{0,18}[0-9A-Za-z])$/;

/** Human label of what a game plan actually provisions, e.g.
 *  "Minecraft Paper 26.3", "Minecraft Fabric 26.3",
 *  "Terraria tModLoader". Null when the plan has no egg or its
 *  identity values are not ones the installer accepts — bughunt49:
 *  unknown/mixed-case software/loader used to fall back to
 *  Paper/Fabric here while the install script rejects it (its
 *  case-match is lowercase-only), so the buying surfaces promised
 *  a server type that would never provision. Terraria is the
 *  exception: its install script installs vanilla for every MODE
 *  except exact 'tmodloader', so the label says Vanilla. */
export function provisionedVersionLabel(
  cfg: ProvisionEnvConfig | null | undefined,
  overrides?: Iterable<readonly [string, string]>,
): string | null {
  if (!cfg?.eggId) return null;
  const egg = gameEggById(cfg.eggId);
  if (!egg) return null;
  const env = resolvedProvisionEnv(cfg, overrides);
  if (cfg.eggId === 'minecraft-paper') {
    const software = env.SERVER_SOFTWARE || 'paper';
    if (!['paper', 'folia', 'purpur'].includes(software)) return null;
    if (!MC_VERSION_RE.test(env.MINECRAFT_VERSION ?? '')) return null;
    return `Minecraft ${SOFTWARE_LABELS[software]} ${env.MINECRAFT_VERSION}`;
  }
  if (cfg.eggId === 'minecraft-modded') {
    const loader = env.LOADER || 'fabric';
    if (!['fabric', 'forge', 'neoforge'].includes(loader)) return null;
    if (!MC_VERSION_RE.test(env.MINECRAFT_VERSION ?? '')) return null;
    return `Minecraft ${SOFTWARE_LABELS[loader]} ${env.MINECRAFT_VERSION}`;
  }
  if (cfg.eggId === 'terraria') {
    return env.MODE === 'tmodloader' ? 'Terraria tModLoader' : 'Terraria Vanilla';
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

export interface RecipeVersionPayload {
  baseEggId: string;
  runtimeVersion?: string;
  variables?: Record<string, string>;
}

function recipeIdentityVars(payload: RecipeVersionPayload): Record<string, string> {
  const vars = { ...(payload.variables ?? {}) };
  if (!vars.MINECRAFT_VERSION && payload.runtimeVersion?.trim()
    && (payload.baseEggId === 'minecraft-paper'
      || payload.baseEggId === 'minecraft-modded')) {
    vars.MINECRAFT_VERSION = payload.runtimeVersion.trim();
  }
  return vars;
}

/** Bughunt49: what a community recipe itself pins, e.g.
 *  "Minecraft Folia 1.21.4" when it pins both, "Minecraft 1.21.4"
 *  when it pins only the version. Ux16 filled the unpinned half
 *  from the egg default, but provisioning fills it from the chosen
 *  plan — a version-only recipe on a Folia plan provisions Folia,
 *  not the Paper the card claimed. Null when the recipe pins no
 *  version/type identity (the plan decides it all). */
export function recipeVersionLabel(
  payload: RecipeVersionPayload,
): string | null {
  const vars = recipeIdentityVars(payload);
  const version = vars.MINECRAFT_VERSION
    && MC_VERSION_RE.test(vars.MINECRAFT_VERSION)
    ? vars.MINECRAFT_VERSION : null;
  if (payload.baseEggId === 'minecraft-paper') {
    const software = vars.SERVER_SOFTWARE
      && ['paper', 'folia', 'purpur'].includes(vars.SERVER_SOFTWARE)
      ? SOFTWARE_LABELS[vars.SERVER_SOFTWARE] : null;
    if (software && version) return `Minecraft ${software} ${version}`;
    if (version) return `Minecraft ${version}`;
    if (software) return `Minecraft ${software}`;
    return null;
  }
  if (payload.baseEggId === 'minecraft-modded') {
    const loader = vars.LOADER
      && ['fabric', 'forge', 'neoforge'].includes(vars.LOADER)
      ? SOFTWARE_LABELS[vars.LOADER] : null;
    if (loader && version) return `Minecraft ${loader} ${version}`;
    if (version) return `Minecraft ${version}`;
    if (loader) return `Minecraft ${loader}`;
    return null;
  }
  if (payload.baseEggId === 'terraria') {
    if (vars.MODE === 'tmodloader') return 'Terraria tModLoader';
    if (vars.MODE === 'vanilla') return 'Terraria Vanilla';
    return null;
  }
  return null;
}

/** Bughunt49: the identity a recipe-use purchase actually
 *  provisions — plan config with the recipe's identity variables
 *  as overrides, exactly as provisioning resolves them. This is
 *  the label the plan option in recipe-use must carry; neither
 *  the plan label nor the recipe label alone is that identity. */
export function recipeProvisionedVersionLabel(
  payload: RecipeVersionPayload,
  cfg: ProvisionEnvConfig | null | undefined,
): string | null {
  if (!cfg?.eggId || cfg.eggId !== payload.baseEggId) return null;
  const vars = recipeIdentityVars(payload);
  const overrides = Object.entries(vars)
    .filter(([key]) => isVersionIdentityKey(key)) as Array<readonly [string, string]>;
  return provisionedVersionLabel(cfg, overrides);
}
