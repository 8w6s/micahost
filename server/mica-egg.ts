import {
  isBlockedContainerEnvKey, startupUnsafePlaceholderContext,
} from './startup-quote';
import { looksSecretEnvKey } from './secret-detect';

/**
 * Mica Egg — Micahost's own game-server recipe format.
 *
 * Design goals:
 * - Compatible with Pterodactyl eggs (PTDL_v2): import an existing egg and
 *   it runs on Mica; export a Mica Egg and Pterodactyl can read it back.
 * - Creative extensions Pterodactyl does not have, namespaced under `mica`
 *   so they never break Pterodactyl compatibility:
 *   category/icon/color/tags for the storefront, resource presets,
 *   named ports, health checks, console done/color rules, file templates,
 *   backup paths, plugin/mod/modpack feature flags, update channels.
 */

export interface MicaEggVariable {
  name: string;
  description: string;
  envVariable: string;
  defaultValue: string;
  userViewable: boolean;
  userEditable: boolean;
  rules: string;
}

export interface MicaEggPort {
  name: string;
  protocol: 'tcp' | 'udp' | 'both';
  primary?: boolean;
  description?: string;
}

export interface MicaEgg {
  /** Always "mica-egg/1" for this schema revision. */
  schema: 'mica-egg/1';
  id: string;
  name: string;
  author: string;
  description: string;
  /** Docker images keyed by label, same shape as Pterodactyl. */
  dockerImages: Record<string, string>;
  startup: string;
  stopCommand: string;
  configFiles: Record<string, unknown>;
  installScript: string;
  installContainer: string;
  installEntrypoint: string;
  variables: MicaEggVariable[];
  fileDenylist: string[];
  mica: {
    category: 'minecraft' | 'game' | 'bot' | 'web' | 'voice' | 'other';
    icon: string;
    color: string;
    tags: string[];
    runtime: { engine: string; versions: string[] };
    resourcePresets: Array<{ name: string; cpu: number; ramMb: number; diskMb: number }>;
    ports: MicaEggPort[];
    health: { type: 'console' | 'tcp' | 'http' | 'none'; donePatterns: string[]; timeoutSeconds: number };
    console: { commandPrefix: string; colorRules: Array<{ pattern: string; color: string }> };
    files: { templates: Record<string, string>; backupPaths: string[] };
    features: { plugins: boolean; mods: boolean; modpacks: boolean; databases: boolean; schedules: boolean };
    update: { channel: 'stable' | 'beta' | 'manual'; source: string };
  };
}

const slug = (value: string) =>
  value.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64) || 'egg';

const str = (v: unknown, fallback = '') => (typeof v === 'string' ? v : fallback);
const bool = (v: unknown, fallback = false) => (typeof v === 'boolean' ? v : fallback);
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

export function defaultMicaExtensions(partial?: Partial<MicaEgg['mica']>): MicaEgg['mica'] {
  return {
    category: partial?.category ?? 'game',
    icon: partial?.icon ?? 'gamepad',
    color: partial?.color ?? '#38bdf8',
    tags: partial?.tags ?? [],
    runtime: partial?.runtime ?? { engine: 'custom', versions: [] },
    resourcePresets: partial?.resourcePresets ?? [],
    ports: partial?.ports ?? [{ name: 'Game', protocol: 'tcp', primary: true }],
    health: partial?.health ?? { type: 'console', donePatterns: ['Done'], timeoutSeconds: 300 },
    console: partial?.console ?? { commandPrefix: '', colorRules: [] },
    files: partial?.files ?? { templates: {}, backupPaths: [] },
    features: partial?.features ?? { plugins: false, mods: false, modpacks: false, databases: false, schedules: false },
    update: partial?.update ?? { channel: 'manual', source: '' },
  };
}

/** Import a Pterodactyl egg (PTDL_v1/v2 JSON) into a Mica Egg. */
export function importPterodactylEgg(raw: unknown): MicaEgg {
  const egg = record(raw);
  const config = record(egg.config);
  const startupCfg = record(config.startup);
  const scripts = record(egg.scripts);
  const installation = record(scripts.installation);
  const images = record(egg.docker_images);
  const dockerImages: Record<string, string> = {};
  for (const [label, image] of Object.entries(images).slice(0, 16)) {
    if (typeof image === 'string' && image && image.length <= 256) dockerImages[label.slice(0, 64)] = image;
  }
  if (!Object.keys(dockerImages).length && typeof egg.docker_image === 'string') {
    dockerImages.Default = egg.docker_image;
  }
  const scalar = (v: unknown) => typeof v === 'string' ? v
    : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '';
  const variables: MicaEggVariable[] = (Array.isArray(egg.variables) ? egg.variables.slice(0, 64) : []).map((item) => {
    const v = record(item);
    return {
      name: str(v.name).slice(0, 128),
      description: str(v.description).slice(0, 1024),
      envVariable: str(v.env_variable),
      defaultValue: scalar(v.default_value).slice(0, 4096),
      userViewable: bool(v.user_viewable, true),
      userEditable: bool(v.user_editable, true),
      rules: str(v.rules, 'nullable|string').slice(0, 512),
    };
  }).filter((v) => v.envVariable);
  const done = startupCfg.done;
  const donePatterns = Array.isArray(done) ? done.filter((d): d is string => typeof d === 'string')
    : typeof done === 'string' && done ? [done] : ['Done'];
  const micaRaw = record(egg.mica);
  return {
    schema: 'mica-egg/1',
    id: slug(str(egg.name, 'egg')),
    name: str(egg.name, 'Untitled Egg'),
    author: str(egg.author),
    description: str(egg.description),
    dockerImages,
    startup: str(egg.startup),
    stopCommand: str(config.stop, 'stop'),
    configFiles: record(config.files),
    installScript: str(installation.script),
    installContainer: str(installation.container, 'alpine:3.19@sha256:6baf43584bcb78f2e5847d1de515f23499913ac9f12bdf834811a3145eb11ca1'),
    installEntrypoint: str(installation.entrypoint, 'ash'),
    variables,
    fileDenylist: Array.isArray(egg.file_denylist)
      ? egg.file_denylist.filter((f): f is string => typeof f === 'string' && f.length <= 256).slice(0, 64) : [],
    mica: defaultMicaExtensions(micaRaw as Partial<MicaEgg['mica']>),
  };
}

/** Export a Mica Egg back to Pterodactyl PTDL_v2 JSON. Mica extensions ride
 *  along under `mica`, which Pterodactyl ignores but Mica re-imports. */
export function exportPterodactylEgg(egg: MicaEgg): Record<string, unknown> {
  return {
    _comment: 'Exported from Micahost (Mica Egg).',
    meta: { version: 'PTDL_v2', update_url: null },
    exported_at: new Date().toISOString(),
    name: egg.name,
    author: egg.author,
    description: egg.description,
    features: [
      ...(egg.mica.features.plugins ? ['eula'] : []),
    ],
    docker_images: egg.dockerImages,
    file_denylist: egg.fileDenylist,
    startup: egg.startup,
    config: {
      files: egg.configFiles,
      startup: { done: egg.mica.health.donePatterns },
      logs: {},
      stop: egg.stopCommand,
    },
    scripts: {
      installation: {
        script: egg.installScript,
        container: egg.installContainer,
        entrypoint: egg.installEntrypoint,
      },
    },
    variables: egg.variables.map((v) => ({
      name: v.name,
      description: v.description,
      env_variable: v.envVariable,
      default_value: v.defaultValue,
      user_viewable: v.userViewable,
      user_editable: v.userEditable,
      rules: v.rules,
    })),
    mica: egg.mica,
  };
}


/** Secret-looking variable: value must never be a shared egg default.
 *  RCON_PORT / SERVER_NAME etc. are not secrets despite the prefix.
 *  Round8: shared detector (secret-detect.ts) — SIGNING_KEY /
 *  WEBHOOK_URL / DATABASE_URL / DB_PASS used to pass here while other
 *  surfaces masked them. An explicit `secret` rule wins over the
 *  suffix exemption too. */
export function isSecretLookingVariable(
  variable: Pick<MicaEggVariable, 'envVariable' | 'rules'>,
): boolean {
  if ((variable.rules ?? '').split('|').map((r) => r.trim()).includes('secret')) return true;
  return looksSecretEnvKey(variable.envVariable);
}

/** Password-like variable eligible for per-service generation. Tokens
 *  and API keys are customer-supplied credentials — never invented. */
export function isPasswordLikeVariable(
  variable: Pick<MicaEggVariable, 'envVariable' | 'rules'>,
): boolean {
  const key = variable.envVariable.toUpperCase();
  if (/(^|_)(PORT|NAME|USER|USERNAME)$/.test(key)) return false;
  return /(PASSWORD|PASSWD)/.test(key);
}

const KNOWN_DEFAULT_SECRET_RE = /^(doi-mat-khau|changeme|change-me|password|passwd|admin|letmein|secret|default|placeholder|example|your[-_]|test|demo|1234|123456|12345678|qwerty|micahost|server|welcome|p@ssw0rd)/;

/** Placeholder / known-default password values shipped in eggs or
 *  product config (doi-mat-khau-*, changeme, admin, ...). Provisioning
 *  replaces these with a per-service random secret. */
export function isKnownDefaultSecret(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return false;
  return KNOWN_DEFAULT_SECRET_RE.test(normalized)
    || /^(.)\1{5,}$/.test(normalized);
}

/** True when provisioning must supply a generated secret for this
 *  variable: a required password left empty, or any password-like
 *  variable still carrying a placeholder/known default. A nullable
 *  empty join password stays empty (public server by choice). */
export function variableNeedsGeneratedSecret(
  variable: Pick<MicaEggVariable, 'envVariable' | 'rules'>,
  value: string,
): boolean {
  if (!isPasswordLikeVariable(variable)) return false;
  if (isKnownDefaultSecret(value)) return true;
  const required = (variable.rules ?? '').split('|').map((r) => r.trim()).includes('required');
  return required && !value.trim();
}

const EGG_LIMITS = {
  name: 128,
  author: 256,
  description: 4096,
  startup: 4096,
  stopCommand: 500,
  installScript: 256 * 1024,
  images: 16,
  image: 256,
  variables: 64,
  configFiles: 32,
  denylist: 64,
  ports: 16,
  tags: 32,
  templates: 32,
  templateBytes: 256 * 1024,
  colorRules: 32,
  donePatterns: 16,
} as const;

function isSafeRegex(pattern: string): boolean {
  if (pattern.length > 256) return false;
  /* Reject classic catastrophic-backtracking shapes: nested quantifiers. */
  if (/\([^)]*[+*][^)]*\)[+*{]/.test(pattern)) return false;
  try {
    /* Eggs may carry a leading (?i) inline flag (valid in PTDL/other
       engines); JS RegExp takes it as a flag instead. */
    new RegExp(pattern.replace(/^\(\?i\)/, ''), pattern.startsWith('(?i)') ? 'i' : undefined);
    return true;
  } catch {
    return false;
  }
}

/* Security round5 helpers: paths an egg may name inside the server
 * directory, docker image shape, and variable-rule grammar. Before
 * this round a crafted egg with id "../evil", template/config paths
 * escaping the server dir, an LD_PRELOAD variable, contradictory
 * rules and two primary ports passed validation with zero errors —
 * the agent's confinement caught the paths at provisioning, but
 * catalog truth and every other consumer trusted the egg. */
const EGG_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DOCKER_IMAGE_RE = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[0-9]{1,5})?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[0-9a-f]{64})?$/;
const INSTALL_ENTRYPOINT_RE = /^(?:\/usr)?\/bin\/[a-zA-Z0-9_-]{1,32}$|^[a-zA-Z0-9_-]{1,32}$/;

function isSafeEggRelativePath(path: unknown): path is string {
  if (typeof path !== 'string' || !path || path.length > 256) return false;
  if (path.startsWith('/') || path.includes('\\') || /[\u0000-\u001f\u007f]/.test(path)) return false;
  return path.split('/').every((seg) => seg && seg !== '.' && seg !== '..');
}

const RULE_TOKENS = new Set([
  'required', 'nullable', 'string', 'integer', 'numeric', 'boolean', 'secret',
]);
function validateVariableRules(
  envName: string, rules: unknown, defaultValue: unknown,
): string[] {
  const errors: string[] = [];
  if (typeof rules !== 'string' || !rules || rules.length > 512) {
    return [`variable ${envName}: rules must be a short string`];
  }
  let min: number | null = null;
  let max: number | null = null;
  let inValues: string[] | null = null;
  let integer = false;
  for (const token of rules.split('|').map((t) => t.trim())) {
    if (RULE_TOKENS.has(token)) {
      if (token === 'integer') integer = true;
      continue;
    }
    const bound = /^(min|max):(-?\d+)$/.exec(token);
    if (bound) {
      if (bound[1] === 'min') min = Number(bound[2]);
      else max = Number(bound[2]);
      continue;
    }
    if (token.startsWith('in:')) {
      inValues = token.slice(3).split(',').filter(Boolean);
      if (!inValues.length) errors.push(`variable ${envName}: in: rule needs values`);
      continue;
    }
    errors.push(`variable ${envName}: unknown rule "${token.slice(0, 32)}"`);
  }
  /* Integer min/max semantics match the code-env validator: max>=10
     bounds the value, a small max (PORT max:5) bounds digit length. */
  const maxIsLength = integer && max !== null && max < 10;
  if (min !== null && max !== null
    && (maxIsLength ? min >= 10 ** max : min > max)) {
    errors.push(`variable ${envName}: rules min ${min} exceeds max ${max}`);
  }
  if (typeof defaultValue === 'string' && defaultValue !== '') {
    if (integer && !/^-?\d+$/.test(defaultValue)) {
      errors.push(`variable ${envName}: default must be an integer`);
    } else if (integer) {
      const n = Number(defaultValue);
      if (min !== null && n < min) errors.push(`variable ${envName}: default below min`);
      if (max !== null && !maxIsLength && n > max) {
        errors.push(`variable ${envName}: default above max`);
      }
      if (maxIsLength && defaultValue.replace('-', '').length > max!) {
        errors.push(`variable ${envName}: default longer than max`);
      }
    } else {
      if (min !== null && defaultValue.length < min) {
        errors.push(`variable ${envName}: default shorter than min`);
      }
      if (max !== null && defaultValue.length > max) {
        errors.push(`variable ${envName}: default longer than max`);
      }
    }
    if (inValues && !inValues.includes(defaultValue)) {
      errors.push(`variable ${envName}: default not in allowed values`);
    }
  }
  return errors;
}

/** Strict, crash-safe validation: malformed shapes (non-array ports,
 *  missing mica sections, oversized fields) produce errors, never throw. */
export function validateMicaEgg(egg: MicaEgg): string[] {
  const errors: string[] = [];
  if (!egg || typeof egg !== 'object') return ['egg must be an object'];
  if (egg.schema !== 'mica-egg/1') errors.push('schema must be mica-egg/1');
  if (typeof egg.id !== 'string' || !EGG_ID_RE.test(egg.id)) {
    errors.push('id must be a slug [a-z0-9-]');
  }
  if (typeof egg.name !== 'string' || !egg.name.trim()) errors.push('name is required');
  else if (egg.name.length > EGG_LIMITS.name) errors.push(`name exceeds ${EGG_LIMITS.name} characters`);
  if (typeof egg.author === 'string' && egg.author.length > EGG_LIMITS.author) errors.push('author too long');
  if (typeof egg.description === 'string' && egg.description.length > EGG_LIMITS.description) {
    errors.push('description too long');
  }
  const images = egg.dockerImages && typeof egg.dockerImages === 'object' && !Array.isArray(egg.dockerImages)
    ? Object.entries(egg.dockerImages)
    : [];
  if (!images.length) errors.push('at least one docker image is required');
  if (images.length > EGG_LIMITS.images) errors.push(`at most ${EGG_LIMITS.images} docker images`);
  for (const [label, image] of images) {
    if (typeof image !== 'string' || !image || image.length > EGG_LIMITS.image
      || !DOCKER_IMAGE_RE.test(image)) {
      errors.push(`docker image ${label}: invalid image name`);
    }
  }
  if (typeof egg.startup !== 'string' || !egg.startup.trim()) errors.push('startup command is required');
  else if (egg.startup.length > EGG_LIMITS.startup) errors.push('startup command too long');
  if (typeof egg.stopCommand === 'string'
    && (egg.stopCommand.length > EGG_LIMITS.stopCommand
      || /[\u0000-\u0008\u000a-\u001f\u007f\u0085\u2028\u2029]/.test(egg.stopCommand))) {
    errors.push('stopCommand must be a single console line (max 500)');
  }
  if (typeof egg.installScript === 'string' && egg.installScript.length > EGG_LIMITS.installScript) {
    errors.push('installScript too long (max 256KB)');
  }
  /* Install scripts are NOT {{VAR}}-substituted (the agent runs them
     as-is with the provisioned env); a placeholder would reach the
     shell literally — DayZ shipped +login {{STEAM_USERNAME}}.
     Use $VAR env expansion instead. */
  if (typeof egg.installScript === 'string' && egg.installScript.includes('{{')) {
    errors.push('installScript must use $VAR env expansion, not {{VAR}} placeholders');
  }
  if (typeof egg.installContainer === 'string' && egg.installContainer
    && (egg.installContainer.length > EGG_LIMITS.image
      || !DOCKER_IMAGE_RE.test(egg.installContainer))) {
    errors.push('installContainer is invalid');
  }
  if (typeof egg.installEntrypoint === 'string' && egg.installEntrypoint
    && !INSTALL_ENTRYPOINT_RE.test(egg.installEntrypoint)) {
    errors.push('installEntrypoint is invalid');
  }
  const configFiles = egg.configFiles && typeof egg.configFiles === 'object' && !Array.isArray(egg.configFiles)
    ? Object.entries(egg.configFiles)
    : null;
  if (configFiles === null) errors.push('configFiles must be an object');
  else {
    if (configFiles.length > EGG_LIMITS.configFiles) errors.push(`at most ${EGG_LIMITS.configFiles} config files`);
    for (const [cfgPath, rawCfg] of configFiles) {
      if (!isSafeEggRelativePath(cfgPath)) {
        errors.push(`configFiles path ${String(cfgPath).slice(0, 64)}: must stay inside the server directory`);
        continue;
      }
      const cfg = rawCfg && typeof rawCfg === 'object' && !Array.isArray(rawCfg)
        ? rawCfg as Record<string, unknown> : null;
      const find = cfg?.find && typeof cfg.find === 'object' && !Array.isArray(cfg.find)
        ? Object.entries(cfg.find as Record<string, unknown>) : null;
      if (!cfg || (cfg.parser !== undefined && typeof cfg.parser !== 'string')
        || (cfg.find !== undefined && (!find || find.length > 64
          || find.some(([k, v]) => k.length > 128 || typeof v !== 'string' || v.length > 1024)))) {
        errors.push(`configFiles ${cfgPath}: invalid parser/find shape`);
      }
    }
  }
  const denylist = Array.isArray(egg.fileDenylist) ? egg.fileDenylist : null;
  if (denylist === null) errors.push('fileDenylist must be an array');
  else {
    if (denylist.length > EGG_LIMITS.denylist) errors.push(`at most ${EGG_LIMITS.denylist} denylist entries`);
    if (denylist.some((entry) => !isSafeEggRelativePath(entry))) {
      errors.push('fileDenylist entries must be relative paths inside the server directory');
    }
  }

  const variables = Array.isArray(egg.variables) ? egg.variables : null;
  if (variables === null) {
    errors.push('variables must be an array');
  } else {
    if (variables.length > EGG_LIMITS.variables) errors.push(`at most ${EGG_LIMITS.variables} variables`);
    const seen = new Set<string>();
    for (const v of variables) {
      const envName = v && typeof v === 'object' ? v.envVariable : '';
      if (typeof envName !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(envName)) {
        errors.push(`variable ${String(envName)}: env name must be UPPER_SNAKE`);
        continue;
      }
      if (seen.has(envName)) errors.push(`variable ${envName}: duplicated`);
      seen.add(envName);
      if (isBlockedContainerEnvKey(envName)) {
        errors.push(`variable ${envName}: blocked env key (loader/interpreter hijack)`);
      }
      // Shared-default admin/RCON passwords are a known-credential
      // fleet: secret-looking variables ship empty and provisioning
      // generates a per-service secret (or the customer supplies one).
      if (typeof v.defaultValue === 'string' && v.defaultValue
        && isSecretLookingVariable({ envVariable: envName, rules: typeof v.rules === 'string' ? v.rules : '' })) {
        errors.push(`variable ${envName}: secret-looking variables must not carry a default value`);
      }
      if (typeof v.defaultValue !== 'string' || v.defaultValue.length > 4096
        || /[\u0000-\u001f\u007f]/.test(v.defaultValue)) {
        errors.push(`variable ${envName}: default value must be a short single-line string`);
      }
      if (typeof v.name !== 'string' || v.name.length > 128
        || typeof v.description !== 'string' || v.description.length > 1024
        || typeof v.userViewable !== 'boolean'
        || typeof v.userEditable !== 'boolean') {
        errors.push(`variable ${envName}: name/description/userViewable/userEditable have invalid types`);
      }
      errors.push(...validateVariableRules(envName, v.rules, v.defaultValue));
    }
    /* Startup placeholders must name declared variables (or the
       server.build.default.* built-ins) and sit in quotable word
       contexts — fail at catalog validation, not at provisioning. */
    if (typeof egg.startup === 'string') {
      const unsafe = startupUnsafePlaceholderContext(egg.startup);
      if (unsafe) {
        errors.push(`startup placeholder inside ${unsafe} cannot be quoted safely`);
      }
      for (const match of egg.startup.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)) {
        const key = match[1];
        if (!seen.has(key)
          && key !== 'server.build.default.port'
          && key !== 'server.build.default.ip') {
          errors.push(`startup references undeclared variable ${key.slice(0, 64)}`);
        }
      }
    }
  }

  const mica = egg.mica && typeof egg.mica === 'object' ? egg.mica : null;
  if (!mica) {
    errors.push('mica extensions are required');
    return errors;
  }
  const ports = Array.isArray(mica.ports) ? mica.ports : null;
  if (ports === null) {
    errors.push('mica.ports must be an array');
  } else {
    if (ports.length > EGG_LIMITS.ports) errors.push(`at most ${EGG_LIMITS.ports} ports`);
    const primaryCount = ports.filter(
      (port) => port && typeof port === 'object' && port.primary).length;
    if (primaryCount !== 1) {
      errors.push('exactly one primary port is required');
    }
    const portNames = new Set<string>();
    for (const port of ports) {
      if (!port || typeof port !== 'object'
        || !['tcp', 'udp', 'both'].includes(port.protocol)
        || typeof port.name !== 'string' || !port.name || port.name.length > 64
        || (port.primary !== undefined && typeof port.primary !== 'boolean')
        || (port.description !== undefined
          && (typeof port.description !== 'string' || port.description.length > 256))) {
        errors.push('mica.ports entries need a name and protocol tcp|udp|both');
        break;
      }
      if (portNames.has(port.name)) {
        errors.push(`mica.ports name ${port.name} is duplicated`);
        break;
      }
      portNames.add(port.name);
    }
  }
  if (typeof mica.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(mica.color)) {
    errors.push('mica.color must be #rrggbb');
  }
  if (!['minecraft', 'game', 'bot', 'web', 'voice', 'other'].includes(mica.category)) {
    errors.push('mica.category is invalid');
  }
  const tags = Array.isArray(mica.tags) ? mica.tags : null;
  if (tags === null || tags.length > EGG_LIMITS.tags
    || tags.some((tag) => typeof tag !== 'string' || tag.length > 64)) {
    errors.push(`mica.tags must be at most ${EGG_LIMITS.tags} short strings`);
  }
  const presets = Array.isArray(mica.resourcePresets) ? mica.resourcePresets : null;
  // Bughunt25: an egg with zero presets passed validation and then
  // crashed every surface deriving entry pricing/specs from presets[0].
  if (presets === null || presets.length === 0 || presets.length > 16
    || presets.some((preset) => !preset || typeof preset !== 'object'
      || !(preset.cpu > 0 && preset.cpu <= 6400)
      || !(preset.ramMb >= 64 && preset.ramMb <= 1024 * 1024)
      || !(preset.diskMb >= 0 && preset.diskMb <= 10 * 1024 * 1024))) {
    errors.push('mica.resourcePresets entries are out of range');
  }
  if (!['console', 'tcp', 'http', 'none'].includes(mica.health?.type)) {
    errors.push('mica.health.type is invalid');
  }
  if (typeof mica.console?.commandPrefix !== 'string'
    || mica.console.commandPrefix.length > 16
    || /[\u0000-\u001f\u007f]/.test(mica.console.commandPrefix)) {
    errors.push('mica.console.commandPrefix is invalid');
  }
  const featureFlags = ['plugins', 'mods', 'modpacks', 'databases', 'schedules'] as const;
  if (!mica.features || typeof mica.features !== 'object'
    || featureFlags.some((flag) => typeof mica.features[flag] !== 'boolean')) {
    errors.push('mica.features flags must be booleans');
  }
  if (!['stable', 'beta', 'manual'].includes(mica.update?.channel)
    || typeof mica.update?.source !== 'string' || mica.update.source.length > 256) {
    errors.push('mica.update is invalid');
  }
  if (typeof mica.runtime?.engine !== 'string' || !mica.runtime.engine
    || mica.runtime.engine.length > 64
    || !Array.isArray(mica.runtime.versions) || mica.runtime.versions.length > 16
    || mica.runtime.versions.some((v) => typeof v !== 'string' || v.length > 64)) {
    errors.push('mica.runtime is invalid');
  }
  const donePatterns = Array.isArray(mica.health?.donePatterns) ? mica.health.donePatterns : null;
  if (donePatterns === null || donePatterns.length > EGG_LIMITS.donePatterns
    || donePatterns.some((pattern) => typeof pattern !== 'string' || !isSafeRegex(pattern))) {
    errors.push('mica.health.donePatterns must be safe regexes');
  }
  const timeout = mica.health?.timeoutSeconds;
  if (typeof timeout !== 'number' || !(timeout >= 1 && timeout <= 3600)) {
    errors.push('mica.health.timeoutSeconds must be 1..3600');
  }
  const colorRules = Array.isArray(mica.console?.colorRules) ? mica.console.colorRules : null;
  if (colorRules === null || colorRules.length > EGG_LIMITS.colorRules
    || colorRules.some((rule) => !rule || typeof rule.pattern !== 'string' || !isSafeRegex(rule.pattern)
      || typeof rule.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(rule.color))) {
    errors.push('mica.console.colorRules must be safe regexes with #rrggbb colors');
  }
  const templates = mica.files?.templates && typeof mica.files.templates === 'object'
    && !Array.isArray(mica.files.templates)
    ? Object.entries(mica.files.templates)
    : null;
  if (templates === null || templates.length > EGG_LIMITS.templates
    || templates.some(([tplPath, content]) => !isSafeEggRelativePath(tplPath)
      || typeof content !== 'string' || content.length > EGG_LIMITS.templateBytes)) {
    errors.push(`mica.files.templates must be at most ${EGG_LIMITS.templates} files of 256KB inside the server directory`);
  }
  const backupPaths = Array.isArray(mica.files?.backupPaths) ? mica.files.backupPaths : null;
  if (backupPaths === null || backupPaths.length > 64
    || backupPaths.some((path) => typeof path !== 'string' || path.length > 256 || path.startsWith('/') || path.split('/').includes('..'))) {
    errors.push('mica.files.backupPaths must be relative paths inside the server directory');
  }
  return errors;
}
