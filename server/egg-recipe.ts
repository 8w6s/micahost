import { createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { hasShellMetacharacters, validateStartupVariableValue } from './startup-quote';
import { isDangerousEnvKey } from './dangerous-env';
import { isNonPublicIpAddress } from './ip-ranges';
import { looksSecretValue, secretConfigSegmentIndex } from './secret-detect';

/**
 * Egg lai / công thức cộng đồng (docs/unique-roadmap.md mục 3, docs/egg-recipes.md).
 *
 * Công thức ("recipe") là lớp chia sẻ nằm TRÊN Mica Egg gốc:
 *   egg gốc (allowlist của Micahost) + plugin/mod/datapack ghim đúng phiên bản
 *   (nguồn Modrinth/URL + sha256; Hangar chỉ còn đọc được ở công
 *   thức đã đăng trước 2026-12-26) + ghi đè cấu hình + biến.
 *
 * Nguyên tắc an toàn (bài học Hydrodactyl, competitor-research mục 5):
 * - Công thức KHÔNG BAO GIỜ chứa script: mọi khóa kiểu installScript/script/
 *   startup/command ở bất kỳ độ sâu nào đều bị từ chối khi parse/validate.
 *   Script cài đặt duy nhất được chạy là của egg gốc trong allowlist.
 * - Mỗi artifact ghim sha256; khi cài, node tải file rồi đối chiếu hash,
 *   lệch hash là huỷ cài artifact đó (verifyArtifactBytes).
 * - Nguồn URL chỉ HTTPS, chặn host nội bộ/private/localhost và URL có
 *   credential; tên file + thư mục đích theo allowlist theo loại artifact.
 *
 * Chia sẻ: mã gọn `MICA1.<base64url(deflate JSON)>.<checksum 8 hex>` hoặc
 * file JSON `*.mica-recipe.json`. Cả hai đều parse qua cùng một validator.
 */

export const RECIPE_SCHEMA = 'mica-recipe/1';
export const RECIPE_MAX_ARTIFACTS = 64;
export const RECIPE_MAX_TAGS = 8;
export const RECIPE_MAX_CONFIG_FILES = 16;
export const RECIPE_MAX_SHARE_CODE_LENGTH = 32_768;

/**
 * Egg gốc được phép làm nền cho công thức cộng đồng. Đây là allowlist:
 * công thức chỉ tham chiếu id, không mang theo image/startup/script riêng.
 * Gồm toàn bộ eggs/*.mica.json trong repo — game, bot và code/worker —
 * vì công thức trên egg nào cũng chỉ là artifact ghim sha256 + cấu hình +
 * biến; script cài đặt duy nhất vẫn là của egg gốc (buildInstallPlan).
 * Name/category/icon/color khớp metadata `mica` của từng egg file
 * (test kiểm chứng danh sách id khớp repo).
 */
export const BASE_EGGS = [
  { id: 'minecraft-paper', name: 'Minecraft Paper', category: 'minecraft', icon: 'world', color: '#4ade80',
    description: 'PaperMC server, tối ưu TPS, hỗ trợ plugin.',
    features: { plugins: true, mods: false, datapacks: true } },
  { id: 'minecraft-modded', name: 'Minecraft Modded (Fabric/Forge/NeoForge)', category: 'minecraft', icon: 'mod', color: '#a78bfa',
    description: 'Minecraft Java chạy mod/modpack; mặc định Fabric, Forge/NeoForge khi công thức đặt LOADER.',
    features: { plugins: false, mods: true, datapacks: true } },
  { id: 'minecraft-bedrock', name: 'Minecraft Bedrock', category: 'minecraft', icon: 'world', color: '#38bdf8',
    description: 'Bedrock Dedicated Server chính thức cho điện thoại/Windows/console.',
    features: { plugins: false, mods: false, datapacks: false } },
  { id: '7-days-to-die', name: '7 Days to Die', category: 'game', icon: 'warning', color: '#dc2626',
    description: '7 Days to Die dedicated server, hỗ trợ modlet.',
    features: { plugins: false, mods: true, datapacks: false } },
  { id: 'ark-evolved', name: 'ARK: Survival Evolved', category: 'game', icon: 'world', color: '#84cc16',
    description: 'ARK: Survival Evolved (ASE) Linux native, hỗ trợ mod Steam Workshop.',
    features: { plugins: false, mods: true, datapacks: false } },
  { id: 'core-keeper', name: 'Core Keeper', category: 'game', icon: 'map', color: '#f59e0b',
    description: 'Core Keeper dedicated server nhẹ, tối đa 8 người, hỗ trợ mod.',
    features: { plugins: false, mods: true, datapacks: false } },
  { id: 'cs2', name: 'Counter-Strike 2', category: 'game', icon: 'tps', color: '#facc15',
    description: 'Counter-Strike 2 dedicated server, hỗ trợ plugin.',
    features: { plugins: true, mods: false, datapacks: false } },
  { id: 'dayz', name: 'DayZ', category: 'game', icon: 'warning', color: '#78716c',
    description: 'DayZ dedicated server Linux native, hỗ trợ mod.',
    features: { plugins: false, mods: true, datapacks: false } },
  { id: 'factorio', name: 'Factorio', category: 'game', icon: 'cpu', color: '#eab308',
    description: 'Factorio headless, hỗ trợ mod.',
    features: { plugins: false, mods: true, datapacks: false } },
  { id: 'fivem', name: 'FiveM (GTA V Roleplay)', category: 'game', icon: 'users', color: '#fb7185',
    description: 'FiveM FXServer + txAdmin, hỗ trợ resource.',
    features: { plugins: true, mods: false, datapacks: false } },
  { id: 'garrys-mod', name: 'Garry\'s Mod', category: 'game', icon: 'mod', color: '#60a5fa',
    description: 'Garry\'s Mod SRCDS: DarkRP/TTT/Prop Hunt/Sandbox, hỗ trợ addon.',
    features: { plugins: false, mods: true, datapacks: false } },
  { id: 'palworld', name: 'Palworld', category: 'game', icon: 'players-online', color: '#2dd4bf',
    description: 'Palworld dedicated server, hỗ trợ mod.',
    features: { plugins: false, mods: true, datapacks: false } },
  { id: 'project-zomboid', name: 'Project Zomboid', category: 'game', icon: 'warning', color: '#a3a380',
    description: 'Project Zomboid Build 42/41, hỗ trợ mod Workshop.',
    features: { plugins: false, mods: true, datapacks: false } },
  { id: 'rust', name: 'Rust', category: 'game', icon: 'shield', color: '#fb923c',
    description: 'Rust dedicated server, hỗ trợ plugin Oxide/uMod.',
    features: { plugins: true, mods: false, datapacks: false } },
  { id: 'satisfactory', name: 'Satisfactory', category: 'game', icon: 'cpu', color: '#f97316',
    description: 'Satisfactory dedicated server, hỗ trợ mod.',
    features: { plugins: false, mods: true, datapacks: false } },
  { id: 'sons-of-the-forest', name: 'Sons of the Forest', category: 'game', icon: 'world', color: '#16a34a',
    description: 'Sons of the Forest dedicated server tối đa 8 người (Wine).',
    features: { plugins: false, mods: true, datapacks: false } },
  { id: 'terraria', name: 'Terraria / tModLoader', category: 'game', icon: 'map', color: '#f472b6',
    description: 'Mặc định Terraria vanilla; tModLoader chơi mod khi công thức đặt MODE=tmodloader.',
    features: { plugins: false, mods: true, datapacks: false } },
  { id: 'v-rising', name: 'V Rising', category: 'game', icon: 'moon', color: '#7c3aed',
    description: 'V Rising dedicated server (Wine), hỗ trợ mod.',
    features: { plugins: false, mods: true, datapacks: false } },
  { id: 'valheim', name: 'Valheim', category: 'game', icon: 'shield-check', color: '#f59e0b',
    description: 'Valheim dedicated server tối đa ~10 người, hỗ trợ mod.',
    features: { plugins: false, mods: true, datapacks: false } },
  { id: 'bun-bot', name: 'Bun Bot', category: 'bot', icon: 'console-command', color: '#facc15',
    description: 'Bot Discord/Telegram chạy bằng Bun.',
    features: { plugins: false, mods: false, datapacks: false } },
  { id: 'discord-bot-bun', name: 'Discord Bot (Bun)', category: 'bot', icon: 'bot', color: '#facc15',
    description: 'Bot Discord chạy Bun (discord.js), chỉ kết nối ra ngoài.',
    features: { plugins: false, mods: false, datapacks: false } },
  { id: 'discord-bot-node', name: 'Discord Bot (Node.js)', category: 'bot', icon: 'bot', color: '#818cf8',
    description: 'Bot Discord chạy Node.js (discord.js), chỉ kết nối ra ngoài.',
    features: { plugins: false, mods: false, datapacks: false } },
  { id: 'discord-bot-python', name: 'Discord Bot (Python)', category: 'bot', icon: 'bot', color: '#38bdf8',
    description: 'Bot Discord chạy Python (discord.py), chỉ kết nối ra ngoài.',
    features: { plugins: false, mods: false, datapacks: false } },
  { id: 'telegram-bot-node', name: 'Telegram Bot (Node/Bun)', category: 'bot', icon: 'bot', color: '#34d399',
    description: 'Bot Telegram chạy Node.js/Bun (grammY, long polling).',
    features: { plugins: false, mods: false, datapacks: false } },
  { id: 'telegram-bot-python', name: 'Telegram Bot (Python)', category: 'bot', icon: 'bot', color: '#2dd4bf',
    description: 'Bot Telegram chạy Python (python-telegram-bot, long polling).',
    features: { plugins: false, mods: false, datapacks: false } },
  { id: 'bun-worker', name: 'Bun Worker / App', category: 'web', icon: 'code', color: '#fde68a',
    description: 'Ứng dụng/worker Bun tổng quát, mở đúng 1 cổng HTTP.',
    features: { plugins: false, mods: false, datapacks: false } },
  { id: 'node-worker', name: 'Node Worker / App', category: 'web', icon: 'code', color: '#4ade80',
    description: 'Ứng dụng/worker Node.js tổng quát, mở đúng 1 cổng HTTP.',
    features: { plugins: false, mods: false, datapacks: false } },
  { id: 'python-worker', name: 'Python Worker / App', category: 'web', icon: 'code', color: '#93c5fd',
    description: 'Ứng dụng/worker Python tổng quát, mở đúng 1 cổng HTTP.',
    features: { plugins: false, mods: false, datapacks: false } },
  { id: 'cron-runner', name: 'Cron / Scheduled Tool', category: 'other', icon: 'clock', color: '#c4b5fd',
    description: 'Chạy tool theo lịch cron, container ngủ giữa các lần chạy.',
    features: { plugins: false, mods: false, datapacks: false } },
] as const;

export type BaseEggId = (typeof BASE_EGGS)[number]['id'];
/**
 * M5: per-egg recipe-settable variables (subset of the base egg's
 * userEditable variables, excluding secrets/passwords/tokens, loader keys,
 * MAIN_FILE/CRON_COMMAND/SERVER_JARFILE, ports and download URLs).
 * Generated from eggs/*.mica.json; a test asserts sync with the egg files.
 * Bughunt51: MAX_PLAYERS is excluded for eggs where nothing consumes
 * it (7DTD/Core Keeper/Zomboid/V-Rising — no startup arg, no config
 * template): a recipe setting it sold a slot number that never
 * applied. Existing recipes carrying it now fail parse before any
 * charge instead of silently provisioning the game default.
 */
export const BASE_EGG_VARIABLES: Record<string, Record<string, string>> = {
  "7-days-to-die": {
    "SERVER_NAME": "nullable|string|max:120"
  },
  "ark-evolved": {
    "MAP": "required|string|max:64",
    "MAX_PLAYERS": "required|integer|min:1|max:200",
    "SERVER_NAME": "nullable|string|max:120"
  },
  "bun-bot": {},
  "bun-worker": {},
  "core-keeper": {
    "WORLD_NAME": "required|string|max:64"
  },
  "cron-runner": {},
  "cs2": {
    "MAP": "required|string|max:64",
    "MAX_PLAYERS": "required|integer|min:2|max:64"
  },
  "dayz": {
    "MAX_PLAYERS": "required|integer|min:1|max:127",
    "SERVER_NAME": "nullable|string|max:120"
  },
  "discord-bot-bun": {
    "DISCORD_CLIENT_ID": "nullable|string|max:32"
  },
  "discord-bot-node": {
    "DISCORD_CLIENT_ID": "nullable|string|max:32"
  },
  "discord-bot-python": {},
  "factorio": {
    "SERVER_NAME": "nullable|string|max:120"
  },
  "fivem": {
    "MAX_PLAYERS": "required|integer|min:1|max:1024",
    "SERVER_NAME": "nullable|string|max:120"
  },
  "garrys-mod": {
    "GAMEMODE": "required|string|max:64",
    "MAP": "required|string|max:64",
    "MAX_PLAYERS": "required|integer|min:1|max:128",
    "TICKRATE": "required|integer|min:16|max:128",
    "WORKSHOP_COLLECTION": "nullable|string|max:32"
  },
  "minecraft-bedrock": {
    "MAX_PLAYERS": "required|integer|min:1|max:100",
    "SERVER_NAME": "nullable|string|max:120"
  },
  "minecraft-modded": {
    "LOADER": "required|string|in:fabric,forge,neoforge",
    "MINECRAFT_VERSION": "required|string|max:20",
    "MODPACK": "nullable|string|max:160"
  },
  "minecraft-paper": {
    "MINECRAFT_VERSION": "required|string|max:20",
    "SERVER_SOFTWARE": "required|string|in:paper,folia,purpur"
  },
  "node-worker": {},
  "palworld": {
    "MAX_PLAYERS": "required|integer|min:1|max:32",
    "SERVER_NAME": "nullable|string|max:120"
  },
  "project-zomboid": {
    "SERVER_NAME": "required|string|max:64",
    "WORKSHOP_ITEMS": "nullable|string|max:500"
  },
  "python-worker": {},
  "rust": {
    "MAX_PLAYERS": "required|integer|min:1|max:500",
    "SERVER_NAME": "nullable|string|max:120",
    "WORLD_SEED": "required|integer",
    "WORLD_SIZE": "required|integer|min:1000|max:6000"
  },
  "satisfactory": {},
  "sons-of-the-forest": {
    "MAX_PLAYERS": "required|integer|min:1|max:8",
    "SERVER_NAME": "nullable|string|max:120"
  },
  "telegram-bot-node": {},
  "telegram-bot-python": {},
  "terraria": {
    "MAX_PLAYERS": "required|integer|min:1|max:255",
    "MODE": "required|string|in:vanilla,tmodloader",
    "WORLD_NAME": "required|string|max:64"
  },
  "v-rising": {
    "SAVE_NAME": "required|string|max:64",
    "SERVER_NAME": "nullable|string|max:120"
  },
  "valheim": {
    "SERVER_NAME": "nullable|string|max:120",
    "WORLD_NAME": "required|string|max:64"
  }
};

/** Config files declared by each base egg (eggs/*.mica.json configFiles). */
export const BASE_EGG_CONFIG_FILES: Record<string, string[]> = {
  "7-days-to-die": [],
  "ark-evolved": [],
  "bun-bot": [],
  "bun-worker": [],
  "core-keeper": [],
  "cron-runner": [],
  "cs2": [],
  "dayz": [],
  "discord-bot-bun": [],
  "discord-bot-node": [],
  "discord-bot-python": [],
  "factorio": [],
  "fivem": [],
  "garrys-mod": [],
  "minecraft-bedrock": [
    "server.properties"
  ],
  "minecraft-modded": [
    "server.properties"
  ],
  "minecraft-paper": [
    "server.properties"
  ],
  "node-worker": [],
  "palworld": [
    "Pal/Saved/Config/LinuxServer/PalWorldSettings.ini"
  ],
  "project-zomboid": [],
  "python-worker": [],
  "rust": [],
  "satisfactory": [],
  "sons-of-the-forest": [],
  "telegram-bot-node": [],
  "telegram-bot-python": [],
  "terraria": [],
  "v-rising": [],
  "valheim": []
};

/* Shared dangerous-env blocklist (server/dangerous-env.ts) plus
   recipe-only extras: entrypoint/cron/port variables a recipe must
   never move on a victim's service. */
const BLOCKED_RECIPE_VARIABLES = new Set([
  'MAIN_FILE', 'CRON_COMMAND', 'CRON_EXPRESSION', 'SERVER_JARFILE', 'PORT',
]);
const isBlockedRecipeVariable = (key: string) =>
  BLOCKED_RECIPE_VARIABLES.has(key) || isDangerousEnvKey(key);

function validateVariableValue(key: string, value: string, rules: string, baseEggId = ''): void {
  const parts = rules.split('|');
  const inRule = parts.find((r) => r.startsWith('in:'));
  if (inRule && !inRule.slice(3).split(',').includes(value)) {
    throw new Error(`invalid recipe: variable ${key} must be one of ${inRule.slice(3)}`);
  }
  if (parts.includes('integer')) {
    if (!/^-?\d+$/.test(value)) throw new Error(`invalid recipe: variable ${key} must be an integer`);
    const n = Number(value);
    const min = parts.find((r) => r.startsWith('min:'));
    const max = parts.find((r) => r.startsWith('max:'));
    // For integer rules min/max bound the value (egg PORT-style max:5 length
    // rules only occur on blocked port variables, never here).
    if (min && n < Number(min.slice(4))) throw new Error(`invalid recipe: variable ${key} below minimum`);
    if (max && n > Number(max.slice(4))) {
      throw new Error(`invalid recipe: variable ${key} above maximum`);
    }
  } else {
    const max = parts.find((r) => r.startsWith('max:'));
    if (max && value.length > Number(max.slice(4))) {
      throw new Error(`invalid recipe: variable ${key} too long`);
    }
    // H1: string variables land in the victim's startup command. Reject
    // shell metacharacters at publish/import/use time (the quoting layer
    // in substituteStartup is the second line of defense). Spaces,
    // unicode and apostrophes stay legal for server names.
    if (hasShellMetacharacters(value)) {
      throw new Error(`invalid recipe: variable ${key} contains shell metacharacters`);
    }
    // Bughunt14/F5: game-level option injection survives shell quoting
    // (?Key=Value in ARK argv, +command in Source games, leading-dash
    // flags). MAP/SERVER_NAME-class variables get a charset allowlist
    // for every base egg, not just ARK.
    void baseEggId;
    const charsetError = validateStartupVariableValue(key, value);
    if (charsetError) throw new Error(`invalid recipe: ${charsetError}`);
    if (key.startsWith('WORKSHOP_') && !/^[0-9,]+$/.test(value)) {
      throw new Error(`invalid recipe: variable ${key} must be numeric workshop ids`);
    }
  }
}

const BLOCKED_CONFIG_BASENAMES = new Set([
  'ops.json', 'whitelist.json', 'banned-players.json', 'banned-ips.json',
  'eula.txt', 'usercache.json', 'permissions.json', 'server-icon.png',
]);
const MINECRAFT_CONFIGS = new Set([
  'server.properties', 'bukkit.yml', 'spigot.yml', 'purpur.yml', 'pufferfish.yml',
  'config/paper-global.yml', 'config/paper-world-defaults.yml',
]);
const PLUGIN_CONFIG_RE = /^plugins\/[A-Za-z0-9._-]+\/(config|settings|messages)\.(yml|yaml|json|toml)$/;
const MOD_CONFIG_RE = /^config\/[A-Za-z0-9._-]+\.(toml|json|yml|yaml|cfg|conf)$/;

function isAllowedConfigPath(baseEggId: string, path: string): boolean {
  const egg = baseEggById(baseEggId);
  if (!egg) return false;
  const base = (path.split('/').pop() ?? path).toLowerCase();
  if (BLOCKED_CONFIG_BASENAMES.has(base)) return false;
  if ((BASE_EGG_CONFIG_FILES[baseEggId] ?? []).includes(path)) return true;
  if (egg.category === 'minecraft' && egg.id !== 'minecraft-bedrock') {
    if (MINECRAFT_CONFIGS.has(path)) return true;
    if (egg.features.plugins && PLUGIN_CONFIG_RE.test(path)) return true;
    if (egg.features.mods && MOD_CONFIG_RE.test(path)) return true;
  }
  if (egg.features.plugins && PLUGIN_CONFIG_RE.test(path)) return true;
  if (egg.features.mods && MOD_CONFIG_RE.test(path)) return true;
  return false;
}

/* Hunt73 + round8: a recipe is a shareable install set, not a copy of
   the author's server — keys that carry a credential or an external
   connection identity must not ride along, or every install would
   share the author's bot/database/webhook. Secret segments live in
   secret-detect.ts (shared with the .micasnap redactor); these are
   the recipe-only trust/identity segments. signing-key / db-pass /
   session-cookie used to slip past both lists. */
const DANGEROUS_CONFIG_SEGMENTS = new Set([
  'rcon', 'admin', 'op', 'ops', 'whitelist', 'banned', 'sudo', 'root',
]);
/** Policy knobs after a secret-ish segment are not secret values. */
const CONFIG_POLICY_SUFFIXES = new Set([
  'expiry', 'expiration', 'length', 'required', 'enabled', 'timeout',
  'format', 'algorithm', 'min', 'max', 'policy', 'strength',
]);
function isDangerousConfigKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (['online-mode', 'server-port', 'query.port', 'publicport', 'enable-rcon',
    'broadcast-rcon-to-ops', 'rcon.port', 'rcon.password',
    // Bughunt14: allocation/identity keys a shareable recipe must not
    // plant on the victim's server (bind address, world folder,
    // forced resource pack, management endpoint, permission levels).
    'server-ip', 'level-name', 'resource-pack', 'resource-pack-sha1',
    'resource-pack-id', 'resource-pack-prompt',
    'require-resource-pack', 'enable-command-block',
    'function-permission-level', 'op-permission-level',
    /* Security round5: trust/identity keys (same set the modpack
       sanitizer strips) — a shareable recipe must not disable the
       whitelist, proxy/secure-profile checks or plant the initial
       datapack set on every install. */
    'white-list', 'enforce-whitelist', 'broadcast-console-to-ops',
    'prevent-proxy-connections', 'enforce-secure-profile',
    'accepts-transfers', 'initial-enabled-packs',
    'initial-disabled-packs'].includes(lower)) return true;
  if (lower.startsWith('management-server-')) return true;
  /* Hunt73: split camelCase too — BotToken / mySQLPassword / apiKey /
     clientSecret / webhookUrl used to slip past the segment test, so a
     published recipe could carry the author's real token/password. */
  const parts = key
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase().split(/[._\/-]+/).filter(Boolean);
  const trustIdx = parts.findIndex((seg) => DANGEROUS_CONFIG_SEGMENTS.has(seg));
  const secretIdx = secretConfigSegmentIndex(parts);
  const idx = trustIdx < 0 ? secretIdx
    : secretIdx < 0 ? trustIdx : Math.min(trustIdx, secretIdx);
  if (idx < 0) return false;
  const after = parts.slice(idx + 1)
    .filter((seg) => !(seg === 'key' || seg === 'url' || seg === 'uri' || seg === 'string'));
  return !after.some((seg) => CONFIG_POLICY_SUFFIXES.has(seg));
}


export function baseEggById(id: string) {
  return BASE_EGGS.find((egg) => egg.id === id) ?? null;
}

export type ArtifactKind = 'plugin' | 'mod' | 'datapack' | 'resourcepack';
export type ArtifactSourceType = 'modrinth' | 'hangar' | 'url';

/** Thư mục đích cố định theo loại — công thức không tự chọn đường dẫn. */
export const ARTIFACT_TARGET_DIRS: Record<ArtifactKind, string> = {
  plugin: 'plugins',
  mod: 'mods',
  datapack: 'world/datapacks',
  resourcepack: 'resourcepacks',
};

export interface RecipeArtifact {
  kind: ArtifactKind;
  /** Tên hiển thị, vd "LuckPerms". */
  name: string;
  source: {
    type: ArtifactSourceType;
    /** Modrinth project id/slug (Hangar slug ở công thức cũ). */
    projectId?: string;
    /** Modrinth version id (Hangar version name ở công thức cũ). */
    versionId?: string;
    /** Chỉ cho source.type = 'url' (HTTPS, host công khai). */
    url?: string;
  };
  fileName: string;
  /** sha256 hex thường của file artifact; bắt buộc với mọi nguồn. */
  sha256: string;
  sizeBytes?: number;
}

export interface RecipeAttribution {
  /** Tên công thức gốc khi fork/remix (snapshot, không phụ thuộc bản gốc còn tồn tại). */
  forkedFromName: string;
  forkedFromAuthor: string;
  forkedFromRecipeId?: string;
  forkedFromVersion?: number;
}

export interface MicaRecipe {
  schema: typeof RECIPE_SCHEMA;
  name: string;
  description: string;
  baseEggId: string;
  /** Phiên bản runtime, vd "26.3" cho Paper. Bughunt48: với egg
   *  Minecraft đây là phiên bản được cấp phát thật (parseRecipe ghim
   *  vào variables.MINECRAFT_VERSION); egg khác chỉ là nhãn gợi ý. */
  runtimeVersion?: string;
  tags: string[];
  artifacts: RecipeArtifact[];
  /** Ghi đè cấu hình: đường dẫn file tương đối -> cặp khóa/giá trị chuỗi. */
  configOverrides: Record<string, Record<string, string>>;
  /** Biến môi trường của egg gốc (UPPER_SNAKE) -> giá trị. */
  variables: Record<string, string>;
  attribution?: RecipeAttribution;
}

const FORBIDDEN_KEYS = new Set([
  'installscript', 'install_script', 'script', 'scripts', 'startup',
  'command', 'commands', 'entrypoint', 'dockerimage', 'dockerimages',
  'docker_image', 'docker_images', 'image', 'exec', 'shell', 'bash',
]);

function findForbiddenKey(value: unknown, path: string): string | null {
  // L6: iterative with depth/node caps — deeply nested JSON must be a clean
  // validation error, not a stack overflow.
  const stack: Array<{ value: unknown; path: string; depth: number }> = [{ value, path, depth: 0 }];
  let nodes = 0;
  while (stack.length) {
    const item = stack.pop()!;
    nodes += 1;
    if (nodes > 10_000 || item.depth > 32) {
      throw new Error('invalid recipe: payload too deeply nested');
    }
    if (Array.isArray(item.value)) {
      for (let i = item.value.length - 1; i >= 0; i -= 1) {
        stack.push({ value: item.value[i], path: `${item.path}[${i}]`, depth: item.depth + 1 });
      }
    } else if (item.value && typeof item.value === 'object') {
      for (const [key, child] of Object.entries(item.value as Record<string, unknown>)) {
        if (FORBIDDEN_KEYS.has(key.toLowerCase())) return `${item.path}.${key}`;
        stack.push({ value: child, path: `${item.path}.${key}`, depth: item.depth + 1 });
      }
    }
  }
  return null;
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]*\.(jar|zip)$/;
const MODRINTH_ID_RE = /^[A-Za-z0-9_-]{2,64}$/;
const HANGAR_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const TAG_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const CONFIG_PATH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*\.(properties|yml|yaml|json|toml|txt|cfg|conf|ini)$/;

/** Hangar hosts retired for new recipes, including via URL source
 *  (bughunt10 L4): a public-HTTPS pin at hangarcdn must not reopen
 *  the Hangar dependence Modrinth-canonical removed. Already-
 *  published recipes keep reading/installing via allowLegacyHangar. */
export function isHangarHost(hostname: string): boolean {
  return /(^|\.)hangar(cdn)?\.papermc\.io$/i.test(
    hostname.toLowerCase().replace(/\.$/, ''));
}

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
    || host.endsWith('.internal') || host.endsWith('.lan') || host.endsWith('.home')
    || host.endsWith('.')) return true;
  if (host.includes(':')) return true; // IPv6 literal hosts: not allowed for artifacts
  return isNonPublicIpAddress(host);
}

/** Chuẩn hoá tag: bỏ dấu tiếng Việt, thường hoá, gạch nối. */
export function normalizeTag(value: string): string {
  return value.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
}

const str = (v: unknown, fallback = '') => (typeof v === 'string' ? v : fallback);
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

/**
 * Parse + chuẩn hoá dữ liệu thô (JSON import / form publish / mã chia sẻ)
 * thành MicaRecipe. Ném Error('invalid recipe: ...') khi không hợp lệ.
 * Không tin bất kỳ trường nào ngoài schema: trường lạ bị bỏ, trường cấm
 * (script/startup/image...) khiến toàn bộ công thức bị từ chối.
 */
export interface ParseRecipeOptions {
  /**
   * Read an already-published recipe that pins Hangar artifacts
   * (gated legacy path: view/install/export of pre-2026-12-26
   * recipes). Creation paths (publish/update/import/fork) must NOT
   * set this — new Hangar artifacts are rejected, Modrinth is the
   * canonical source.
   */
  allowLegacyHangar?: boolean;
}

/* Round6: recipe display strings render in the public gallery next
   to the author name; bidi/zero-width/control characters let a name
   or attribution visually pose as another author/official pack. */
const cleanDisplayText = (value: string): string => value
  .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, ' ')
  .replace(/\s+/g, ' ').trim();

export function parseRecipe(
  raw: unknown, opts: ParseRecipeOptions = {},
): MicaRecipe {
  const forbidden = findForbiddenKey(raw, '$');
  if (forbidden) throw new Error(`invalid recipe: forbidden field ${forbidden}`);
  const input = record(raw);
  if (input.schema !== undefined && input.schema !== RECIPE_SCHEMA) {
    throw new Error('invalid recipe: schema must be mica-recipe/1');
  }
  const name = cleanDisplayText(str(input.name)).slice(0, 80);
  if (name.length < 3 || /[<>]/.test(name)) throw new Error('invalid recipe: name');
  const description = cleanDisplayText(str(input.description)).slice(0, 1000);
  if (/[<>]/.test(description)) throw new Error('invalid recipe: description');
  const baseEggId = str(input.baseEggId ?? input.base_egg_id).trim();
  if (!baseEggById(baseEggId)) throw new Error('invalid recipe: unknown base egg');
  const runtimeVersion = str(input.runtimeVersion).trim().slice(0, 20);
  if (runtimeVersion && !/^[A-Za-z0-9._+-]+$/.test(runtimeVersion)) {
    throw new Error('invalid recipe: runtimeVersion');
  }

  const rawTags = Array.isArray(input.tags) ? input.tags : [];
  const tags = [...new Set(rawTags.map((t) => normalizeTag(str(t))).filter((t) => TAG_RE.test(t)))]
    .slice(0, RECIPE_MAX_TAGS);

  const rawArtifacts = Array.isArray(input.artifacts) ? input.artifacts : [];
  if (rawArtifacts.length > RECIPE_MAX_ARTIFACTS) {
    throw new Error(`invalid recipe: at most ${RECIPE_MAX_ARTIFACTS} artifacts`);
  }
  const artifacts: RecipeArtifact[] = rawArtifacts.map((item, index) => {
    const a = record(item);
    const source = record(a.source);
    const kind = str(a.kind) as ArtifactKind;
    if (!(kind in ARTIFACT_TARGET_DIRS)) throw new Error(`invalid recipe: artifact[${index}].kind`);
    // M5: artifact kind must match the base egg's features.
    const egg = baseEggById(baseEggId)!;
    const kindAllowed = kind === 'plugin' ? egg.features.plugins
      : kind === 'mod' ? egg.features.mods
      : kind === 'datapack' ? egg.features.datapacks
      : egg.category === 'minecraft';
    if (!kindAllowed) {
      throw new Error(`invalid recipe: artifact[${index}].kind ${kind} not supported by ${baseEggId}`);
    }
    const artifactName = cleanDisplayText(str(a.name)).slice(0, 80);
    if (!artifactName || /[<>]/.test(artifactName)) throw new Error(`invalid recipe: artifact[${index}].name`);
    const fileName = str(a.fileName ?? a.file_name).trim();
    if (!FILE_NAME_RE.test(fileName) || fileName.includes('..')) {
      throw new Error(`invalid recipe: artifact[${index}].fileName`);
    }
    const sha256 = str(a.sha256).trim().toLowerCase();
    if (!SHA256_RE.test(sha256)) throw new Error(`invalid recipe: artifact[${index}].sha256`);
    const type = str(source.type) as ArtifactSourceType;
    const cleanSource: RecipeArtifact['source'] = { type };
    if (type === 'hangar' && !opts.allowLegacyHangar) {
      throw new Error('invalid recipe: hangar source retired');
    }
    if (type === 'modrinth' || type === 'hangar') {
      const projectId = str(source.projectId ?? source.project_id).trim();
      const versionId = str(source.versionId ?? source.version_id).trim();
      const idRe = type === 'modrinth' ? MODRINTH_ID_RE : HANGAR_SLUG_RE;
      if (!idRe.test(projectId)) throw new Error(`invalid recipe: artifact[${index}].projectId`);
      if (!versionId || versionId.length > 64 || /[\s<>]/.test(versionId)) {
        throw new Error(`invalid recipe: artifact[${index}].versionId`);
      }
      cleanSource.projectId = projectId;
      cleanSource.versionId = versionId;
    } else if (type === 'url') {
      const url = str(source.url).trim();
      let parsed: URL;
      try { parsed = new URL(url); } catch { throw new Error(`invalid recipe: artifact[${index}].url`); }
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password
        || (parsed.port && parsed.port !== '443')
        || isPrivateHost(parsed.hostname) || url.length > 2048) {
        throw new Error(`invalid recipe: artifact[${index}].url`);
      }
      if (!opts.allowLegacyHangar && isHangarHost(parsed.hostname)) {
        throw new Error('invalid recipe: hangar source retired');
      }
      cleanSource.url = url;
    } else {
      throw new Error(`invalid recipe: artifact[${index}].source.type`);
    }
    const sizeBytes = typeof a.sizeBytes === 'number' && Number.isSafeInteger(a.sizeBytes) && a.sizeBytes > 0
      ? a.sizeBytes : undefined;
    return { kind, name: artifactName, source: cleanSource, fileName, sha256, ...(sizeBytes ? { sizeBytes } : {}) };
  });
  const seenFiles = new Set<string>();
  for (const artifact of artifacts) {
    const key = `${artifact.kind}/${artifact.fileName.toLowerCase()}`;
    if (seenFiles.has(key)) throw new Error(`invalid recipe: duplicate artifact file ${artifact.fileName}`);
    seenFiles.add(key);
  }

  const rawConfig = record(input.configOverrides ?? input.config_overrides);
  const configPaths = Object.keys(rawConfig);
  if (configPaths.length > RECIPE_MAX_CONFIG_FILES) throw new Error('invalid recipe: too many config files');
  const configOverrides: MicaRecipe['configOverrides'] = {};
  for (const path of configPaths) {
    if (!CONFIG_PATH_RE.test(path) || path.includes('..') || path.startsWith('/')
      || !isAllowedConfigPath(baseEggId, path)) {
      throw new Error(`invalid recipe: config path ${path}`);
    }
    const values = record(rawConfig[path]);
    const clean: Record<string, string> = {};
    for (const [key, value] of Object.entries(values).slice(0, 64)) {
      if (!/^[A-Za-z0-9._-]{1,80}$/.test(key) || isDangerousConfigKey(key)) {
        throw new Error(`invalid recipe: config key ${key}`);
      }
      const text = typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : '';
      /* Hunt73 + round8: credential-bearing values under innocuous
         keys (empty-user redis://:pass@, Slack webhook, Telegram
         bot token, JWT…) are secrets too — shared value detector. */
      if (text.length > 500 || /[\r\n<>]/.test(text) || looksSecretValue(text)) {
        throw new Error(`invalid recipe: config value ${key}`);
      }
      clean[key] = text;
    }
    if (Object.keys(clean).length) configOverrides[path] = clean;
  }

  const rawVariables = record(input.variables);
  const variables: Record<string, string> = {};
  const allowedVariables = BASE_EGG_VARIABLES[baseEggId] ?? {};
  for (const [key, value] of Object.entries(rawVariables).slice(0, 32)) {
    if (!ENV_NAME_RE.test(key) || isBlockedRecipeVariable(key)
      || key.endsWith('_PORT') || key.endsWith('_DOWNLOAD_URL')
      || !(key in allowedVariables)) {
      throw new Error(`invalid recipe: variable ${key} not allowed for ${baseEggId}`);
    }
    const text = str(value);
    if (text.length > 200 || /[\r\n]/.test(text) || looksSecretValue(text)) throw new Error(`invalid recipe: variable value ${key}`);
    validateVariableValue(key, text, allowedVariables[key], baseEggId);
    variables[key] = text;
  }

  // Bughunt48: the detail page publishes runtimeVersion as the
  // recipe's version, but provisioning only applied variables — a
  // recipe could advertise 1.21.4 and provision the egg default.
  // Pin it into MINECRAFT_VERSION for Minecraft eggs; a conflicting
  // variable is a hard error instead of a silent divergence.
  if (runtimeVersion
    && (baseEggId === 'minecraft-paper' || baseEggId === 'minecraft-modded')) {
    if (variables.MINECRAFT_VERSION
      && variables.MINECRAFT_VERSION !== runtimeVersion) {
      throw new Error(
        'invalid recipe: runtimeVersion must match variables.MINECRAFT_VERSION');
    }
    variables.MINECRAFT_VERSION = runtimeVersion;
  }

  let attribution: RecipeAttribution | undefined;
  const rawAttribution = record(input.attribution);
  if (str(rawAttribution.forkedFromName).trim()) {
    attribution = {
      forkedFromName: cleanDisplayText(str(rawAttribution.forkedFromName)).slice(0, 80),
      forkedFromAuthor: cleanDisplayText(str(rawAttribution.forkedFromAuthor)).slice(0, 80) || 'Ẩn danh',
      ...(str(rawAttribution.forkedFromRecipeId) ? { forkedFromRecipeId: str(rawAttribution.forkedFromRecipeId).slice(0, 64) } : {}),
      ...(typeof rawAttribution.forkedFromVersion === 'number'
        ? { forkedFromVersion: Math.max(1, Math.trunc(rawAttribution.forkedFromVersion)) } : {}),
    };
    if (/[<>]/.test(attribution.forkedFromName + attribution.forkedFromAuthor)) {
      throw new Error('invalid recipe: attribution');
    }
  }

  return {
    schema: RECIPE_SCHEMA,
    name,
    description,
    baseEggId,
    ...(runtimeVersion ? { runtimeVersion } : {}),
    tags,
    artifacts,
    configOverrides,
    variables,
    ...(attribution ? { attribution } : {}),
  };
}

/** Validate một MicaRecipe đã parse (dùng lại parseRecipe làm nguồn sự thật). */
export function validateRecipe(
  recipe: MicaRecipe, opts: ParseRecipeOptions = {},
): string[] {
  try {
    parseRecipe(recipe, opts);
    return [];
  } catch (error) {
    return [error instanceof Error ? error.message : 'invalid recipe'];
  }
}

/** True when a published recipe still pins legacy Hangar artifacts
 *  (typed source, or a pre-gate URL pin at a Hangar host). */
export function hasLegacyHangarArtifacts(recipe: MicaRecipe): boolean {
  return recipe.artifacts.some((artifact) =>
    artifact.source.type === 'hangar'
    || (artifact.source.type === 'url' && artifact.source.url
      && (() => {
        try { return isHangarHost(new URL(artifact.source.url).hostname); }
        catch { return false; }
      })()));
}

/** JSON chuẩn hoá (khóa sắp xếp) để hash/checksum ổn định giữa các lần export. */
export function canonicalRecipeJson(recipe: MicaRecipe): string {
  const sort = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(sort);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .filter(([, v]) => v !== undefined)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => [k, sort(v)]),
      );
    }
    return value;
  };
  return JSON.stringify(sort(parseRecipe(recipe, { allowLegacyHangar: true })));
}

export function recipeContentHash(recipe: MicaRecipe): string {
  return createHash('sha256').update(canonicalRecipeJson(recipe)).digest('hex');
}

/** Export file JSON chia sẻ (*.mica-recipe.json). */
export function exportRecipeJson(recipe: MicaRecipe): string {
  const clean = parseRecipe(recipe, { allowLegacyHangar: true });
  /* Bughunt10 L3: never emit an export/share artifact that import
     would reject — legacy Hangar recipes install in place, but
     sharing them requires migrating artifacts to Modrinth/URL. */
  if (hasLegacyHangarArtifacts(clean)) {
    throw new Error('invalid recipe: hangar source retired');
  }
  return `${JSON.stringify(clean, null, 2)}\n`;
}

export function importRecipeJson(text: string): MicaRecipe {
  if (text.length > 512 * 1024) throw new Error('invalid recipe: file too large');
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new Error('invalid recipe: not JSON'); }
  return parseRecipe(parsed);
}

/**
 * Mã chia sẻ gọn: MICA1.<base64url(deflate(canonical JSON))>.<sha256[0:8]>.
 * Checksum bắt lỗi copy thiếu ký tự trước khi parse; validator bắt phần còn lại.
 */
export function encodeShareCode(recipe: MicaRecipe): string {
  if (hasLegacyHangarArtifacts(
    parseRecipe(recipe, { allowLegacyHangar: true }))) {
    throw new Error('invalid recipe: hangar source retired');
  }
  const json = canonicalRecipeJson(recipe);
  const payload = deflateRawSync(Buffer.from(json, 'utf8'), { level: 9 }).toString('base64url');
  const checksum = createHash('sha256').update(json).digest('hex').slice(0, 8);
  return `MICA1.${payload}.${checksum}`;
}

export function decodeShareCode(code: string): MicaRecipe {
  const clean = code.trim().replace(/\s+/g, '');
  if (clean.length > RECIPE_MAX_SHARE_CODE_LENGTH) throw new Error('invalid share code: too long');
  const match = clean.match(/^MICA1\.([A-Za-z0-9_-]+)\.([0-9a-f]{8})$/);
  if (!match) throw new Error('invalid share code: format');
  let json: string;
  try {
    json = inflateRawSync(Buffer.from(match[1], 'base64url'), { maxOutputLength: 512 * 1024 }).toString('utf8');
  } catch {
    throw new Error('invalid share code: corrupt payload');
  }
  const checksum = createHash('sha256').update(json).digest('hex').slice(0, 8);
  if (checksum !== match[2]) throw new Error('invalid share code: checksum mismatch');
  let parsed: unknown;
  try { parsed = JSON.parse(json); } catch { throw new Error('invalid share code: corrupt payload'); }
  return parseRecipe(parsed);
}

/**
 * Đối chiếu hash khi cài: node tải artifact xong gọi hàm này trước khi đặt
 * file vào thư mục đích. Lệch hash (file bị thay/đổi nguồn) -> từ chối.
 */
export function verifyArtifactBytes(artifact: RecipeArtifact, bytes: Uint8Array): boolean {
  if (artifact.sizeBytes !== undefined && bytes.byteLength !== artifact.sizeBytes) return false;
  return createHash('sha256').update(bytes).digest('hex') === artifact.sha256;
}

export interface InstallPlanStep {
  type: 'base-egg-install' | 'download-artifact' | 'write-config' | 'set-variable';
  detail: string;
  artifact?: RecipeArtifact;
  targetPath?: string;
}

/**
 * Kế hoạch cài đặt suy ra từ công thức. Bước chạy script duy nhất là
 * 'base-egg-install' của egg gốc trong allowlist — công thức không đóng góp
 * bất kỳ lệnh nào. Artifact tải về thư mục đích cố định và phải qua
 * verifyArtifactBytes trước khi dùng.
 */
export function buildInstallPlan(recipe: MicaRecipe): InstallPlanStep[] {
  const clean = parseRecipe(recipe, { allowLegacyHangar: true });
  const base = baseEggById(clean.baseEggId)!;
  const steps: InstallPlanStep[] = [{
    type: 'base-egg-install',
    detail: `Chạy install script của egg gốc "${base.name}" (allowlist Micahost)`,
  }];
  for (const artifact of clean.artifacts) {
    const targetPath = `${ARTIFACT_TARGET_DIRS[artifact.kind]}/${artifact.fileName}`;
    const origin = artifact.source.type === 'url'
      ? artifact.source.url!
      : `${artifact.source.type}:${artifact.source.projectId}@${artifact.source.versionId}`;
    steps.push({
      type: 'download-artifact',
      detail: `Tải ${artifact.name} từ ${origin}, kiểm tra sha256 ${artifact.sha256.slice(0, 12)}… rồi đặt vào ${targetPath}`,
      artifact,
      targetPath,
    });
  }
  for (const [path, values] of Object.entries(clean.configOverrides)) {
    steps.push({
      type: 'write-config',
      detail: `Ghi đè ${Object.keys(values).length} khóa cấu hình trong ${path}`,
      targetPath: path,
    });
  }
  for (const [key, value] of Object.entries(clean.variables)) {
    steps.push({ type: 'set-variable', detail: `Đặt biến ${key}=${value}` });
  }
  return steps;
}
