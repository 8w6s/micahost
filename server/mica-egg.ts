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
  for (const [label, image] of Object.entries(images)) {
    if (typeof image === 'string' && image) dockerImages[label] = image;
  }
  if (!Object.keys(dockerImages).length && typeof egg.docker_image === 'string') {
    dockerImages.Default = egg.docker_image;
  }
  const variables: MicaEggVariable[] = (Array.isArray(egg.variables) ? egg.variables : []).map((item) => {
    const v = record(item);
    return {
      name: str(v.name),
      description: str(v.description),
      envVariable: str(v.env_variable),
      defaultValue: str(v.default_value),
      userViewable: bool(v.user_viewable, true),
      userEditable: bool(v.user_editable, true),
      rules: str(v.rules, 'nullable|string'),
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
    installContainer: str(installation.container, 'alpine:3.19'),
    installEntrypoint: str(installation.entrypoint, 'ash'),
    variables,
    fileDenylist: Array.isArray(egg.file_denylist)
      ? egg.file_denylist.filter((f): f is string => typeof f === 'string') : [],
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

export function validateMicaEgg(egg: MicaEgg): string[] {
  const errors: string[] = [];
  if (egg.schema !== 'mica-egg/1') errors.push('schema must be mica-egg/1');
  if (!egg.name.trim()) errors.push('name is required');
  if (!Object.keys(egg.dockerImages).length) errors.push('at least one docker image is required');
  if (!egg.startup.trim()) errors.push('startup command is required');
  const seen = new Set<string>();
  for (const v of egg.variables) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(v.envVariable)) errors.push(`variable ${v.envVariable}: env name must be UPPER_SNAKE`);
    if (seen.has(v.envVariable)) errors.push(`variable ${v.envVariable}: duplicated`);
    seen.add(v.envVariable);
  }
  if (!egg.mica.ports.some((p) => p.primary)) errors.push('one primary port is required');
  if (!/^#[0-9a-f]{6}$/i.test(egg.mica.color)) errors.push('mica.color must be #rrggbb');
  return errors;
}
