import { createHash, randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { database } from './accounts';
import {
  ARTIFACT_TARGET_DIRS,
  type ArtifactKind,
  type RecipeArtifact,
} from './egg-recipe';
import {
  ARTIFACT_MAX_BYTES,
  HANGAR_API_HOSTS,
  HANGAR_DOWNLOAD_HOSTS,
  MODRINTH_API_HOSTS,
  MODRINTH_DOWNLOAD_HOSTS,
  RecipeArtifactError,
  assertAllowedArtifactHost,
  fetchArtifactCapped,
  resolveHangarDownload,
  type ArtifactHttpFetch,
} from './egg-recipes';
import { gameEggById } from './games-catalog';
import {
  deleteAgentPath,
  listAgentFiles,
  mkdirAgentPath,
  readAgentFile,
  renameAgentPath,
  writeAgentFileBytes,
} from './mica-agent';
import {
  deleteDockerPath,
  listDockerFiles,
  mkdirDockerPath,
  readDockerFile,
  renameDockerPath,
  writeDockerFileBytes,
} from './docker';
import { getInfraNode, isPayByPlayService, type InfraNode } from './shop';

/**
 * One-click modpack/plugin installer for the Minecraft panel.
 *
 * Browse/search Modrinth (plugin/mod/datapack/resourcepack) and Hangar
 * (PAPER plugins only), filtered by the service's Minecraft version +
 * loader/software taken from the egg/service config, then install into
 * the fixed target folder (ARTIFACT_TARGET_DIRS) through the agent /
 * Docker file API.
 *
 * Safety (same artifact rules as community recipes, egg-recipes.ts):
 * - No free-form URLs anywhere in this flow: the client only sends
 *   source + kind + project id + version id. Every upstream URL is
 *   built here and fetched through the host-allowlisted, DNS-pinned,
 *   size-capped fetcher (redirect hops re-checked).
 * - Hash verification before anything is written: Hangar fileInfo
 *   sha256, Modrinth file sha512 (Modrinth publishes no sha256); the
 *   sha256 of the verified bytes is pinned in service_addons either way.
 * - Compatibility is re-validated at install time against the live
 *   version metadata (loaders + game versions), never trusted from
 *   the search response or the client.
 * - External-only Hangar versions are refused (no off-allowlist fetch).
 */

export type AddonKind = ArtifactKind;
/** Searchable/installable kinds in the panel tab; modpack is the
 *  Modrinth .mrpack flow (modded egg only), the rest are single files. */
export type InstallerKind = AddonKind | 'modpack';
export type AddonSource = 'modrinth' | 'hangar';

export const ADDON_KINDS: AddonKind[] = ['plugin', 'mod', 'datapack', 'resourcepack'];
export const ADDON_MAX_INSTALLED = 200;
export const ADDON_SEARCH_PAGE = 20;
const META_CAP_BYTES = 2 * 1024 * 1024;
const CACHE_TTL_MS = 60_000;
const CACHE_MAX_ENTRIES = 200;
/* L5 (bughunt8): byte-bounded metadata cache too (200 x 2MB parsed
   JSON was a ~400MB worst case). */
const CACHE_MAX_BYTES = 16 * 1024 * 1024;
/* M3: bounded upstream work — metadata queue per host, total metadata
   deadline, and a global concurrent artifact-download budget. */
const THROTTLE_MAX_QUEUE = 32;
const THROTTLE_MAX_WAIT_MS = 15_000;
const META_DEADLINE_MS = 15_000;
const DOWNLOAD_MAX_CONCURRENT = 4;
const DOWNLOAD_MAX_QUEUE = 16;
export const ADDON_UPDATE_CHECK_LIMIT = 50;

export type InstallerErrorCode =
  | 'unsupported' | 'inactive' | 'invalid' | 'not-found' | 'incompatible'
  | 'external-only' | 'hash-mismatch' | 'host-blocked' | 'too-large'
  | 'file-exists' | 'upstream' | 'unlinked' | 'limit' | 'invalid-pack';

export class InstallerError extends Error {
  constructor(
    public readonly code: InstallerErrorCode,
    message: string,
    public readonly status = 400,
    /** Machine-readable detail for the UI (L3: the exact file an
     *  overwrite confirm must name, re-resolved server-side). */
    public readonly detail?: { fileName?: string },
  ) {
    super(message);
    this.name = 'InstallerError';
  }
}

const fail = (
  code: InstallerErrorCode, message: string, status = 400,
  detail?: { fileName?: string },
): never => {
  throw new InstallerError(code, message, status, detail);
};

/* ------------------------------------------------------------------ */
/* Profile: egg + service config -> version/loader filters             */
/* ------------------------------------------------------------------ */

export interface InstallerProfile {
  eggId: string;
  mcVersion: string;
  /** Display label: paper/folia/purpur/fabric/forge/neoforge. */
  loader: string;
  kinds: InstallerKind[];
  /** Modrinth loader facet values per kind. */
  loaders: Partial<Record<InstallerKind, string[]>>;
  /** .mrpack modpack install (modded egg only; Paper cannot run mods). */
  modpack: boolean;
  /** Hangar PAPER plugins (not for Folia: PAPER builds are not
   *  guaranteed folia-supported). */
  hangar: boolean;
}

export type InstallerReason = 'ok' | 'not-minecraft' | 'bedrock' | 'no-egg' | 'bad-version';

const MC_VERSION_RE = /^[0-9][0-9A-Za-z._-]{0,19}$/;

/**
 * Pure profile resolution from egg id + resolved env (egg defaults <
 * product env < per-service overrides; see getInstallerContext).
 * Paper runs Bukkit/Spigot plugins, Purpur runs Paper ones too; Folia
 * only accepts folia-tagged builds. Datapacks/resourcepacks use the
 * Modrinth `datapack`/`minecraft` loaders on every Java egg.
 */
export function resolveInstallerProfile(
  eggId: string | null,
  env: Record<string, string>,
): { profile: InstallerProfile | null; reason: InstallerReason } {
  if (!eggId) return { profile: null, reason: 'no-egg' };
  if (eggId === 'minecraft-bedrock') return { profile: null, reason: 'bedrock' };
  if (eggId !== 'minecraft-paper' && eggId !== 'minecraft-modded') {
    return { profile: null, reason: 'not-minecraft' };
  }
  const mcVersion = (env.MINECRAFT_VERSION ?? '').trim();
  if (!MC_VERSION_RE.test(mcVersion)) return { profile: null, reason: 'bad-version' };
  const shared: Partial<Record<AddonKind, string[]>> = {
    datapack: ['datapack'],
    resourcepack: ['minecraft'],
  };
  if (eggId === 'minecraft-paper') {
    const software = (env.SERVER_SOFTWARE ?? 'paper').trim().toLowerCase();
    const loader = ['paper', 'folia', 'purpur'].includes(software) ? software : 'paper';
    const pluginLoaders = loader === 'folia'
      ? ['folia']
      : loader === 'purpur'
        ? ['purpur', 'paper', 'spigot', 'bukkit']
        : ['paper', 'spigot', 'bukkit'];
    return {
      reason: 'ok',
      profile: {
        eggId, mcVersion, loader,
        kinds: ['plugin', 'datapack', 'resourcepack'],
        loaders: { plugin: pluginLoaders, ...shared },
        modpack: false,
        hangar: loader !== 'folia',
      },
    };
  }
  const rawLoader = (env.LOADER ?? 'fabric').trim().toLowerCase();
  const loader = ['fabric', 'forge', 'neoforge'].includes(rawLoader) ? rawLoader : 'fabric';
  return {
    reason: 'ok',
    profile: {
      eggId, mcVersion, loader,
      kinds: ['mod', 'modpack', 'datapack', 'resourcepack'],
      loaders: { mod: [loader], modpack: [loader], ...shared },
      modpack: true,
      hangar: false,
    },
  };
}

export interface InstallerContext {
  serviceId: string;
  accountId: number;
  panelType: string;
  status: string;
  expiresAt: number;
  containerId: string | null;
  nodeId: string | null;
  profile: InstallerProfile | null;
  reason: InstallerReason;
  /** Mutations allowed right now (active + not expired + linked). */
  operable: boolean;
  /** L10: service disk allowance parsed from services.disk, when known. */
  diskBytes: number | null;
}

interface ServiceRow {
  id: string;
  account_id: number;
  panel_type: string;
  status: string;
  expires_at: number;
  docker_container_id: string | null;
  infra_node_id: string | null;
  provision_config: string | null;
  disk: string | null;
}

function parseEnvLines(raw: string | undefined, into: Record<string, string>) {
  if (!raw) return;
  for (const entry of raw.split(/[\r\n,;]+/)) {
    const eq = entry.indexOf('=');
    if (eq <= 0) continue;
    const key = entry.slice(0, eq).trim();
    if (/^[A-Z][A-Z0-9_]*$/.test(key)) into[key] = entry.slice(eq + 1).trim();
  }
}

/** Egg/service config for one service, mirroring provisioning env order. */
export function getInstallerContext(serviceId: string, now = Date.now()): InstallerContext | null {
  const db = database();
  const row = db.query<ServiceRow, [string]>(`
    SELECT s.id, s.account_id, s.panel_type, s.status, s.expires_at,
      s.docker_container_id, s.infra_node_id, cp.provision_config, s.disk
    FROM services s
    JOIN orders o ON o.id = s.order_id
    LEFT JOIN catalog_products cp ON cp.id = o.product_id
    WHERE s.id = ?`).get(serviceId);
  if (!row) return null;
  let cfg: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.provision_config ?? '{}') as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      cfg = parsed as Record<string, unknown>;
    }
  } catch { /* malformed config = no egg */ }
  const eggId = typeof cfg.eggId === 'string' ? cfg.eggId : null;
  const env: Record<string, string> = {};
  const egg = eggId ? gameEggById(eggId) : null;
  for (const variable of egg?.variables ?? []) {
    if (/^[A-Z][A-Z0-9_]*$/.test(variable.envVariable)) {
      env[variable.envVariable] = variable.defaultValue;
    }
  }
  parseEnvLines(typeof cfg.env === 'string' ? cfg.env : undefined, env);
  if (typeof cfg.environmentJson === 'string') {
    try {
      const parsed = JSON.parse(cfg.environmentJson) as Record<string, unknown>;
      for (const [key, value] of Object.entries(parsed)) {
        if (/^[A-Z][A-Z0-9_]*$/.test(key)
          && (typeof value === 'string' || typeof value === 'number')) {
          env[key] = String(value);
        }
      }
    } catch { /* sanitized at save time; ignore if broken */ }
  }
  try {
    const hasOverrides = db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'service_env_overrides'",
    ).get();
    if (hasOverrides) {
      const overrides = db.query<{ key: string; value: string }, [string]>(
        'SELECT key, value FROM service_env_overrides WHERE service_id = ?',
      ).all(serviceId);
      for (const { key, value } of overrides) {
        if (/^[A-Z][A-Z0-9_]*$/.test(key)) env[key] = value;
      }
    }
  } catch { /* overrides are best-effort */ }
  const { profile, reason } = row.panel_type === 'game'
    ? resolveInstallerProfile(eggId, env)
    : { profile: null, reason: 'not-minecraft' as InstallerReason };
  const expired = row.expires_at <= now && !isPayByPlayService(serviceId);
  return {
    serviceId: row.id,
    accountId: row.account_id,
    panelType: row.panel_type,
    status: row.status,
    expiresAt: row.expires_at,
    containerId: row.docker_container_id,
    nodeId: row.infra_node_id,
    profile,
    reason,
    operable: Boolean(profile) && row.status === 'active' && !expired
      && Boolean(row.docker_container_id && row.infra_node_id),
    diskBytes: parseDiskBytes(row.disk),
  };
}

/** "20 GB NVMe" / "512 MB" -> bytes; null when unparseable. */
export function parseDiskBytes(raw: string | null | undefined): number | null {
  const match = /([\d]+(?:[.,]\d+)?)\s*(TB|GB|MB|G|M)\b/i.exec(raw ?? '');
  if (!match) return null;
  const value = Number(match[1].replace(',', '.'));
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = match[2].toUpperCase();
  const mult = unit.startsWith('T') ? 1024 ** 4
    : unit.startsWith('G') ? 1024 ** 3 : 1024 ** 2;
  return Math.floor(value * mult);
}

function requireProfile(ctx: InstallerContext): InstallerProfile {
  if (!ctx.profile) {
    fail('unsupported', 'Server này chưa hỗ trợ cài plugin/mod một chạm (cần Minecraft Java Paper hoặc Modded).', 409);
  }
  return ctx.profile!;
}

function requireOperable(ctx: InstallerContext) {
  requireProfile(ctx);
  if (!ctx.containerId || !ctx.nodeId) {
    fail('unlinked', 'Server chưa gắn container/node nên chưa cài được.', 409);
  }
  if (ctx.status !== 'active' || !ctx.operable) {
    fail('inactive', 'Dịch vụ đang bị tạm ngưng, chưa hoạt động hoặc đã hết hạn.', 423);
  }
}

/* ------------------------------------------------------------------ */
/* Installed addons table                                              */
/* ------------------------------------------------------------------ */

export interface InstalledAddon {
  id: string;
  service_id: string;
  source: AddonSource;
  kind: AddonKind;
  project_id: string;
  project_slug: string;
  project_name: string;
  version_id: string;
  version_name: string;
  version_published_at: number | null;
  file_name: string;
  target_dir: string;
  sha256: string;
  size_bytes: number;
  installed_by: number | null;
  installed_at: number;
  updated_at: number;
}

let tablesReadyFor: ReturnType<typeof database> | null = null;
export function ensureAddonTables() {
  const db = database();
  if (tablesReadyFor === db) return;
  db.run(`
    CREATE TABLE IF NOT EXISTS service_addons (
      id TEXT PRIMARY KEY,
      service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      source TEXT NOT NULL CHECK (source IN ('modrinth', 'hangar')),
      kind TEXT NOT NULL CHECK (kind IN ('plugin', 'mod', 'datapack', 'resourcepack')),
      project_id TEXT NOT NULL,
      project_slug TEXT NOT NULL DEFAULT '',
      project_name TEXT NOT NULL DEFAULT '',
      version_id TEXT NOT NULL,
      version_name TEXT NOT NULL DEFAULT '',
      version_published_at INTEGER,
      file_name TEXT NOT NULL,
      target_dir TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      installed_by INTEGER,
      installed_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (service_id, source, kind, project_id)
    );
    CREATE INDEX IF NOT EXISTS service_addons_service
      ON service_addons(service_id, kind, project_name);
    CREATE TABLE IF NOT EXISTS service_modpacks (
      id TEXT PRIMARY KEY,
      service_id TEXT NOT NULL UNIQUE REFERENCES services(id) ON DELETE CASCADE,
      source TEXT NOT NULL DEFAULT 'modrinth',
      project_id TEXT NOT NULL,
      project_slug TEXT NOT NULL DEFAULT '',
      project_name TEXT NOT NULL DEFAULT '',
      version_id TEXT NOT NULL,
      version_name TEXT NOT NULL DEFAULT '',
      version_published_at INTEGER,
      pack_file_name TEXT NOT NULL DEFAULT '',
      pack_sha256 TEXT NOT NULL DEFAULT '',
      mc_version TEXT NOT NULL DEFAULT '',
      loader TEXT NOT NULL DEFAULT '',
      loader_version TEXT NOT NULL DEFAULT '',
      file_count INTEGER NOT NULL DEFAULT 0,
      total_bytes INTEGER NOT NULL DEFAULT 0,
      prev_snapshot_path TEXT,
      prev_snapshot_files TEXT NOT NULL DEFAULT '[]',
      installed_by INTEGER,
      installed_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS service_modpack_files (
      modpack_id TEXT NOT NULL REFERENCES service_modpacks(id) ON DELETE CASCADE,
      service_id TEXT NOT NULL,
      rel_path TEXT NOT NULL,
      origin TEXT NOT NULL CHECK (origin IN ('index', 'overrides', 'server-overrides')),
      sha256 TEXT NOT NULL,
      size_bytes INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (modpack_id, rel_path)
    );
    CREATE INDEX IF NOT EXISTS service_modpack_files_service
      ON service_modpack_files(service_id, rel_path);
  `);
  /* M1 backstop: two rows must never share one on-disk path. Legacy
     duplicates (pre-lock races) would block index creation — keep the
     installer usable and let the per-service lock prevent new ones. */
  try {
    db.run(`CREATE UNIQUE INDEX IF NOT EXISTS service_addons_path_unique
      ON service_addons(service_id, target_dir, lower(file_name))`);
  } catch { /* pre-existing duplicate paths; lock still applies */ }
  tablesReadyFor = db;
}

export function listInstalledAddons(serviceId: string): InstalledAddon[] {
  ensureAddonTables();
  return database().query<InstalledAddon, [string]>(
    'SELECT * FROM service_addons WHERE service_id = ? ORDER BY kind, project_name COLLATE NOCASE',
  ).all(serviceId);
}

/* ------------------------------------------------------------------ */
/* Upstream fetch: cache + per-host throttle over the recipe fetcher   */
/* ------------------------------------------------------------------ */

export interface AddonFileEntry { name: string; size: number | null }

export interface ModpackDeps {
  fetchHttp?: ArtifactHttpFetch;
  /** Min spacing between upstream API calls per host (tests set 0). */
  throttleMs?: number;
  throttleMaxQueue?: number;
  downloadMaxConcurrent?: number;
  ensureDir?: (ctx: InstallerContext, dir: string) => Promise<void>;
  listFiles?: (ctx: InstallerContext, dir: string) =>
    Promise<string[] | { entries: AddonFileEntry[]; truncated: boolean }>;
  readFile?: (ctx: InstallerContext, relPath: string) => Promise<string>;
  writeFile?: (ctx: InstallerContext, relPath: string, bytes: Uint8Array) => Promise<void>;
  renameFile?: (ctx: InstallerContext, from: string, to: string, opts?: { replace?: boolean }) => Promise<void>;
  deleteFile?: (ctx: InstallerContext, relPath: string) => Promise<void>;
  now?: () => number;
}
let deps: ModpackDeps = {};
export function setModpackDepsForTests(next: ModpackDeps | null) {
  deps = next ?? {};
  jsonCache.clear();
  jsonCacheBytes = 0;
  throttleState.clear();
  installLocks.clear();
  downloadActive = 0;
  downloadWaiters.length = 0;
}
const nowMs = () => deps.now?.() ?? Date.now();

const jsonCache = new Map<string, { at: number; value: unknown; bytes: number }>();
let jsonCacheBytes = 0;
const throttleState = new Map<string, { nextSlotAt: number; pending: number }>();

/**
 * M3 (bughunt8): token-bucket spacing per host WITHOUT serializing on
 * fetch completion — Hangar allows 20 req/5s, Modrinth ~300/min;
 * 260ms/120ms start spacing keeps a whole panel fleet (single
 * process) inside both budgets, while a slow upstream response no
 * longer blocks every later caller behind it. The queue is bounded:
 * beyond the cap (or a >15s slot wait) callers fail fast with 429
 * instead of piling up unbounded promises.
 */
async function throttled<T>(host: string, spacingMs: number, run: () => Promise<T>): Promise<T> {
  const state = throttleState.get(host) ?? { nextSlotAt: 0, pending: 0 };
  throttleState.set(host, state);
  const maxQueue = deps.throttleMaxQueue ?? THROTTLE_MAX_QUEUE;
  const now = Date.now();
  const slotAt = Math.max(now, state.nextSlotAt);
  if (state.pending >= maxQueue || slotAt - now > THROTTLE_MAX_WAIT_MS) {
    throw new InstallerError('upstream',
      'Nguồn plugin/mod đang quá tải yêu cầu, chờ một lúc rồi thử lại.', 429);
  }
  state.nextSlotAt = slotAt + spacingMs;
  state.pending += 1;
  try {
    const wait = slotAt - now;
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  } finally {
    state.pending -= 1;
  }
  return run();
}

/* M3: global artifact-download budget (RAM + bandwidth): at most N
   concurrent 64MB downloads process-wide, bounded queue behind. */
let downloadActive = 0;
const downloadWaiters: Array<() => void> = [];
async function withDownloadSlot<T>(run: () => Promise<T>): Promise<T> {
  const maxConcurrent = deps.downloadMaxConcurrent ?? DOWNLOAD_MAX_CONCURRENT;
  if (downloadActive >= maxConcurrent) {
    if (downloadWaiters.length >= DOWNLOAD_MAX_QUEUE) {
      throw new InstallerError('upstream',
        'Đang có quá nhiều lượt tải plugin/mod cùng lúc, chờ một lúc rồi thử lại.', 429);
    }
    /* Slot is transferred directly from the finishing download:
       downloadActive stays constant, so a new caller cannot slip
       between the decrement and the waiter's resumption. */
    await new Promise<void>((resolve) => downloadWaiters.push(resolve));
  } else {
    downloadActive += 1;
  }
  try {
    return await run();
  } finally {
    const next = downloadWaiters.shift();
    if (next) next();
    else downloadActive -= 1;
  }
}

/* M1 (bughunt8): per-service install/remove mutex. The critical
   section spans download + clash check + write + upsert, so two tabs
   (or owner + admin) can never interleave into DB<->disk divergence.
   Bounded waiters fail fast instead of queueing unboundedly. */
const installLocks = new Map<string, { tail: Promise<void>; waiters: number }>();
async function withServiceInstallLock<T>(serviceId: string, run: () => Promise<T>): Promise<T> {
  let lock = installLocks.get(serviceId);
  if (!lock) {
    lock = { tail: Promise.resolve(), waiters: 0 };
    installLocks.set(serviceId, lock);
  }
  if (lock.waiters >= 4) {
    throw new InstallerError('limit',
      'Server đang có lượt cài/gỡ plugin/mod khác đang chạy; chờ xong rồi thử lại.', 429);
  }
  lock.waiters += 1;
  let release!: () => void;
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const previous = lock.tail;
  lock.tail = previous.then(() => mine);
  try {
    await previous;
    return await run();
  } finally {
    lock.waiters -= 1;
    release();
    if (lock.waiters === 0 && installLocks.get(serviceId) === lock) {
      installLocks.delete(serviceId);
    }
  }
}

function cleanRecipeMessage(message: string): string {
  return message
    .replace(/;\s*chưa trừ tiền\.?/gi, '.')
    .replace(/\s*Chưa trừ tiền\.?/gi, '')
    .replace(/\.\./g, '.')
    .trim();
}

function mapUpstreamError(
  error: unknown, what: string, kind: 'metadata' | 'artifact' = 'artifact',
): InstallerError {
  if (error instanceof InstallerError) return error;
  const raw = error instanceof Error ? error.message : '';
  const message = cleanRecipeMessage(raw) || `Không kết nối được tới ${what}.`;
  if (/danh sách cho phép|host/i.test(raw) && error instanceof RecipeArtifactError) {
    return new InstallerError('host-blocked', message, 502);
  }
  if (/vượt giới hạn|quá giới hạn/i.test(raw)) {
    /* L5: metadata over its 2MB cap must not read as the 64MB
       artifact limit (the shared fetcher's message). */
    return new InstallerError('too-large',
      kind === 'metadata'
        ? `Dữ liệu phiên bản từ ${what} quá lớn để xử lý; thử dự án khác hoặc thử lại sau.`
        : message, 413);
  }
  if (/HTTP 404/.test(raw)) return new InstallerError('not-found', `Không tìm thấy trên ${what}.`, 404);
  if (/HTTP 429/.test(raw)) {
    return new InstallerError('upstream', `${what} đang giới hạn tốc độ, chờ một lúc rồi thử lại.`, 429);
  }
  return new InstallerError('upstream', message, 502);
}

async function fetchUpstreamJson(
  url: string, hosts: ReadonlySet<string>, what: string,
  opts: { fresh?: boolean } = {},
): Promise<unknown> {
  const cached = opts.fresh ? undefined : jsonCache.get(url);
  if (cached && nowMs() - cached.at < CACHE_TTL_MS) return cached.value;
  const host = new URL(url).hostname;
  const spacing = deps.throttleMs ?? (host.includes('hangar') ? 260 : 120);
  const fetchHttp = deps.fetchHttp ?? fetchArtifactCapped;
  let bytes: Uint8Array;
  try {
    /* M3: total metadata deadline (not socket inactivity). */
    bytes = await throttled(host, spacing, () =>
      fetchHttp(url, META_CAP_BYTES, hosts, Date.now() + META_DEADLINE_MS));
  } catch (error) {
    throw mapUpstreamError(error, what, 'metadata');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    throw new InstallerError('upstream', `${what} trả dữ liệu không hợp lệ.`, 502);
  }
  /* L5: FIFO eviction by count AND bytes. */
  const prior = jsonCache.get(url);
  if (prior) { jsonCacheBytes -= prior.bytes; jsonCache.delete(url); }
  while (jsonCache.size >= CACHE_MAX_ENTRIES
    || jsonCacheBytes + bytes.byteLength > CACHE_MAX_BYTES) {
    const oldest = jsonCache.keys().next().value;
    if (!oldest) break;
    jsonCacheBytes -= jsonCache.get(oldest)?.bytes ?? 0;
    jsonCache.delete(oldest);
  }
  jsonCache.set(url, { at: nowMs(), value: parsed, bytes: bytes.byteLength });
  jsonCacheBytes += bytes.byteLength;
  return parsed;
}

async function fetchUpstreamBytes(
  url: string, hosts: ReadonlySet<string>, what: string,
  cap = ARTIFACT_MAX_BYTES, deadlineAt = nowMs() + 120_000,
): Promise<Uint8Array> {
  const fetchHttp = deps.fetchHttp ?? fetchArtifactCapped;
  try {
    /* M3: downloads share the global budget; caller cap/deadline
       (mrpack passes 128MB pack cap + 15min pack deadline). */
    return await withDownloadSlot(() => fetchHttp(url, cap, hosts, deadlineAt));
  } catch (error) {
    throw mapUpstreamError(error, what);
  }
}

/* ------------------------------------------------------------------ */
/* Normalised search / version shapes                                  */
/* ------------------------------------------------------------------ */

export interface AddonSearchHit {
  source: AddonSource;
  kind: InstallerKind;
  projectId: string;
  slug: string;
  title: string;
  description: string;
  author: string;
  downloads: number;
  follows: number;
  iconUrl: string | null;
  categories: string[];
  updatedAt: string | null;
  installedVersion: string | null;
}

export interface AddonDependencyHint {
  name: string;
  projectId: string | null;
  required: boolean;
  type: string;
  externalUrl: string | null;
  installed: boolean;
}

export interface AddonVersion {
  source: AddonSource;
  kind: InstallerKind;
  projectId: string;
  versionId: string;
  versionName: string;
  versionType: string;
  publishedAt: string | null;
  downloads: number;
  fileName: string | null;
  sizeBytes: number | null;
  gameVersions: string[];
  loaders: string[];
  dependencies: AddonDependencyHint[];
  installable: boolean;
  blockedReason: string | null;
}

const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const str = (v: unknown, fallback = '') => (typeof v === 'string' ? v : fallback);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

/** Icons only from the registries' own CDNs (no arbitrary hotlinks). */
function safeIconUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== 'https:') return null;
    if (host === 'cdn.modrinth.com' || host === 'hangarcdn.papermc.io'
      || host === 'hangar.papermc.io') return url.toString();
  } catch { /* ignore */ }
  return null;
}

const MODRINTH_ID_RE = /^[A-Za-z0-9_-]{2,64}$/;
const HANGAR_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const HANGAR_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

function validateKindSource(
  profile: InstallerProfile, source: string, kind: string,
  opts: { allowModpack?: boolean } = {},
): { source: AddonSource; kind: InstallerKind } {
  if (source !== 'modrinth' && source !== 'hangar') fail('invalid', 'Nguồn không hợp lệ.');
  if (kind !== 'modpack' && !ADDON_KINDS.includes(kind as AddonKind)) {
    fail('invalid', 'Loại nội dung không hợp lệ.');
  }
  if (kind === 'modpack' && opts.allowModpack === false) {
    fail('invalid', 'Modpack cài qua luồng modpack riêng, không phải cài file đơn.');
  }
  if (!profile.kinds.includes(kind as InstallerKind)) {
    fail('incompatible', kind === 'modpack'
      ? 'Modpack .mrpack chỉ cài được trên server Modded (Fabric/Forge/NeoForge); server Paper/Purpur/Folia chạy plugin, không chạy mod.'
      : `Server ${profile.loader} không dùng loại ${kind}.`, 409);
  }
  if (source === 'hangar' && (kind !== 'plugin' || !profile.hangar)) {
    fail('incompatible', 'Hangar chỉ có plugin PAPER cho server Paper/Purpur.', 409);
  }
  return { source: source as AddonSource, kind: kind as InstallerKind };
}

function validateProjectId(source: AddonSource, projectId: string) {
  const re = source === 'modrinth' ? MODRINTH_ID_RE : HANGAR_SLUG_RE;
  if (!re.test(projectId)) fail('invalid', 'Mã dự án không hợp lệ.');
}

/* ---------------- Modrinth ---------------- */

export function buildModrinthSearchUrl(
  profile: InstallerProfile, kind: InstallerKind, query: string, offset: number,
): string {
  const facets: string[][] = [[`project_type:${kind}`], [`versions:${profile.mcVersion}`]];
  const loaders = profile.loaders[kind] ?? [];
  if (loaders.length) facets.push(loaders.map((loader) => `categories:${loader}`));
  const params = new URLSearchParams({
    query,
    facets: JSON.stringify(facets),
    index: query ? 'relevance' : 'downloads',
    offset: String(offset),
    limit: String(ADDON_SEARCH_PAGE),
  });
  return `https://api.modrinth.com/v2/search?${params}`;
}

export function parseModrinthSearch(json: unknown, kind: InstallerKind): {
  hits: AddonSearchHit[]; total: number;
} {
  const root = record(json);
  const hits = (Array.isArray(root.hits) ? root.hits : []).flatMap((raw) => {
    const hit = record(raw);
    const projectId = str(hit.project_id);
    if (!MODRINTH_ID_RE.test(projectId)) return [];
    // Multi-type projects (e.g. LuckPerms: mod+plugin) report a primary
    // project_type plus all_project_types; accept kind membership there.
    const types = strList(hit.all_project_types);
    if (types.length ? !types.includes(kind)
      : str(hit.project_type) && str(hit.project_type) !== kind) return [];
    return [{
      source: 'modrinth' as const,
      kind,
      projectId,
      slug: str(hit.slug),
      title: str(hit.title, projectId).slice(0, 120),
      description: str(hit.description).slice(0, 300),
      author: str(hit.author).slice(0, 80),
      downloads: num(hit.downloads),
      follows: num(hit.follows),
      iconUrl: safeIconUrl(hit.icon_url),
      categories: strList(hit.display_categories).slice(0, 6),
      updatedAt: typeof hit.date_modified === 'string' ? hit.date_modified : null,
      installedVersion: null,
    }];
  });
  return { hits, total: num(root.total_hits) };
}

export function buildModrinthVersionsUrl(
  profile: InstallerProfile, kind: InstallerKind, projectId: string,
): string {
  const params = new URLSearchParams({
    loaders: JSON.stringify(profile.loaders[kind] ?? []),
    game_versions: JSON.stringify([profile.mcVersion]),
  });
  return `https://api.modrinth.com/v2/project/${encodeURIComponent(projectId)}/version?${params}`;
}

/** Primary file of a Modrinth version (primary flag, else first). */
function modrinthPrimaryFile(version: Record<string, unknown>): Record<string, unknown> | null {
  const files = Array.isArray(version.files) ? version.files.map(record) : [];
  return files.find((f) => f.primary === true) ?? files[0] ?? null;
}

const LOADER_FILE_TOKENS = [
  'neoforge', 'fabric', 'forge', 'quilt', 'folia', 'purpur', 'paper', 'spigot', 'bukkit',
];
function fileNameLoaderTokens(fileName: string): string[] {
  const lower = fileName.toLowerCase();
  return LOADER_FILE_TOKENS.filter((token) =>
    new RegExp(`(^|[-_.+() ])${token}([-_.+() ]|$)`).test(lower));
}

/**
 * M8 (bughunt8): Modrinth compatibility is version-level but files
 * carry no loader field. A multi-loader version shipping one jar per
 * loader (primary = fabric) must not install the fabric jar on a
 * Forge server. Pick the file whose name names this profile's loader
 * (or a wanted loader); when several main files exist, the version
 * spans loaders outside the wanted set, and no file names a wanted
 * loader, refuse instead of guessing.
 */
export function selectModrinthFile(
  version: Record<string, unknown>, profile: InstallerProfile, kind: AddonKind,
): { file: Record<string, unknown> | null; blockedReason: string | null } {
  const files = (Array.isArray(version.files) ? version.files.map(record) : [])
    .filter((f) => safeAddonFileName(f.filename, kind));
  if (!files.length) return { file: modrinthPrimaryFile(version), blockedReason: 'bad-file' };
  const main = files.filter((f) =>
    !/[-_.](sources|javadoc|dev|api)[-_.]/i.test(String(f.filename)));
  const candidates = main.length ? main : files;
  if (candidates.length === 1) return { file: candidates[0], blockedReason: null };
  /* Datapack/resourcepack have a single loader facet; per-loader
     file splitting is a plugin/mod shape only. */
  if (kind !== 'plugin' && kind !== 'mod') {
    return { file: modrinthPrimaryFile(version), blockedReason: null };
  }
  const wanted = profile.loaders[kind] ?? [];
  const byToken = (tokens: string[]) => candidates.filter((f) =>
    fileNameLoaderTokens(String(f.filename)).some((t) => tokens.includes(t)));
  const profileMatches = byToken([profile.loader]);
  const wantedMatches = profileMatches.length ? profileMatches : byToken(wanted);
  if (wantedMatches.length) {
    return {
      file: wantedMatches.find((f) => f.primary === true) ?? wantedMatches[0],
      blockedReason: null,
    };
  }
  const versionLoaders = strList(version.loaders).map((l) => l.toLowerCase());
  const spansForeignLoader = versionLoaders.some((l) => !wanted.includes(l));
  const anyLoaderNamed = candidates.some((f) =>
    fileNameLoaderTokens(String(f.filename)).length > 0);
  if (spansForeignLoader || anyLoaderNamed) {
    return { file: null, blockedReason: 'loader-file' };
  }
  return { file: modrinthPrimaryFile(version), blockedReason: null };
}

const KIND_EXT: Record<AddonKind, string> = {
  plugin: '.jar', mod: '.jar', datapack: '.zip', resourcepack: '.zip',
};
const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._+\-() ]{0,179}$/;

export function safeAddonFileName(raw: unknown, kind: AddonKind): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.trim();
  if (!FILE_NAME_RE.test(name) || name.includes('..')) return null;
  if (!name.toLowerCase().endsWith(KIND_EXT[kind])) return null;
  return name;
}

function modrinthVersionCompatible(
  profile: InstallerProfile, kind: AddonKind, version: Record<string, unknown>,
): boolean {
  const loaders = strList(version.loaders).map((l) => l.toLowerCase());
  const wanted = profile.loaders[kind] ?? [];
  if (wanted.length && !loaders.some((l) => wanted.includes(l))) return false;
  return strList(version.game_versions).includes(profile.mcVersion);
}

export function parseModrinthVersions(
  json: unknown, profile: InstallerProfile, kind: AddonKind, projectId: string,
): AddonVersion[] {
  const list = Array.isArray(json) ? json : [];
  return list.flatMap((raw) => {
    const version = record(raw);
    const versionId = str(version.id);
    if (!MODRINTH_ID_RE.test(versionId)) return [];
    if (str(version.project_id) && str(version.project_id) !== projectId) return [];
    if (!modrinthVersionCompatible(profile, kind, version)) return [];
    const { file, blockedReason: loaderBlocked } = selectModrinthFile(version, profile, kind);
    const fileName = file ? safeAddonFileName(file.filename, kind) : null;
    const size = file ? num(file.size) : 0;
    const dependencies = (Array.isArray(version.dependencies) ? version.dependencies : [])
      .map((rawDep) => {
        const dep = record(rawDep);
        const depProject = str(dep.project_id);
        return {
          name: depProject || '—',
          projectId: MODRINTH_ID_RE.test(depProject) ? depProject : null,
          required: str(dep.dependency_type) === 'required',
          type: str(dep.dependency_type, 'optional'),
          externalUrl: null,
          installed: false,
        };
      })
      .filter((dep) => dep.type !== 'embedded');
    return [{
      source: 'modrinth' as const,
      kind,
      projectId,
      versionId,
      versionName: str(version.version_number, versionId).slice(0, 80),
      versionType: str(version.version_type, 'release'),
      publishedAt: typeof version.date_published === 'string' ? version.date_published : null,
      downloads: num(version.downloads),
      fileName,
      sizeBytes: size > 0 ? size : null,
      gameVersions: strList(version.game_versions).slice(0, 12),
      loaders: strList(version.loaders).slice(0, 8),
      dependencies,
      installable: Boolean(fileName) && !loaderBlocked
        && size > 0 && size <= ARTIFACT_MAX_BYTES,
      blockedReason: loaderBlocked
        ?? (!fileName
          ? 'bad-file'
          : size > ARTIFACT_MAX_BYTES ? 'too-large' : null),
    }];
  }).sort((a, b) => String(b.publishedAt ?? '').localeCompare(String(a.publishedAt ?? '')))
    .slice(0, 30);
}

/* ---------------- Hangar ---------------- */

export function buildHangarSearchUrl(
  profile: InstallerProfile, query: string, offset: number,
): string {
  const params = new URLSearchParams({
    platform: 'PAPER',
    version: profile.mcVersion,
    sort: query ? 'downloads' : 'downloads',
    limit: String(ADDON_SEARCH_PAGE),
    offset: String(offset),
  });
  if (query) params.set('query', query);
  return `https://hangar.papermc.io/api/v1/projects?${params}`;
}

export function parseHangarSearch(json: unknown): { hits: AddonSearchHit[]; total: number } {
  const root = record(json);
  const pagination = record(root.pagination);
  const hits = (Array.isArray(root.result) ? root.result : []).flatMap((raw) => {
    const project = record(raw);
    const namespace = record(project.namespace);
    const slug = str(namespace.slug) || str(project.name);
    if (!HANGAR_SLUG_RE.test(slug)) return [];
    if (str(project.visibility) && str(project.visibility) !== 'public') return [];
    const stats = record(project.stats);
    const settings = record(project.settings);
    return [{
      source: 'hangar' as const,
      kind: 'plugin' as const,
      projectId: slug,
      slug,
      title: str(project.name, slug).slice(0, 120),
      description: str(project.description).slice(0, 300),
      author: str(namespace.owner).slice(0, 80),
      downloads: num(stats.downloads),
      follows: num(stats.stars),
      iconUrl: safeIconUrl(project.avatarUrl),
      categories: [str(project.category)].filter(Boolean),
      updatedAt: typeof project.lastUpdated === 'string' ? project.lastUpdated : null,
      installedVersion: null,
    }];
  });
  return { hits, total: num(pagination.count) };
}

/**
 * Hangar platformDependencies entries: exact ("1.21.4"), wildcard
 * ("1.21.x") or range ("1.16-1.18.2", "1.20-1.21.x"). Compare dotted
 * numeric segments; non-numeric MC versions (snapshots) only match
 * exact entries.
 */
export function hangarVersionMatches(entry: string, mcVersion: string): boolean {
  const wanted = entry.trim();
  if (!wanted) return false;
  if (wanted === mcVersion) return true;
  const parse = (v: string): number[] | null => {
    const parts = v.split('.');
    if (parts.some((p) => !/^\d+$/.test(p))) return null;
    return parts.map(Number);
  };
  const target = parse(mcVersion);
  if (!target) return false;
  const cmp = (a: number[], b: number[]) => {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const diff = (a[i] ?? 0) - (b[i] ?? 0);
      if (diff) return diff;
    }
    return 0;
  };
  if (wanted.endsWith('.x') && !wanted.includes('-')) {
    const prefix = parse(wanted.slice(0, -2));
    return Boolean(prefix) && prefix!.every((n, i) => target[i] === n);
  }
  const range = wanted.split('-');
  if (range.length === 2) {
    const low = parse(range[0]);
    const wildcard = range[1].endsWith('.x');
    const high = parse(wildcard ? range[1].slice(0, -2) : range[1]);
    if (!low || !high) return false;
    if (cmp(target, low) < 0) return false;
    // "1.20-1.21.x" includes every 1.21.*; a plain high bound is
    // inclusive at its own precision ("1.16-1.18" includes 1.18.2,
    // "1.16-1.18.2" stops at 1.18.2).
    if (wildcard || high.length < 3) {
      return cmp(target.slice(0, high.length), high) <= 0;
    }
    return cmp(target, high) <= 0;
  }
  const exact = parse(wanted);
  // "1.21" covers 1.21.x patch releases.
  return Boolean(exact) && exact!.length < target.length
    && exact!.every((n, i) => target[i] === n);
}

function hangarPaperEntry(version: Record<string, unknown>): Record<string, unknown> | null {
  const downloads = record(version.downloads);
  const entry = downloads.PAPER;
  return entry && typeof entry === 'object' && !Array.isArray(entry)
    ? entry as Record<string, unknown> : null;
}

function hangarVersionCompatible(
  profile: InstallerProfile, version: Record<string, unknown>,
): boolean {
  if (str(version.visibility) && str(version.visibility) !== 'public') return false;
  if (!hangarPaperEntry(version)) return false;
  const deps = record(version.platformDependencies);
  const entries = strList(deps.PAPER);
  if (!entries.length) return false;
  return entries.some((entry) => hangarVersionMatches(entry, profile.mcVersion));
}

export function parseHangarVersions(
  json: unknown, profile: InstallerProfile, projectId: string,
): AddonVersion[] {
  const root = record(json);
  const list = Array.isArray(root.result) ? root.result : Array.isArray(json) ? json : [];
  return list.flatMap((raw) => {
    const version = record(raw);
    const name = str(version.name);
    if (!HANGAR_VERSION_RE.test(name)) return [];
    if (!hangarVersionCompatible(profile, version)) return [];
    const entry = hangarPaperEntry(version)!;
    const fileInfo = record(entry.fileInfo);
    const external = typeof entry.externalUrl === 'string' && entry.externalUrl !== '';
    const hosted = typeof entry.downloadUrl === 'string' && entry.downloadUrl !== '';
    const fileName = safeAddonFileName(fileInfo.name, 'plugin');
    const size = num(fileInfo.sizeBytes);
    const channel = record(version.channel);
    const stats = record(version.stats);
    const pluginDeps = record(version.pluginDependencies);
    const dependencies = (Array.isArray(pluginDeps.PAPER) ? pluginDeps.PAPER : [])
      .map((rawDep) => {
        const dep = record(rawDep);
        const externalUrl = typeof dep.externalUrl === 'string' && dep.externalUrl
          ? dep.externalUrl : null;
        return {
          name: str(dep.name, '—').slice(0, 80),
          /* L2: Hangar deps carry a display name, not a slug — never
             guess slug = name (wrong-project hint/install target). */
          projectId: null,
          required: dep.required === true,
          type: dep.required === true ? 'required' : 'optional',
          externalUrl,
          installed: false,
        };
      });
    const depsVersions = record(version.platformDependencies);
    return [{
      source: 'hangar' as const,
      kind: 'plugin' as const,
      projectId,
      versionId: name,
      versionName: name,
      versionType: str(channel.name, 'Release'),
      publishedAt: typeof version.createdAt === 'string' ? version.createdAt : null,
      downloads: num(stats.totalDownloads),
      fileName,
      sizeBytes: size > 0 ? size : null,
      gameVersions: strList(depsVersions.PAPER).slice(0, 12),
      loaders: ['paper'],
      dependencies,
      installable: hosted && !external && Boolean(fileName)
        && size > 0 && size <= ARTIFACT_MAX_BYTES,
      blockedReason: external || !hosted
        ? 'external-only'
        : !fileName ? 'bad-file' : size > ARTIFACT_MAX_BYTES ? 'too-large' : null,
    }];
  }).sort((a, b) => String(b.publishedAt ?? '').localeCompare(String(a.publishedAt ?? '')))
    .slice(0, 30);
}

export function buildHangarVersionsUrl(profile: InstallerProfile, projectId: string): string {
  const params = new URLSearchParams({
    platform: 'PAPER',
    platformVersion: profile.mcVersion,
    limit: '25',
    offset: '0',
  });
  return `https://hangar.papermc.io/api/v1/projects/${encodeURIComponent(projectId)}/versions?${params}`;
}

/* ------------------------------------------------------------------ */
/* Search / versions (read paths)                                      */
/* ------------------------------------------------------------------ */

function markInstalled(serviceId: string, hits: AddonSearchHit[]): AddonSearchHit[] {
  const installed = listInstalledAddons(serviceId);
  const byKey = new Map(installed.map((row) =>
    [`${row.source}:${row.kind}:${row.project_id}`, row.version_name]));
  const pack = getInstalledModpack(serviceId);
  for (const hit of hits) {
    hit.installedVersion = byKey.get(`${hit.source}:${hit.kind}:${hit.projectId}`)
      ?? (hit.kind === 'modpack' && pack && pack.project_id === hit.projectId
        ? pack.version_name : null);
  }
  return hits;
}

export async function searchAddons(
  ctx: InstallerContext,
  input: { source: string; kind: string; query?: string; offset?: number },
): Promise<{ hits: AddonSearchHit[]; total: number; offset: number }> {
  const profile = requireProfile(ctx);
  const { source, kind } = validateKindSource(profile, input.source, input.kind);
  const query = (input.query ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80);
  const offset = Math.min(10_000, Math.max(0, Math.floor(input.offset ?? 0) || 0));
  const result = source === 'modrinth'
    ? parseModrinthSearch(
      await fetchUpstreamJson(buildModrinthSearchUrl(profile, kind, query, offset),
        MODRINTH_API_HOSTS, 'Modrinth'), kind)
    : parseHangarSearch(
      await fetchUpstreamJson(buildHangarSearchUrl(profile, query, offset),
        HANGAR_API_HOSTS, 'Hangar'));
  return { hits: markInstalled(ctx.serviceId, result.hits), total: result.total, offset };
}

function markDependencyInstalled(
  serviceId: string, source: AddonSource, versions: AddonVersion[],
) {
  const installed = listInstalledAddons(serviceId)
    .filter((r) => r.source === source);
  const idsFor = (kind: InstallerKind) =>
    new Set(installed.filter((r) => r.kind === kind).map((r) => r.project_id));
  /* L2 (bughunt8): never match on the client-supplied project_name
     label, and never cross source/kind boundaries. Name matching is
     only for id-less deps (Hangar) against the server-resolved
     project id/slug of the same source. */
  const slugsFor = (kind: InstallerKind) => new Set(installed
    .filter((r) => r.kind === kind)
    .flatMap((r) => [r.project_id.toLowerCase(), r.project_slug.toLowerCase()])
    .filter(Boolean));
  for (const version of versions) {
    const ids = idsFor(version.kind);
    const slugs = slugsFor(version.kind);
    for (const dep of version.dependencies) {
      dep.installed = dep.projectId
        ? ids.has(dep.projectId)
        : slugs.has(dep.name.toLowerCase());
    }
  }
}

export async function listAddonVersions(
  ctx: InstallerContext,
  input: { source: string; kind: string; projectId: string },
): Promise<AddonVersion[]> {
  const profile = requireProfile(ctx);
  const { source, kind } = validateKindSource(profile, input.source, input.kind);
  validateProjectId(source, input.projectId);
  const versions = source === 'modrinth'
    ? kind === 'modpack'
      ? parseModpackVersions(
        await fetchUpstreamJson(buildModrinthVersionsUrl(profile, kind, input.projectId),
          MODRINTH_API_HOSTS, 'Modrinth'), profile, input.projectId)
      : parseModrinthVersions(
        await fetchUpstreamJson(buildModrinthVersionsUrl(profile, kind, input.projectId),
          MODRINTH_API_HOSTS, 'Modrinth'), profile, kind, input.projectId)
    : parseHangarVersions(
      await fetchUpstreamJson(buildHangarVersionsUrl(profile, input.projectId),
        HANGAR_API_HOSTS, 'Hangar'), profile, input.projectId);
  if (source === 'modrinth') await resolveModrinthDependencyNames(versions);
  markDependencyInstalled(ctx.serviceId, source, versions);
  return versions;
}

/** Modrinth dependencies carry ids only; resolve display names in one
 *  bulk call (best-effort: hints still show the id on failure). */
async function resolveModrinthDependencyNames(versions: AddonVersion[]) {
  const ids = [...new Set(versions.flatMap((v) =>
    v.dependencies.map((d) => d.projectId).filter((id): id is string => Boolean(id))))]
    .slice(0, 50);
  if (!ids.length) return;
  try {
    const params = new URLSearchParams({ ids: JSON.stringify(ids) });
    const json = await fetchUpstreamJson(
      `https://api.modrinth.com/v2/projects?${params}`, MODRINTH_API_HOSTS, 'Modrinth');
    const names = new Map<string, string>();
    for (const raw of Array.isArray(json) ? json : []) {
      const project = record(raw);
      if (str(project.id)) names.set(str(project.id), str(project.title, str(project.slug)));
    }
    for (const version of versions) {
      for (const dep of version.dependencies) {
        if (dep.projectId && names.has(dep.projectId)) dep.name = names.get(dep.projectId)!;
      }
    }
  } catch { /* hint names are cosmetic */ }
}

/* ------------------------------------------------------------------ */
/* File placement (agent / Docker), test-seamable                      */
/* ------------------------------------------------------------------ */

function nodeFor(ctx: InstallerContext): InfraNode {
  const node = ctx.nodeId ? getInfraNode(ctx.nodeId) : null;
  if (!node || !ctx.containerId) fail('unlinked', 'Server chưa gắn container/node nên chưa cài được.', 409);
  return node!;
}
const isAgent = (node: InfraNode) => node.driver === 'mica-agent';
/* H2 (bughunt8): installer writes are artifacts up to 64MB, not 1MB
   editor saves — pass the artifact cap explicitly or every real
   plugin/mod >1MB 413s on docker-driver nodes. */
const dockerOpts = { confineRoot: '/app', maxBytes: ARTIFACT_MAX_BYTES };

const fileOps = {
  async ensureDir(ctx: InstallerContext, dir: string) {
    if (deps.ensureDir) return deps.ensureDir(ctx, dir);
    const node = nodeFor(ctx);
    if (isAgent(node)) await mkdirAgentPath(node, ctx.containerId!, dir);
    else await mkdirDockerPath(node, ctx.containerId!, `/app/${dir}`, dockerOpts);
  },
  async listFiles(
    ctx: InstallerContext, dir: string,
  ): Promise<{ entries: AddonFileEntry[]; truncated: boolean }> {
    if (deps.listFiles) {
      const result = await deps.listFiles(ctx, dir);
      return Array.isArray(result)
        ? { entries: result.map((name) => ({ name, size: null })), truncated: false }
        : result;
    }
    const node = nodeFor(ctx);
    if (isAgent(node)) {
      /* M2: honour the agent's truncated flag — a partial listing
         must never read as "no clash". */
      const { entries, truncated } = await listAgentFiles(node, ctx.containerId!, dir);
      return {
        entries: entries.filter((e) => e.type !== 'dir')
          .map((e) => ({ name: e.name, size: e.size })),
        truncated: truncated === true,
      };
    }
    const { entries } = await listDockerFiles(node, ctx.containerId!, `/app/${dir}`, dockerOpts);
    return {
      entries: entries.filter((e) => !e.isDir).map((e) => ({
        name: e.name,
        size: /^\d+$/.test(e.size) ? Number(e.size) : null,
      })),
      truncated: false,
    };
  },
  async readFile(ctx: InstallerContext, relPath: string): Promise<string> {
    if (deps.readFile) return deps.readFile(ctx, relPath);
    const node = nodeFor(ctx);
    if (isAgent(node)) {
      return (await readAgentFile(node, ctx.containerId!, relPath)).content;
    }
    return (await readDockerFile(node, ctx.containerId!, `/app/${relPath}`, dockerOpts)).content;
  },
  async writeFile(ctx: InstallerContext, relPath: string, bytes: Uint8Array) {
    if (deps.writeFile) return deps.writeFile(ctx, relPath, bytes);
    const node = nodeFor(ctx);
    if (isAgent(node)) await writeAgentFileBytes(node, ctx.containerId!, relPath, bytes);
    else await writeDockerFileBytes(node, ctx.containerId!, `/app/${relPath}`, bytes, dockerOpts);
  },
  async renameFile(
    ctx: InstallerContext, from: string, to: string, opts: { replace?: boolean } = {},
  ) {
    if (deps.renameFile) return deps.renameFile(ctx, from, to, opts);
    const node = nodeFor(ctx);
    if (isAgent(node)) {
      await renameAgentPath(node, ctx.containerId!, from, to, opts);
    } else {
      await renameDockerPath(node, ctx.containerId!, `/app/${from}`, `/app/${to}`,
        { ...dockerOpts, replace: opts.replace === true });
    }
  },
  async deleteFile(ctx: InstallerContext, relPath: string) {
    if (deps.deleteFile) return deps.deleteFile(ctx, relPath);
    const node = nodeFor(ctx);
    if (isAgent(node)) await deleteAgentPath(node, ctx.containerId!, relPath);
    else await deleteDockerPath(node, ctx.containerId!, `/app/${relPath}`, dockerOpts);
  },
};

/* ------------------------------------------------------------------ */
/* Install / update / remove                                           */
/* ------------------------------------------------------------------ */

interface ResolvedInstall {
  projectSlug: string;
  projectName: string;
  versionName: string;
  versionPublishedAt: number | null;
  fileName: string;
  bytes: Uint8Array;
  sha256: string;
  dependencies: AddonDependencyHint[];
}

async function resolveModrinthInstall(
  profile: InstallerProfile, kind: AddonKind, projectId: string, versionId: string,
): Promise<ResolvedInstall> {
  const json = await fetchUpstreamJson(
    `https://api.modrinth.com/v2/version/${encodeURIComponent(versionId)}`,
    MODRINTH_API_HOSTS, 'Modrinth', { fresh: true });
  const version = record(json);
  if (str(version.id) !== versionId || str(version.project_id) !== projectId) {
    fail('not-found', 'Phiên bản không thuộc dự án đã chọn trên Modrinth.', 404);
  }
  if (!modrinthVersionCompatible(profile, kind, version)) {
    fail('incompatible',
      `Phiên bản này không khớp Minecraft ${profile.mcVersion} / ${profile.loader} của server.`, 409);
  }
  const { file, blockedReason } = selectModrinthFile(version, profile, kind);
  const fileName = file ? safeAddonFileName(file.filename, kind) : null;
  if (blockedReason === 'loader-file') {
    fail('incompatible',
      `Phiên bản này đóng gói nhiều file cho nhiều loader và không có file nào ghi rõ ${profile.loader}; `
      + 'cài tự động có thể lấy nhầm file của loader khác nên bị chặn. Hãy tải tay đúng file từ Modrinth.', 409);
  }
  if (!file || !fileName) fail('incompatible', 'File chính của phiên bản không hợp lệ cho loại nội dung này.', 409);
  const size = num(file!.size);
  if (size <= 0 || size > ARTIFACT_MAX_BYTES) {
    fail('too-large', 'File vượt giới hạn 64MB của trình cài đặt.', 413);
  }
  const hashes = record(file!.hashes);
  const sha512 = str(hashes.sha512).toLowerCase();
  if (!/^[0-9a-f]{128}$/.test(sha512)) {
    fail('hash-mismatch', 'Modrinth không cung cấp sha512 để đối chiếu file.', 502);
  }
  const url = str(file!.url);
  try {
    assertAllowedArtifactHost(url, MODRINTH_DOWNLOAD_HOSTS);
  } catch {
    fail('host-blocked', 'Link tải không nằm trên host Modrinth cho phép (cdn.modrinth.com).', 502);
  }
  const bytes = await fetchUpstreamBytes(url, MODRINTH_DOWNLOAD_HOSTS, 'Modrinth');
  if (bytes.byteLength !== size
    || createHash('sha512').update(bytes).digest('hex') !== sha512) {
    fail('hash-mismatch', 'File tải về không khớp sha512/kích thước trên Modrinth; chưa ghi vào server.', 502);
  }
  const parsed = parseModrinthVersions([json], profile, kind, projectId)[0];
  return {
    projectSlug: '',
    projectName: str(version.name, projectId).slice(0, 120),
    versionName: str(version.version_number, versionId).slice(0, 80),
    versionPublishedAt: parsed?.publishedAt ? Date.parse(parsed.publishedAt) || null : null,
    fileName: fileName!,
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    dependencies: parsed?.dependencies ?? [],
  };
}

async function resolveHangarInstall(
  profile: InstallerProfile, projectId: string, versionId: string,
): Promise<ResolvedInstall> {
  const json = await fetchUpstreamJson(
    `https://hangar.papermc.io/api/v1/projects/${encodeURIComponent(projectId)}/versions/${encodeURIComponent(versionId)}`,
    HANGAR_API_HOSTS, 'Hangar', { fresh: true });
  const version = record(json);
  if (!hangarVersionCompatible(profile, version)) {
    fail('incompatible',
      `Phiên bản này không có file PAPER cho Minecraft ${profile.mcVersion}.`, 409);
  }
  const entry = hangarPaperEntry(version)!;
  if (typeof entry.downloadUrl !== 'string' || !entry.downloadUrl) {
    fail('external-only',
      'Phiên bản này chỉ có link tải ngoài Hangar nên không cài tự động được.', 409);
  }
  const fileInfo = record(entry.fileInfo);
  const pinnedSha = str(fileInfo.sha256Hash).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(pinnedSha)) {
    fail('hash-mismatch', 'Hangar không cung cấp sha256 để đối chiếu file.', 502);
  }
  // Reuse the recipe Hangar resolver: visibility, exact version, PAPER
  // file, hosted-only, host allowlist, hash/size pins.
  const artifact: RecipeArtifact = {
    kind: 'plugin',
    name: projectId,
    source: { type: 'hangar', projectId, versionId },
    fileName: safeAddonFileName(fileInfo.name, 'plugin') ?? 'plugin.jar',
    sha256: pinnedSha,
    sizeBytes: num(fileInfo.sizeBytes) || undefined,
  };
  let resolved;
  try {
    resolved = resolveHangarDownload(artifact, json);
  } catch (error) {
    const message = cleanRecipeMessage(error instanceof Error ? error.message : '');
    if (/externalUrl|link tải ngoài/i.test(message)) fail('external-only', message, 409);
    if (/host Hangar cho phép/i.test(message)) fail('host-blocked', message, 502);
    if (/64MB/i.test(message)) fail('too-large', message, 413);
    fail('incompatible', message || 'Phiên bản Hangar không cài tự động được.', 409);
  }
  const fileName = safeAddonFileName(resolved!.fileName, 'plugin');
  if (!fileName) fail('incompatible', 'Tên file trên Hangar không hợp lệ.', 409);
  const bytes = await fetchUpstreamBytes(resolved!.downloadUrl, HANGAR_DOWNLOAD_HOSTS, 'Hangar');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (bytes.byteLength !== resolved!.sizeBytes || sha256 !== resolved!.sha256) {
    fail('hash-mismatch', 'File tải về không khớp sha256/kích thước trên Hangar; chưa ghi vào server.', 502);
  }
  const parsed = parseHangarVersions({ result: [json] }, profile, projectId)[0];
  return {
    projectSlug: projectId,
    projectName: projectId,
    versionName: str(version.name, versionId).slice(0, 80),
    versionPublishedAt: parsed?.publishedAt ? Date.parse(parsed.publishedAt) || null : null,
    fileName: fileName!,
    bytes,
    sha256,
    dependencies: parsed?.dependencies ?? [],
  };
}

/**
 * M4 (bughunt8): re-load the service context and re-check operable +
 * profile identity. Called at entry and again after the (<=120s)
 * download, before any write: suspension/expiry/termination or a
 * container/node/loader reassignment mid-download must stop the
 * write to the snapshotted container.
 */
function refreshOperableContext(ctx: InstallerContext): InstallerContext {
  const fresh = getInstallerContext(ctx.serviceId, nowMs());
  if (!fresh) fail('not-found', 'Không tìm thấy dịch vụ.', 404);
  requireOperable(fresh!);
  const before = ctx.profile;
  const after = fresh!.profile!;
  if (before && (before.mcVersion !== after.mcVersion
    || before.loader !== after.loader || before.eggId !== after.eggId)) {
    fail('incompatible',
      'Cấu hình Minecraft/loader của server vừa thay đổi; tải lại trang rồi cài lại để lọc đúng phiên bản.', 409);
  }
  if (ctx.containerId && fresh!.containerId !== ctx.containerId) {
    fail('unlinked', 'Container của server vừa thay đổi; tải lại trang rồi thử lại.', 409);
  }
  if (ctx.nodeId && fresh!.nodeId !== ctx.nodeId) {
    fail('unlinked', 'Node của server vừa thay đổi; tải lại trang rồi thử lại.', 409);
  }
  return fresh!;
}

/**
 * L4 (bughunt8): datapacks belong in `<level-name>/datapacks`, not
 * always `world/datapacks`. Read level-name from server.properties
 * (missing file/key = Minecraft default `world`); a level name that
 * is not a single safe path segment fails closed.
 */
export function parseLevelName(properties: string): string | null {
  for (const line of properties.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    if (trimmed.slice(0, eq).trim() === 'level-name') {
      return trimmed.slice(eq + 1).trim() || null;
    }
  }
  return null;
}

async function resolveTargetDir(ctx: InstallerContext, kind: AddonKind): Promise<string> {
  if (kind !== 'datapack') return ARTIFACT_TARGET_DIRS[kind];
  let level = 'world';
  try {
    const properties = await fileOps.readFile(ctx, 'server.properties');
    level = parseLevelName(properties) ?? 'world';
  } catch {
    /* No server.properties yet (never booted): MC default world. */
    return ARTIFACT_TARGET_DIRS.datapack;
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(level) || level.includes('..')) {
    fail('invalid',
      `level-name "${level.slice(0, 64)}" trong server.properties không phải tên thư mục an toàn; `
      + 'sửa level-name rồi cài datapack lại.', 409);
  }
  return `${level}/datapacks`;
}

/**
 * One-click install (or update when the project is already installed):
 * resolve + hash-verify upstream, write via a temp name + rename so a
 * failed write never leaves a half-written jar, then pin the record.
 * Project display name/slug come from the client search hit only as a
 * label; ids/version/file/hash are always re-resolved server-side.
 */
export async function installAddon(
  ctxIn: InstallerContext,
  input: {
    source: string; kind: string; projectId: string; versionId: string;
    projectName?: string; projectSlug?: string; overwrite?: boolean;
    actorId: number;
  },
): Promise<{ addon: InstalledAddon; updated: boolean; missingDependencies: AddonDependencyHint[]; warning: string | null }> {
  /* M1: serialize install/remove per service for the whole flow. */
  return withServiceInstallLock(ctxIn.serviceId, async () => {
    let ctx = refreshOperableContext(ctxIn);
    const profile = ctx.profile!;
    const { source, kind: kindRaw } = validateKindSource(profile, input.source, input.kind, { allowModpack: false });
    const kind = kindRaw as AddonKind;
    validateProjectId(source, input.projectId);
    const versionRe = source === 'modrinth' ? MODRINTH_ID_RE : HANGAR_VERSION_RE;
    if (!versionRe.test(input.versionId)) fail('invalid', 'Mã phiên bản không hợp lệ.');

    ensureAddonTables();
    const db = database();
    const readExisting = () => db.query<InstalledAddon, [string, string, string, string]>(
      'SELECT * FROM service_addons WHERE service_id = ? AND source = ? AND kind = ? AND project_id = ?',
    ).get(ctx.serviceId, source, kind, input.projectId) ?? null;
    const assertCountCap = (existing: InstalledAddon | null) => {
      if (existing) return;
      const count = db.query<{ n: number }, [string]>(
        'SELECT COUNT(*) AS n FROM service_addons WHERE service_id = ?',
      ).get(ctx.serviceId)?.n ?? 0;
      if (count >= ADDON_MAX_INSTALLED) {
        fail('limit', `Server đã có ${ADDON_MAX_INSTALLED} plugin/mod được quản lý; gỡ bớt trước khi cài thêm.`, 409);
      }
    };
    assertCountCap(readExisting());

    const resolved = source === 'modrinth'
      ? await resolveModrinthInstall(profile, kind, input.projectId, input.versionId)
      : await resolveHangarInstall(profile, input.projectId, input.versionId);

    /* M4: suspension/expiry/reassignment during the download stops
       the write; M1: existing/count are re-read after the download
       inside the lock. */
    ctx = refreshOperableContext(ctx);
    const existing = readExisting();
    assertCountCap(existing);

    /* L10: managed-addon disk budget on BOTH drivers (docker-direct
       had no quota check at all), with replaced-bytes credit for the
       row being updated. */
    if (ctx.diskBytes) {
      const managed = db.query<{ total: number }, [string]>(
        'SELECT COALESCE(SUM(size_bytes), 0) AS total FROM service_addons WHERE service_id = ?',
      ).get(ctx.serviceId)?.total ?? 0;
      const projected = managed - (existing?.size_bytes ?? 0) + resolved.bytes.byteLength;
      if (projected > ctx.diskBytes) {
        fail('limit',
          'Tổng dung lượng plugin/mod đã cài sẽ vượt dung lượng đĩa của gói dịch vụ; gỡ bớt trước khi cài thêm.', 409);
      }
    }

    const targetDir = await resolveTargetDir(ctx, kind);
    const relPath = `${targetDir}/${resolved.fileName}`;
    /* M2 (bughunt8): fail closed — a failed mkdir/list (or a
       truncated agent listing) aborts the install instead of reading
       as "no clash" and silently overwriting a manual/tracked file
       once rename can replace (H1). */
    try {
      await fileOps.ensureDir(ctx, targetDir);
    } catch {
      fail('upstream', `Không tạo/mở được thư mục ${targetDir}/ trên server qua node; chưa cài gì.`, 502);
    }
    let listing: { entries: AddonFileEntry[]; truncated: boolean };
    try {
      listing = await fileOps.listFiles(ctx, targetDir);
    } catch {
      fail('upstream', `Không liệt kê được thư mục ${targetDir}/ trên server qua node; chưa cài gì để tránh ghi đè nhầm.`, 502);
    }
    if (listing!.truncated) {
      fail('upstream',
        `Thư mục ${targetDir}/ có quá nhiều file để kiểm tra trùng tên an toàn; dọn bớt file rồi thử lại.`, 502);
    }
    const clash = listing!.entries
      .find((e) => e.name.toLowerCase() === resolved.fileName.toLowerCase())?.name;
    /* M2: tracked-owner check runs unconditionally — another row may
       own this path even while its file is currently missing. */
    const trackedByOther = db.query<{ id: string }, [string, string, string]>(
      `SELECT id FROM service_addons
       WHERE service_id = ? AND target_dir = ? AND lower(file_name) = lower(?)`,
    ).get(ctx.serviceId, targetDir, resolved.fileName);
    if (trackedByOther && trackedByOther.id !== existing?.id) {
      fail('file-exists',
        `File ${resolved.fileName} đang thuộc một plugin/mod khác đã cài; gỡ bản đó trước.`, 409,
        { fileName: resolved.fileName });
    }
    const ownTracked = Boolean(trackedByOther && trackedByOther.id === existing?.id);
    if (clash && !ownTracked && !input.overwrite) {
      fail('file-exists',
        `Đã có file ${clash} trong ${targetDir}/ (cài tay?). Xác nhận ghi đè để tiếp tục.`, 409,
        { fileName: clash });
    }

    const suffix = randomUUID().slice(0, 8);
    const tmpPath = `${targetDir}/.${resolved.fileName}.mica-tmp-${suffix}`;
    /* H1 + rollback: when an authorized clash file exists, move it to
       a backup name first, then rename the verified temp into place
       with explicit replace semantics. If the DB pin then fails, the
       previously working jar is restored instead of deleted. The
       backup name is a dotfile non-jar, so a running server never
       loads it. */
    const backupPath = clash
      ? `${targetDir}/.${clash}.mica-bak-${suffix}` : null;
    let backedUp = false;
    try {
      await fileOps.writeFile(ctx, tmpPath, resolved.bytes);
      if (backupPath && clash) {
        await fileOps.renameFile(ctx, `${targetDir}/${clash}`, backupPath);
        backedUp = true;
      }
      await fileOps.renameFile(ctx, tmpPath, relPath, { replace: Boolean(clash) });
    } catch (error) {
      await fileOps.deleteFile(ctx, tmpPath).catch(() => undefined);
      if (backedUp && backupPath && clash) {
        await fileOps.renameFile(ctx, backupPath, `${targetDir}/${clash}`,
          { replace: true }).catch(() => undefined);
      }
      if (error instanceof InstallerError) throw error;
      fail('upstream', 'Không ghi được file vào server qua node; thử lại sau.', 502);
    }

    const now = nowMs();
    const label = (input.projectName ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ')
      .trim().slice(0, 120);
    const slugLabel = (input.projectSlug ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
    const id = existing?.id ?? randomUUID();
    try {
      db.query(`INSERT INTO service_addons
        (id, service_id, source, kind, project_id, project_slug, project_name,
         version_id, version_name, version_published_at, file_name, target_dir,
         sha256, size_bytes, installed_by, installed_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(service_id, source, kind, project_id) DO UPDATE SET
          project_slug = excluded.project_slug,
          project_name = excluded.project_name,
          version_id = excluded.version_id,
          version_name = excluded.version_name,
          version_published_at = excluded.version_published_at,
          file_name = excluded.file_name,
          target_dir = excluded.target_dir,
          sha256 = excluded.sha256,
          size_bytes = excluded.size_bytes,
          installed_by = excluded.installed_by,
          updated_at = excluded.updated_at`)
        .run(id, ctx.serviceId, source, kind, input.projectId,
          slugLabel || resolved.projectSlug,
          label || resolved.projectName,
          input.versionId, resolved.versionName, resolved.versionPublishedAt,
          resolved.fileName, targetDir, resolved.sha256, resolved.bytes.byteLength,
          input.actorId, existing?.installed_at ?? now, now);
    } catch (error) {
      /* Pin failed: remove the new file and restore the backup so
         disk and DB keep agreeing on the previously working jar. */
      await fileOps.deleteFile(ctx, relPath).catch(() => undefined);
      if (backedUp && backupPath && clash) {
        await fileOps.renameFile(ctx, backupPath, `${targetDir}/${clash}`)
          .catch(() => undefined);
      }
      throw error;
    }
    if (backedUp && backupPath) {
      await fileOps.deleteFile(ctx, backupPath).catch(() => undefined);
    }

    let warning: string | null = null;
    if (existing
      && (existing.file_name.toLowerCase() !== resolved.fileName.toLowerCase()
        || existing.target_dir !== targetDir)) {
      try {
        await fileOps.deleteFile(ctx, `${existing.target_dir}/${existing.file_name}`);
      } catch {
        warning = `Đã cài bản mới nhưng chưa xoá được file cũ ${existing.file_name}; xoá tay trong mục Tệp.`;
      }
    }
    /* L4: activation honesty — a resourcepack in resourcepacks/ does
       nothing until server.properties points at it; datapacks may
       need /datapack enable on first load. */
    if (kind === 'resourcepack') {
      warning = [warning,
        'Resource pack đã nằm trong resourcepacks/ nhưng server chỉ gửi cho người chơi khi '
        + 'server.properties có resource-pack trỏ tới file này (kèm resource-pack-sha1); '
        + 'chưa tự sửa server.properties.'].filter(Boolean).join(' ');
    } else if (kind === 'datapack') {
      warning = [warning,
        `Datapack đã vào ${targetDir}/; nếu server đang chạy, dùng lệnh /datapack enable hoặc khởi động lại để nạp.`]
        .filter(Boolean).join(' ');
    }

    const addon = db.query<InstalledAddon, [string]>(
      'SELECT * FROM service_addons WHERE id = ?',
    ).get(id)!;
    markDependencyInstalled(ctx.serviceId, source, [{
      kind, dependencies: resolved.dependencies,
    } as AddonVersion]);
    return {
      addon,
      updated: Boolean(existing),
      missingDependencies: resolved.dependencies.filter((d) => d.required && !d.installed),
      warning,
    };
  });
}

export async function removeAddon(
  ctxIn: InstallerContext,
  input: { installId: string },
): Promise<{ removed: InstalledAddon; fileMissing: boolean }> {
  /* M1: same per-service lock as install — remove can no longer land
     between an update's rename and upsert. M4: fresh context. */
  return withServiceInstallLock(ctxIn.serviceId, async () => {
    const ctx = refreshOperableContext(ctxIn);
    ensureAddonTables();
    const db = database();
    const row = db.query<InstalledAddon, [string, string]>(
      'SELECT * FROM service_addons WHERE id = ? AND service_id = ?',
    ).get(input.installId, ctx.serviceId);
    if (!row) fail('not-found', 'Không tìm thấy plugin/mod đã cài này.', 404);
    let fileMissing = false;
    try {
      await fileOps.deleteFile(ctx, `${row!.target_dir}/${row!.file_name}`);
    } catch {
      const listing = await fileOps.listFiles(ctx, row!.target_dir).catch(() => null);
      if (listing && !listing.truncated
        && !listing.entries.some((e) => e.name.toLowerCase() === row!.file_name.toLowerCase())) {
        fileMissing = true;
      } else {
        fail('upstream', 'Không xoá được file trên server qua node; bản ghi vẫn giữ nguyên.', 502);
      }
    }
    db.query('DELETE FROM service_addons WHERE id = ? AND service_id = ?')
      .run(row!.id, ctx.serviceId);
    return { removed: row!, fileMissing };
  });
}

export interface InstalledAddonView extends InstalledAddon {
  /** L4: on-disk presence/size vs the pin. null = could not verify. */
  filePresent: boolean | null;
  fileSizeMatches: boolean | null;
}

/**
 * L4 (bughunt8): re-verify installed rows against disk (presence +
 * size; a full sha256 re-read would pull up to 64MB per row through
 * the editor-capped file API). Manual replace/delete, backup
 * restores and reinstalls surface as filePresent/fileSizeMatches
 * false so the UI can offer repair instead of claiming installed.
 * Best-effort: listing failures report null, never a false alarm.
 */
export async function listInstalledAddonViews(
  ctx: InstallerContext,
): Promise<InstalledAddonView[]> {
  const rows = listInstalledAddons(ctx.serviceId);
  if (!rows.length || !ctx.containerId || !ctx.nodeId) {
    return rows.map((row) => ({ ...row, filePresent: null, fileSizeMatches: null }));
  }
  const byDir = new Map<string, AddonFileEntry[] | null>();
  for (const dir of new Set(rows.map((r) => r.target_dir))) {
    try {
      const listing = await fileOps.listFiles(ctx, dir);
      byDir.set(dir, listing.truncated ? null : listing.entries);
    } catch {
      byDir.set(dir, null);
    }
  }
  return rows.map((row) => {
    const entries = byDir.get(row.target_dir);
    if (!entries) return { ...row, filePresent: null, fileSizeMatches: null };
    const entry = entries.find(
      (e) => e.name.toLowerCase() === row.file_name.toLowerCase());
    if (!entry) return { ...row, filePresent: false, fileSizeMatches: false };
    return {
      ...row,
      filePresent: true,
      fileSizeMatches: entry.size === null ? null : entry.size === row.size_bytes,
    };
  });
}

/* ------------------------------------------------------------------ */
/* Update check                                                        */
/* ------------------------------------------------------------------ */

export interface AddonUpdateInfo {
  installId: string;
  updateAvailable: boolean;
  latestVersionId: string | null;
  latestVersionName: string | null;
  latestPublishedAt: string | null;
  error: string | null;
}

function pickLatest(versions: AddonVersion[]): AddonVersion | null {
  const installable = versions.filter((v) => v.installable);
  return installable.find((v) => /release/i.test(v.versionType))
    ?? installable[0] ?? null;
}

export interface AddonUpdateCheckResult {
  updates: AddonUpdateInfo[];
  /** L1: coverage honesty — checked of total installed. */
  total: number;
  checked: number;
  truncated: boolean;
}

export async function checkAddonUpdates(
  ctxIn: InstallerContext,
): Promise<AddonUpdateCheckResult> {
  /* M4: update-check is upstream work (up to 50 version fetches);
     gate it like install (operable, fresh context). The panel route
     additionally requires owner-or-full-admin. */
  const ctx = refreshOperableContext(ctxIn);
  const profile = ctx.profile!;
  const all = listInstalledAddons(ctx.serviceId);
  /* Stalest-checked first so the 50 cap rotates coverage. */
  const installed = [...all]
    .sort((a, b) => a.updated_at - b.updated_at)
    .slice(0, ADDON_UPDATE_CHECK_LIMIT);
  const results: AddonUpdateInfo[] = new Array(installed.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(4, installed.length) }, async () => {
    while (cursor < installed.length) {
      const index = cursor++;
      const row = installed[index];
      try {
        /* L1: rows whose kind/source the current profile no longer
           offers (egg/loader switch) get no update suggestion that
           install would then reject. */
        if (!profile.kinds.includes(row.kind)
          || (row.source === 'hangar' && !profile.hangar)) {
          results[index] = {
            installId: row.id, updateAvailable: false,
            latestVersionId: null, latestVersionName: null,
            latestPublishedAt: null,
            error: 'Loại nội dung này không còn khớp cấu hình server hiện tại.',
          };
          continue;
        }
        const versions = row.source === 'modrinth'
          ? parseModrinthVersions(
            await fetchUpstreamJson(buildModrinthVersionsUrl(profile, row.kind, row.project_id),
              MODRINTH_API_HOSTS, 'Modrinth'), profile, row.kind, row.project_id)
          : parseHangarVersions(
            await fetchUpstreamJson(buildHangarVersionsUrl(profile, row.project_id),
              HANGAR_API_HOSTS, 'Hangar'), profile, row.project_id);
        const latest = pickLatest(versions);
        const latestAt = latest?.publishedAt ? Date.parse(latest.publishedAt) : null;
        /* L1: "newer" needs both publish dates — a delisted installed
           version must not turn an older release into an "update"
           (downgrade prompt). */
        const newer = Boolean(latest)
          && latest!.versionId !== row.version_id
          && row.version_published_at !== null
          && latestAt !== null && Number.isFinite(latestAt)
          && latestAt > row.version_published_at;
        results[index] = {
          installId: row.id,
          updateAvailable: newer,
          latestVersionId: latest?.versionId ?? null,
          latestVersionName: latest?.versionName ?? null,
          latestPublishedAt: latest?.publishedAt ?? null,
          error: null,
        };
      } catch (error) {
        results[index] = {
          installId: row.id,
          updateAvailable: false,
          latestVersionId: null,
          latestVersionName: null,
          latestPublishedAt: null,
          error: error instanceof Error ? error.message : 'Không kiểm tra được.',
        };
      }
    }
  });
  await Promise.all(workers);
  return {
    updates: results,
    total: all.length,
    checked: installed.length,
    truncated: all.length > installed.length,
  };
}

/* ------------------------------------------------------------------ */
/* Modrinth modpack (.mrpack) install                                  */
/* ------------------------------------------------------------------ */

/**
 * .mrpack = zip with modrinth.index.json (files to download with
 * sha1+sha512, env client/server flags, dependencies minecraft +
 * loader), overrides/ and optional server-overrides/ (applied in that
 * order on a server) and client-overrides/ (never applied here).
 * Spec: support.modrinth.com "Modrinth Modpack Format (.mrpack)".
 *
 * Safety: the pack is hostile input. Own zip reader (no dependency):
 * central-directory parse with entry/size/count caps, symlink and
 * encrypted entries refused, CRC32 verified per extracted file, path
 * traversal refused, only allowlisted top-level folders, blocked
 * basenames (ops/whitelist/eula/...) and executable/script extensions
 * refused, nothing is ever executed. Index downloads only from the
 * spec allowlist (cdn.modrinth.com / github.com / gitlab.com, plus
 * GitHub's redirect hosts) through the DNS-pinned fetcher, sha512 +
 * size verified per file.
 *
 * Apply is staging + journal: every file is downloaded/extracted and
 * verified into `.mica-modpack-staging-<rand>/` first; only then are
 * files renamed into place, with overwritten/quarantined files moved
 * to `.mica-modpack-prev-<rand>/` (the pre-install snapshot, kept one
 * generation and recorded on the pack row). Any failure before the DB
 * pin rolls the journal back in reverse. Existing mods/*.jar that are
 * not in the pack are quarantined into the snapshot (a modpack server
 * must run exactly the pack's mods), never deleted outright.
 */

export const MRPACK_MAX_BYTES = 128 * 1024 * 1024;
export const MRPACK_MAX_INDEX_FILES = 600;
export const MRPACK_MAX_OVERRIDE_FILES = 1000;
export const MRPACK_MAX_PLAN_FILES = 1500;
export const MRPACK_MAX_ENTRIES = 4000;
export const MRPACK_MAX_TOTAL_DOWNLOAD_BYTES = 1024 * 1024 * 1024;
export const MRPACK_MAX_OVERRIDES_BYTES = 128 * 1024 * 1024;
const MRPACK_INDEX_MAX_BYTES = 4 * 1024 * 1024;
const MRPACK_DEADLINE_MS = 15 * 60_000;

/** Spec download domains for index files (initial URL). */
export const MRPACK_INDEX_HOSTS: ReadonlySet<string> = new Set([
  'cdn.modrinth.com', 'github.com', 'gitlab.com', 'raw.githubusercontent.com',
]);
/** Fetcher allowlist: initial hosts + GitHub release redirect hosts. */
export const MRPACK_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set([
  ...MRPACK_INDEX_HOSTS,
  'objects.githubusercontent.com', 'release-assets.githubusercontent.com',
  'media.githubusercontent.com',
]);

export interface InstalledModpack {
  id: string;
  service_id: string;
  source: string;
  project_id: string;
  project_slug: string;
  project_name: string;
  version_id: string;
  version_name: string;
  version_published_at: number | null;
  pack_file_name: string;
  pack_sha256: string;
  mc_version: string;
  loader: string;
  loader_version: string;
  file_count: number;
  total_bytes: number;
  prev_snapshot_path: string | null;
  prev_snapshot_files: string;
  installed_by: number | null;
  installed_at: number;
  updated_at: number;
}

export interface ModpackFileRecord {
  modpack_id: string;
  service_id: string;
  rel_path: string;
  origin: 'index' | 'overrides' | 'server-overrides';
  sha256: string;
  size_bytes: number;
}

export function getInstalledModpack(serviceId: string): InstalledModpack | null {
  ensureAddonTables();
  return database().query<InstalledModpack, [string]>(
    'SELECT * FROM service_modpacks WHERE service_id = ?',
  ).get(serviceId) ?? null;
}

export function listModpackFiles(serviceId: string): ModpackFileRecord[] {
  ensureAddonTables();
  return database().query<ModpackFileRecord, [string]>(
    'SELECT * FROM service_modpack_files WHERE service_id = ? ORDER BY rel_path',
  ).all(serviceId);
}

/* ---------------- zip reader ---------------- */

export interface ZipEntryDesc {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  crc32: number;
  localOffset: number;
  isDir: boolean;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const invalidPack = (message: string): never => fail('invalid-pack', message, 422);

/** Parse the central directory; refuses traversal names, symlinks,
 *  encrypted entries and anything over the entry cap before any
 *  extraction happens. */
export function readZipDirectory(bytes: Uint8Array): ZipEntryDesc[] {
  if (bytes.byteLength < 22) invalidPack('File .mrpack không phải zip hợp lệ.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (off: number) => view.getUint16(off, true);
  const u32 = (off: number) => view.getUint32(off, true);
  // End of central directory: scan the tail (comment up to 64KB).
  let eocd = -1;
  const scanFrom = Math.max(0, bytes.byteLength - 22 - 65_536);
  for (let i = bytes.byteLength - 22; i >= scanFrom; i--) {
    if (u32(i) === 0x06054b50 && i + 22 + u16(i + 20) === bytes.byteLength) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) invalidPack('File .mrpack không phải zip hợp lệ (thiếu mục lục zip).');
  const total = u16(eocd + 10);
  const cdSize = u32(eocd + 12);
  const cdOffset = u32(eocd + 16);
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    invalidPack('File .mrpack dạng zip64 quá lớn, trình cài đặt không hỗ trợ.');
  }
  if (total > MRPACK_MAX_ENTRIES) {
    invalidPack(`Modpack có quá nhiều file trong zip (>${MRPACK_MAX_ENTRIES}).`);
  }
  if (cdOffset + cdSize > bytes.byteLength) invalidPack('Mục lục zip của .mrpack bị hỏng.');
  const entries: ZipEntryDesc[] = [];
  const seen = new Set<string>();
  let off = cdOffset;
  for (let i = 0; i < total; i++) {
    if (off + 46 > bytes.byteLength || u32(off) !== 0x02014b50) {
      invalidPack('Mục lục zip của .mrpack bị hỏng.');
    }
    const madeByOs = bytes[off + 5];
    const flags = u16(off + 8);
    const method = u16(off + 10);
    const crc = u32(off + 16);
    let compressedSize = u32(off + 20);
    let size = u32(off + 24);
    const nameLen = u16(off + 28);
    const extraLen = u16(off + 30);
    const commentLen = u16(off + 32);
    const externalAttrs = u32(off + 38);
    let localOffset = u32(off + 42);
    const nameStart = off + 46;
    const extraStart = nameStart + nameLen;
    const next = extraStart + extraLen + commentLen;
    if (nameLen === 0 || nameLen > 512 || next > bytes.byteLength) {
      invalidPack('Tên file trong .mrpack không hợp lệ.');
    }
    // zip64 extra field: values in order size, compressed, offset.
    if (size === 0xffffffff || compressedSize === 0xffffffff || localOffset === 0xffffffff) {
      let p = extraStart;
      const extraEnd = extraStart + extraLen;
      let zip64: number[] = [];
      while (p + 4 <= extraEnd) {
        const tag = u16(p);
        const len = u16(p + 2);
        if (p + 4 + len > extraEnd) invalidPack('Mục lục zip của .mrpack bị hỏng.');
        if (tag === 0x0001) {
          zip64 = [];
          for (let q = p + 4; q + 8 <= p + 4 + len; q += 8) {
            const lo = u32(q);
            const hi = u32(q + 4);
            if (hi !== 0) invalidPack('File trong .mrpack quá lớn (>4GB).');
            zip64.push(lo);
          }
        }
        p += 4 + len;
      }
      let idx = 0;
      if (size === 0xffffffff) size = zip64[idx++] ?? -1;
      if (compressedSize === 0xffffffff) compressedSize = zip64[idx++] ?? -1;
      if (localOffset === 0xffffffff) localOffset = zip64[idx++] ?? -1;
      if (size < 0 || compressedSize < 0 || localOffset < 0) {
        invalidPack('Mục lục zip của .mrpack bị hỏng.');
      }
    }
    const name = new TextDecoder().decode(bytes.subarray(nameStart, nameStart + nameLen));
    if (flags & 0x1) invalidPack('File .mrpack có mục bị mã hoá, không cài được.');
    // Unix symlink entries carry file type 0o120000 in external attrs.
    const unixMode = externalAttrs >>> 16;
    if (madeByOs === 3 && (unixMode & 0o170000) === 0o120000) {
      invalidPack(`Modpack chứa symlink (${name}); từ chối giải nén.`);
    }
    if (name.includes('\\') || name.includes('\0')
      || /[\u0000-\u001f\u007f]/.test(name)
      || name.startsWith('/') || /^[A-Za-z]:/.test(name)
      || name.split('/').some((seg) => seg === '..' || seg === '.')) {
      invalidPack(`Đường dẫn trong .mrpack không an toàn: ${name.slice(0, 80)}`);
    }
    const isDir = name.endsWith('/');
    const key = name.toLowerCase();
    if (!isDir) {
      if (seen.has(key)) invalidPack(`Modpack có file trùng tên trong zip: ${name.slice(0, 80)}`);
      seen.add(key);
    }
    entries.push({ name, method, compressedSize, size, crc32: crc, localOffset, isDir });
    off = next;
  }
  return entries;
}

/** Extract one entry with size cap + CRC32 verification. */
export function extractZipEntry(bytes: Uint8Array, entry: ZipEntryDesc, cap: number): Uint8Array {
  if (entry.size > cap) {
    fail('too-large', `File ${entry.name.slice(0, 80)} trong modpack vượt giới hạn kích thước.`, 413);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const off = entry.localOffset;
  if (off + 30 > bytes.byteLength || view.getUint32(off, true) !== 0x04034b50) {
    invalidPack('File .mrpack bị hỏng (header cục bộ không khớp).');
  }
  const nameLen = view.getUint16(off + 26, true);
  const extraLen = view.getUint16(off + 28, true);
  const dataStart = off + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > bytes.byteLength) invalidPack('File .mrpack bị cắt ngắn.');
  const compressed = bytes.subarray(dataStart, dataEnd);
  let out: Uint8Array;
  if (entry.method === 0) {
    out = compressed.slice();
  } else if (entry.method === 8) {
    try {
      out = inflateRawSync(compressed, { maxOutputLength: cap + 1 });
    } catch {
      invalidPack(`Không giải nén được ${entry.name.slice(0, 80)} trong modpack.`);
    }
  } else {
    invalidPack(`Modpack dùng thuật toán nén zip không hỗ trợ (method ${entry.method}).`);
  }
  if (out!.byteLength !== entry.size || crc32(out!) !== entry.crc32) {
    invalidPack(`File ${entry.name.slice(0, 80)} trong modpack hỏng (CRC/kích thước không khớp).`);
  }
  return out!;
}

/* ---------------- pack path safety ---------------- */

const PACK_BLOCKED_BASENAMES = new Set([
  'ops.json', 'whitelist.json', 'banned-players.json', 'banned-ips.json',
  'eula.txt', 'usercache.json', 'server.jar', 'server.properties.bak',
]);
const PACK_BLOCKED_EXT = new Set([
  '.sh', '.bat', '.cmd', '.ps1', '.exe', '.dll', '.so', '.dylib', '.com', '.msi',
]);
const PACK_ALLOWED_TOP = new Set([
  'mods', 'config', 'kubejs', 'resourcepacks', 'datapacks',
  'defaultconfigs', 'scripts', 'patchouli_books', 'global_packs', 'openloader',
]);

/**
 * Normalised in-server path for a pack file, or null when unsafe /
 * outside the allowlist. Index files must live under an allowlisted
 * folder; overrides may also drop root files (server.properties…)
 * except blocked basenames and root jars.
 */
export function safePackPath(raw: unknown, opts: { index: boolean }): string | null {
  if (typeof raw !== 'string') return null;
  const path = raw;
  if (path.length < 3 || path.length > 240) return null;
  if (path.includes('\\') || path.includes(':') || /[\u0000-\u001f\u007f]/.test(path)) return null;
  if (path.startsWith('/') || path.endsWith('/')) return null;
  const segments = path.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.length > 120) return null;
    if (seg.startsWith('.mica')) return null;
    if (seg.endsWith(' ') || seg.endsWith('.')) return null;
  }
  const base = segments[segments.length - 1].toLowerCase();
  if (PACK_BLOCKED_BASENAMES.has(base)) return null;
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot) : '';
  if (PACK_BLOCKED_EXT.has(ext)) return null;
  if (segments.length === 1) {
    if (opts.index || ext === '.jar') return null;
    return path;
  }
  const top = segments[0].toLowerCase();
  const isWorldDatapack = top === 'world' && segments[1].toLowerCase() === 'datapacks'
    && segments.length >= 3;
  if (!PACK_ALLOWED_TOP.has(top) && !isWorldDatapack) return null;
  if (top === 'mods' && ext !== '.jar') return null;
  if ((top === 'resourcepacks' || top === 'datapacks' || isWorldDatapack) && ext !== '.zip') {
    return null;
  }
  return path;
}

/* ---------------- index parsing / plan ---------------- */

export interface ModpackPlanFile {
  path: string;
  origin: 'index' | 'overrides' | 'server-overrides';
  size: number;
  /** index files only */
  sha512?: string;
  downloads?: string[];
  /** overrides only */
  entry?: ZipEntryDesc;
}

export interface ModpackPlan {
  packName: string;
  packVersionId: string;
  loaderVersion: string;
  files: ModpackPlanFile[];
  skippedClientFiles: number;
  ignoredEntries: number;
  totalDownloadBytes: number;
}

const LOADER_DEP_KEYS: Record<string, string> = {
  'fabric-loader': 'fabric', forge: 'forge', neoforge: 'neoforge',
  'quilt-loader': 'quilt',
};

/** Parse + validate a .mrpack against the service profile. Pure: no
 *  downloads, no writes; throws InstallerError with the reason. */
export function parseMrpack(bytes: Uint8Array, profile: InstallerProfile): ModpackPlan {
  const entries = readZipDirectory(bytes);
  const indexEntry = entries.find((e) => !e.isDir && e.name === 'modrinth.index.json');
  if (!indexEntry) invalidPack('File .mrpack thiếu modrinth.index.json.');
  const indexBytes = extractZipEntry(bytes, indexEntry!, MRPACK_INDEX_MAX_BYTES);
  let index: Record<string, unknown>;
  try {
    index = record(JSON.parse(new TextDecoder().decode(indexBytes)) as unknown);
  } catch {
    invalidPack('modrinth.index.json trong modpack không phải JSON hợp lệ.');
  }
  if (index!.formatVersion !== 1 || str(index!.game) !== 'minecraft') {
    invalidPack('Modpack không đúng định dạng .mrpack v1 cho Minecraft.');
  }
  const dependencies = record(index!.dependencies);
  const packMc = str(dependencies.minecraft);
  if (!packMc) invalidPack('Modpack không khai báo phiên bản Minecraft (dependencies.minecraft).');
  if (packMc !== profile.mcVersion) {
    fail('incompatible',
      `Modpack cần Minecraft ${packMc}, server đang chạy ${profile.mcVersion}. Đổi phiên bản server trước khi cài pack này.`, 409);
  }
  const loaderDeps = Object.keys(LOADER_DEP_KEYS).filter((key) => key in dependencies);
  if (loaderDeps.length !== 1) {
    fail('incompatible',
      loaderDeps.length === 0
        ? 'Modpack không khai báo loader (fabric-loader/forge/neoforge) nên không cài lên server Modded được.'
        : 'Modpack khai báo nhiều loader cùng lúc, không xác định được loader cho server.', 409);
  }
  const packLoader = LOADER_DEP_KEYS[loaderDeps[0]];
  const loaderVersion = str(dependencies[loaderDeps[0]]).slice(0, 40);
  if (packLoader === 'quilt') {
    fail('incompatible',
      'Modpack dùng Quilt loader; egg Modded hiện chỉ có Fabric/Forge/NeoForge.', 409);
  }
  if (packLoader !== profile.loader) {
    fail('incompatible',
      `Modpack cần loader ${packLoader}${loaderVersion ? ` ${loaderVersion}` : ''}, server đang chạy ${profile.loader}. Đổi loader của server trước khi cài pack này.`, 409);
  }

  const plan = new Map<string, ModpackPlanFile>();
  const putPlan = (file: ModpackPlanFile, replace: boolean) => {
    const key = file.path.toLowerCase();
    const existing = plan.get(key);
    if (existing && !replace) {
      invalidPack(`Modpack có hai file cùng đích ${file.path}.`);
    }
    if (existing && existing.origin === file.origin) {
      invalidPack(`Modpack có hai file cùng đích ${file.path}.`);
    }
    plan.set(key, file);
  };

  const rawFiles = Array.isArray(index!.files) ? index!.files : null;
  if (!rawFiles) invalidPack('modrinth.index.json thiếu danh sách files.');
  if (rawFiles!.length > MRPACK_MAX_INDEX_FILES) {
    fail('limit', `Modpack có quá nhiều file cần tải (>${MRPACK_MAX_INDEX_FILES}).`, 409);
  }
  let skippedClientFiles = 0;
  let totalDownloadBytes = 0;
  for (const raw of rawFiles!) {
    const file = record(raw);
    const env = record(file.env);
    // Client-only files (shaders, minimap…) never land on the server;
    // skip before path/host validation so their client paths
    // (shaderpacks/…) do not fail the whole pack.
    if (str(env.server) === 'unsupported') {
      skippedClientFiles++;
      continue;
    }
    const path = safePackPath(file.path, { index: true });
    if (!path) {
      invalidPack(`Đường dẫn file trong modpack không được phép: ${str(file.path).slice(0, 80)}`);
    }
    const hashes = record(file.hashes);
    const sha512 = str(hashes.sha512).toLowerCase();
    if (!/^[0-9a-f]{128}$/.test(sha512)) {
      invalidPack(`File ${path} trong modpack thiếu sha512 để đối chiếu.`);
    }
    const size = num(file.fileSize);
    if (!Number.isInteger(size) || size <= 0 || size > ARTIFACT_MAX_BYTES) {
      fail('too-large', `File ${path} trong modpack vượt giới hạn 64MB/file.`, 413);
    }
    const downloadsRaw = Array.isArray(file.downloads) ? file.downloads : [];
    const downloads = downloadsRaw
      .filter((d): d is string => typeof d === 'string')
      .slice(0, 8)
      .filter((url) => {
        try {
          assertAllowedArtifactHost(url, MRPACK_INDEX_HOSTS);
          return true;
        } catch { return false; }
      });
    if (!downloads.length) {
      fail('host-blocked',
        `File ${path} trong modpack không có link tải trên host cho phép (cdn.modrinth.com, github.com, gitlab.com).`, 502);
    }
    totalDownloadBytes += size;
    if (totalDownloadBytes > MRPACK_MAX_TOTAL_DOWNLOAD_BYTES) {
      fail('too-large', 'Tổng dung lượng modpack vượt giới hạn 1GB của trình cài đặt.', 413);
    }
    putPlan({ path: path!, origin: 'index', size, sha512, downloads }, false);
  }

  let ignoredEntries = 0;
  let overrideFiles = 0;
  let overridesBytes = 0;
  // Layer order: overrides first, server-overrides on top;
  // client-overrides never applied on a server.
  for (const prefix of ['overrides/', 'server-overrides/'] as const) {
    for (const entry of entries) {
      if (entry.isDir || !entry.name.startsWith(prefix)) continue;
      const rel = entry.name.slice(prefix.length);
      const path = safePackPath(rel, { index: false });
      if (!path) {
        invalidPack(`File overrides không được phép: ${entry.name.slice(0, 100)}`);
      }
      if (entry.size > ARTIFACT_MAX_BYTES) {
        fail('too-large', `File ${entry.name.slice(0, 80)} trong overrides vượt giới hạn 64MB.`, 413);
      }
      overrideFiles++;
      overridesBytes += entry.size;
      if (overrideFiles > MRPACK_MAX_OVERRIDE_FILES
        || overridesBytes > MRPACK_MAX_OVERRIDES_BYTES) {
        fail('too-large', 'Phần overrides của modpack vượt giới hạn của trình cài đặt.', 413);
      }
      putPlan({
        path: path!,
        origin: prefix === 'overrides/' ? 'overrides' : 'server-overrides',
        size: entry.size,
        entry,
      }, true);
    }
  }
  for (const entry of entries) {
    if (entry.isDir || entry.name === 'modrinth.index.json') continue;
    if (entry.name.startsWith('overrides/') || entry.name.startsWith('server-overrides/')) continue;
    ignoredEntries++; // client-overrides/ and anything else
  }
  const files = [...plan.values()].sort((a, b) => a.path.localeCompare(b.path));
  if (!files.length) invalidPack('Modpack không có file nào cài được lên server.');
  if (files.length > MRPACK_MAX_PLAN_FILES) {
    fail('limit', `Modpack có quá nhiều file (>${MRPACK_MAX_PLAN_FILES}).`, 409);
  }
  return {
    packName: str(index!.name).slice(0, 120),
    packVersionId: str(index!.versionId).slice(0, 80),
    loaderVersion,
    files,
    skippedClientFiles,
    ignoredEntries,
    totalDownloadBytes: files
      .filter((f) => f.origin === 'index')
      .reduce((sum, f) => sum + f.size, 0),
  };
}

/* ---------------- versions / search shapes ---------------- */

export function parseModpackVersions(
  json: unknown, profile: InstallerProfile, projectId: string,
): AddonVersion[] {
  const list = Array.isArray(json) ? json : [];
  return list.flatMap((raw) => {
    const version = record(raw);
    const versionId = str(version.id);
    if (!MODRINTH_ID_RE.test(versionId)) return [];
    if (str(version.project_id) && str(version.project_id) !== projectId) return [];
    const loaders = strList(version.loaders).map((l) => l.toLowerCase());
    if (!loaders.includes(profile.loader)) return [];
    if (!strList(version.game_versions).includes(profile.mcVersion)) return [];
    const file = modrinthPrimaryFile(version);
    const rawName = file ? str(file.filename).trim() : '';
    const fileName = FILE_NAME_RE.test(rawName) && !rawName.includes('..')
      && rawName.toLowerCase().endsWith('.mrpack') ? rawName : null;
    const size = file ? num(file.size) : 0;
    return [{
      source: 'modrinth' as const,
      kind: 'modpack' as const,
      projectId,
      versionId,
      versionName: str(version.version_number, versionId).slice(0, 80),
      versionType: str(version.version_type, 'release'),
      publishedAt: typeof version.date_published === 'string' ? version.date_published : null,
      downloads: num(version.downloads),
      fileName,
      sizeBytes: size > 0 ? size : null,
      gameVersions: strList(version.game_versions).slice(0, 12),
      loaders: strList(version.loaders).slice(0, 8),
      dependencies: [],
      installable: Boolean(fileName) && size > 0 && size <= MRPACK_MAX_BYTES,
      blockedReason: !fileName ? 'bad-file' : size > MRPACK_MAX_BYTES ? 'too-large' : null,
    }];
  }).sort((a, b) => String(b.publishedAt ?? '').localeCompare(String(a.publishedAt ?? '')))
    .slice(0, 30);
}

/* ---------------- install / remove / update-check ---------------- */

interface PackJournalEntry {
  target: string;
  prevPath: string | null;
  appliedNew: boolean;
}

const parentDir = (path: string) => {
  const idx = path.lastIndexOf('/');
  return idx > 0 ? path.slice(0, idx) : '';
};
const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

async function installModpackLocked(
  ctxIn: InstallerContext,
  input: {
    projectId: string; versionId: string;
    projectName?: string; projectSlug?: string; actorId: number;
  },
): Promise<{
  modpack: InstalledModpack;
  updated: boolean;
  replacedProjectName: string | null;
  stats: {
    downloadedFiles: number; overrideFiles: number;
    skippedClientFiles: number; quarantinedMods: number;
    removedOldFiles: number; totalBytes: number;
    unlinkedAddons: number;
  };
  prevSnapshotPath: string | null;
  prevSnapshotFiles: string[];
  warning: string | null;
}> {
  const ctx = refreshOperableContext(ctxIn);
  const profile = ctx.profile!;
  if (!profile.modpack) {
    fail('incompatible',
      'Modpack .mrpack chỉ cài được trên server Modded (Fabric/Forge/NeoForge).', 409);
  }
  validateProjectId('modrinth', input.projectId);
  if (!MODRINTH_ID_RE.test(input.versionId)) fail('invalid', 'Mã phiên bản không hợp lệ.');

  // Fresh version metadata; compatibility re-validated, never trusted
  // from search/client (same rule as single-file installs).
  const versionJson = await fetchUpstreamJson(
    `https://api.modrinth.com/v2/version/${encodeURIComponent(input.versionId)}`,
    MODRINTH_API_HOSTS, 'Modrinth', { fresh: true });
  const version = record(versionJson);
  if (str(version.id) !== input.versionId || str(version.project_id) !== input.projectId) {
    fail('not-found', 'Phiên bản không thuộc dự án modpack đã chọn trên Modrinth.', 404);
  }
  const parsedVersion = parseModpackVersions([versionJson], profile, input.projectId)[0];
  if (!parsedVersion) {
    fail('incompatible',
      `Phiên bản modpack này không khớp Minecraft ${profile.mcVersion} / ${profile.loader} của server.`, 409);
  }
  if (!parsedVersion!.installable) {
    fail(parsedVersion!.blockedReason === 'too-large' ? 'too-large' : 'invalid-pack',
      parsedVersion!.blockedReason === 'too-large'
        ? 'File .mrpack vượt giới hạn 128MB của trình cài đặt.'
        : 'File chính của phiên bản không phải .mrpack hợp lệ.', 413);
  }
  const file = modrinthPrimaryFile(version)!;
  const size = num(file.size);
  const sha512 = str(record(file.hashes).sha512).toLowerCase();
  if (!/^[0-9a-f]{128}$/.test(sha512)) {
    fail('hash-mismatch', 'Modrinth không cung cấp sha512 để đối chiếu file .mrpack.', 502);
  }
  try {
    assertAllowedArtifactHost(str(file.url), MODRINTH_DOWNLOAD_HOSTS);
  } catch {
    fail('host-blocked', 'Link tải .mrpack không nằm trên host Modrinth cho phép (cdn.modrinth.com).', 502);
  }
  const deadlineAt = nowMs() + MRPACK_DEADLINE_MS;
  const packBytes = await fetchUpstreamBytes(
    str(file.url), MODRINTH_DOWNLOAD_HOSTS, 'Modrinth', MRPACK_MAX_BYTES, deadlineAt);
  if (packBytes.byteLength !== size
    || createHash('sha512').update(packBytes).digest('hex') !== sha512) {
    fail('hash-mismatch', 'File .mrpack tải về không khớp sha512/kích thước trên Modrinth; chưa ghi vào server.', 502);
  }
  const plan = parseMrpack(packBytes, profile);

  ensureAddonTables();
  const db = database();
  const existing = getInstalledModpack(ctx.serviceId);
  const existingFiles = existing ? listModpackFiles(ctx.serviceId) : [];
  const planKeys = new Set(plan.files.map((f) => f.path.toLowerCase()));

  // Existing mods must be listable before anything moves: jars outside
  // the pack get quarantined, and guessing here would corrupt the set.
  await fileOps.ensureDir(ctx, 'mods').catch(() => undefined);
  let existingMods: string[];
  try {
    const listing = await fileOps.listFiles(ctx, 'mods');
    /* M2 parity: a truncated listing would quarantine-guess. */
    if (listing.truncated) {
      fail('upstream', 'Thư mục mods/ có quá nhiều file để cài modpack an toàn; dọn bớt file rồi thử lại.', 502);
    }
    existingMods = listing.entries.map((e) => e.name);
  } catch (error) {
    if (error instanceof InstallerError) throw error;
    fail('upstream', 'Không đọc được thư mục mods/ trên node; chưa thay đổi gì.', 502);
  }
  const quarantined = existingMods!
    .filter((name) => name.toLowerCase().endsWith('.jar')
      && !planKeys.has(`mods/${name}`.toLowerCase()))
    .map((name) => `mods/${name}`);
  const removedOld = existingFiles
    .map((f) => f.rel_path)
    .filter((path) => !planKeys.has(path.toLowerCase())
      && !quarantined.some((q) => q.toLowerCase() === path.toLowerCase()));

  const rand = randomUUID().replace(/-/g, '').slice(0, 8);
  const stagingDir = `.mica-modpack-staging-${rand}`;
  const prevDir = `.mica-modpack-prev-${rand}`;
  const ensuredDirs = new Set<string>();
  const ensureParent = async (path: string) => {
    const dir = parentDir(path);
    if (!dir || ensuredDirs.has(dir)) return;
    ensuredDirs.add(dir);
    await fileOps.ensureDir(ctx, dir);
  };
  const stagedPaths: string[] = [];
  const cleanupStaging = async () => {
    for (const path of stagedPaths) {
      await fileOps.deleteFile(ctx, `${stagingDir}/${path}`).catch(() => undefined);
    }
    await fileOps.deleteFile(ctx, stagingDir).catch(() => undefined);
  };

  /* Stage: download/extract + verify everything before touching the
   * live folders. Index downloads run 4-wide; first failure stops new
   * work and the whole staging tree is removed. */
  const fileSha256 = new Map<string, string>();
  let downloadedFiles = 0;
  let overrideFiles = 0;
  try {
    let cursor = 0;
    let failure: unknown = null;
    const stageOne = async (planFile: ModpackPlanFile) => {
      let bytes: Uint8Array;
      if (planFile.origin === 'index') {
        let lastError: unknown = null;
        let got: Uint8Array | null = null;
        for (const url of planFile.downloads!) {
          try {
            const candidate = await fetchUpstreamBytes(
              url, MRPACK_DOWNLOAD_HOSTS, 'Modrinth', ARTIFACT_MAX_BYTES, deadlineAt);
            if (candidate.byteLength !== planFile.size
              || createHash('sha512').update(candidate).digest('hex') !== planFile.sha512) {
              lastError = new InstallerError('hash-mismatch',
                `File ${planFile.path} tải về không khớp sha512 trong modpack; chưa ghi vào server.`, 502);
              continue;
            }
            got = candidate;
            break;
          } catch (error) {
            lastError = error;
          }
        }
        if (!got) throw lastError ?? new InstallerError('upstream', `Không tải được ${planFile.path}.`, 502);
        bytes = got;
        downloadedFiles++;
      } else {
        bytes = extractZipEntry(packBytes, planFile.entry!, ARTIFACT_MAX_BYTES);
        overrideFiles++;
      }
      fileSha256.set(planFile.path, createHash('sha256').update(bytes).digest('hex'));
      await ensureParent(`${stagingDir}/${planFile.path}`);
      await fileOps.writeFile(ctx, `${stagingDir}/${planFile.path}`, bytes);
      stagedPaths.push(planFile.path);
    };
    const workers = Array.from(
      { length: Math.min(4, plan.files.length) },
      async () => {
        while (cursor < plan.files.length && !failure) {
          const planFile = plan.files[cursor++];
          try {
            await stageOne(planFile);
          } catch (error) {
            failure ??= error;
          }
        }
      },
    );
    await Promise.all(workers);
    if (failure) throw failure;
  } catch (error) {
    await cleanupStaging();
    if (error instanceof InstallerError) throw error;
    fail('upstream', 'Không ghi được file modpack vào vùng đệm trên node; chưa thay đổi server.', 502);
  }

  /* M4 parity: service may have been suspended during the long
   * download/staging phase; re-check before touching live folders. */
  try {
    refreshOperableContext(ctx);
  } catch (error) {
    await cleanupStaging();
    throw error;
  }

  /* Commit: journal every move so a failure can roll back in reverse.
   * Overwritten and quarantined/removed files land in the prev
   * snapshot instead of being deleted. */
  const journal: PackJournalEntry[] = [];
  const listingCache = new Map<string, Set<string> | 'truncated' | null>();
  const existsKnown = async (path: string): Promise<boolean> => {
    const dir = parentDir(path) || '.';
    if (!listingCache.has(dir)) {
      try {
        const listing = await fileOps.listFiles(ctx, dir === '.' ? '' : dir);
        /* M2 parity: truncated = unknown; fail closed so moveToPrev
           aborts instead of overwriting without a snapshot. A listing
           error usually means the dir does not exist yet. */
        listingCache.set(dir, listing.truncated
          ? 'truncated'
          : new Set(listing.entries.map((e) => e.name.toLowerCase())));
      } catch {
        listingCache.set(dir, null);
      }
    }
    const cached = listingCache.get(dir);
    if (cached === 'truncated') return true;
    return cached?.has(baseName(path).toLowerCase()) ?? false;
  };
  const moveToPrev = async (target: string): Promise<string | null> => {
    const prevPath = `${prevDir}/${target}`;
    await ensureParent(prevPath);
    try {
      await fileOps.renameFile(ctx, target, prevPath);
      listingCache.delete(parentDir(target) || '.');
      return prevPath;
    } catch {
      if (await existsKnown(target)) {
        throw new InstallerError('upstream',
          `Không di chuyển được file cũ ${target} vào bản chụp dự phòng; đã dừng và hoàn tác.`, 502);
      }
      return null; // did not exist
    }
  };
  const rollback = async (): Promise<string[]> => {
    const problems: string[] = [];
    for (const entry of [...journal].reverse()) {
      try {
        if (entry.appliedNew) {
          await fileOps.deleteFile(ctx, entry.target).catch(() => undefined);
        }
        if (entry.prevPath) {
          await ensureParent(entry.target).catch(() => undefined);
          await fileOps.renameFile(ctx, entry.prevPath, entry.target);
        }
      } catch {
        problems.push(entry.target);
      }
    }
    return problems;
  };

  try {
    for (const target of [...quarantined, ...removedOld]) {
      const prevPath = await moveToPrev(target);
      journal.push({ target, prevPath, appliedNew: false });
    }
    for (const planFile of plan.files) {
      const prevPath = await moveToPrev(planFile.path);
      const entry: PackJournalEntry = { target: planFile.path, prevPath, appliedNew: false };
      journal.push(entry);
      await ensureParent(planFile.path);
      await fileOps.renameFile(ctx, `${stagingDir}/${planFile.path}`, planFile.path);
      listingCache.delete(parentDir(planFile.path) || '.');
      entry.appliedNew = true;
    }
  } catch (error) {
    const problems = await rollback();
    await cleanupStaging();
    const base = error instanceof InstallerError
      ? error.message
      : 'Không áp được modpack lên server qua node; đã hoàn tác về trạng thái cũ.';
    fail('upstream',
      problems.length
        ? `${base} Hoàn tác chưa trọn với: ${problems.slice(0, 5).join(', ')} — kiểm tra mục Tệp và thư mục ${prevDir}/.`
        : base, 502);
  }

  const prevSnapshotFiles = journal
    .filter((entry) => entry.prevPath)
    .map((entry) => entry.target);
  const now = nowMs();
  const label = (input.projectName ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ')
    .trim().slice(0, 120);
  const slugLabel = (input.projectSlug ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  const totalBytes = plan.files.reduce((sum, f) => sum + f.size, 0);
  const packId = existing?.id ?? randomUUID();
  let unlinkedAddons = 0;
  try {
    const run = db.transaction(() => {
      db.query(`INSERT INTO service_modpacks
        (id, service_id, source, project_id, project_slug, project_name,
         version_id, version_name, version_published_at, pack_file_name,
         pack_sha256, mc_version, loader, loader_version, file_count,
         total_bytes, prev_snapshot_path, prev_snapshot_files,
         installed_by, installed_at, updated_at)
        VALUES (?, ?, 'modrinth', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(service_id) DO UPDATE SET
          project_id = excluded.project_id,
          project_slug = excluded.project_slug,
          project_name = excluded.project_name,
          version_id = excluded.version_id,
          version_name = excluded.version_name,
          version_published_at = excluded.version_published_at,
          pack_file_name = excluded.pack_file_name,
          pack_sha256 = excluded.pack_sha256,
          mc_version = excluded.mc_version,
          loader = excluded.loader,
          loader_version = excluded.loader_version,
          file_count = excluded.file_count,
          total_bytes = excluded.total_bytes,
          prev_snapshot_path = excluded.prev_snapshot_path,
          prev_snapshot_files = excluded.prev_snapshot_files,
          installed_by = excluded.installed_by,
          updated_at = excluded.updated_at`)
        .run(packId, ctx.serviceId, input.projectId, slugLabel,
          label || plan.packName || input.projectId,
          input.versionId, parsedVersion!.versionName,
          parsedVersion!.publishedAt ? Date.parse(parsedVersion!.publishedAt) || null : null,
          parsedVersion!.fileName,
          createHash('sha256').update(packBytes).digest('hex'),
          profile.mcVersion, profile.loader, plan.loaderVersion,
          plan.files.length, totalBytes,
          prevSnapshotFiles.length ? prevDir : null,
          JSON.stringify(prevSnapshotFiles),
          input.actorId, existing?.installed_at ?? now, now);
      db.query('DELETE FROM service_modpack_files WHERE service_id = ?')
        .run(ctx.serviceId);
      const insertFile = db.query(`INSERT INTO service_modpack_files
        (modpack_id, service_id, rel_path, origin, sha256, size_bytes)
        VALUES (?, ?, ?, ?, ?, ?)`);
      for (const planFile of plan.files) {
        insertFile.run(packId, ctx.serviceId, planFile.path, planFile.origin,
          fileSha256.get(planFile.path) ?? '', planFile.size);
      }
      // Single-file addon records whose file the pack overwrote or
      // quarantined no longer describe disk state; unlink them.
      const addonRows = db.query<{ id: string; target_dir: string; file_name: string }, [string]>(
        'SELECT id, target_dir, file_name FROM service_addons WHERE service_id = ?',
      ).all(ctx.serviceId);
      const touched = new Set([
        ...planKeys,
        ...quarantined.map((q) => q.toLowerCase()),
      ]);
      for (const row of addonRows) {
        if (touched.has(`${row.target_dir}/${row.file_name}`.toLowerCase())) {
          db.query('DELETE FROM service_addons WHERE id = ?').run(row.id);
          unlinkedAddons++;
        }
      }
    });
    run();
  } catch (error) {
    const problems = await rollback();
    await cleanupStaging();
    fail('upstream',
      problems.length
        ? `Không ghi được bản ghi modpack và hoàn tác chưa trọn với: ${problems.slice(0, 5).join(', ')}.`
        : 'Không ghi được bản ghi modpack; đã hoàn tác về trạng thái cũ.', 502);
  }

  await cleanupStaging();
  // One snapshot generation: drop the previous install's prev files.
  let warning: string | null = null;
  if (existing?.prev_snapshot_path
    && /^\.mica-modpack-prev-[a-z0-9]{8}$/.test(existing.prev_snapshot_path)
    && existing.prev_snapshot_path !== prevDir) {
    try {
      const oldFiles = JSON.parse(existing.prev_snapshot_files) as unknown;
      for (const rel of Array.isArray(oldFiles) ? oldFiles : []) {
        if (typeof rel === 'string' && safePackPath(rel, { index: false })) {
          await fileOps.deleteFile(ctx, `${existing.prev_snapshot_path}/${rel}`)
            .catch(() => undefined);
        }
      }
      await fileOps.deleteFile(ctx, existing.prev_snapshot_path).catch(() => undefined);
    } catch {
      warning = `Chưa dọn được bản chụp dự phòng cũ ${existing.prev_snapshot_path}/; xoá tay trong mục Tệp nếu muốn.`;
    }
  }

  return {
    modpack: getInstalledModpack(ctx.serviceId)!,
    updated: Boolean(existing && existing.project_id === input.projectId),
    replacedProjectName: existing && existing.project_id !== input.projectId
      ? existing.project_name : null,
    stats: {
      downloadedFiles,
      overrideFiles,
      skippedClientFiles: plan.skippedClientFiles,
      quarantinedMods: quarantined.length,
      removedOldFiles: removedOld.length,
      totalBytes,
      unlinkedAddons,
    },
    prevSnapshotPath: prevSnapshotFiles.length ? prevDir : null,
    prevSnapshotFiles,
    warning,
  };
}

async function removeModpackLocked(
  ctxIn: InstallerContext,
): Promise<{ removed: InstalledModpack; deletedFiles: number; missingFiles: number }> {
  const ctx = refreshOperableContext(ctxIn);
  ensureAddonTables();
  const pack = getInstalledModpack(ctx.serviceId);
  if (!pack) fail('not-found', 'Server chưa cài modpack nào qua trình cài đặt.', 404);
  const files = listModpackFiles(ctx.serviceId);
  let deletedFiles = 0;
  let missingFiles = 0;
  const failed: ModpackFileRecord[] = [];
  for (const file of files) {
    try {
      await fileOps.deleteFile(ctx, file.rel_path);
      deletedFiles++;
    } catch {
      const onDisk = await fileOps.listFiles(ctx, parentDir(file.rel_path) || '')
        .catch(() => null);
      if (onDisk && !onDisk.truncated
        && !onDisk.entries.some((e) => e.name.toLowerCase() === baseName(file.rel_path).toLowerCase())) {
        missingFiles++;
      } else {
        failed.push(file);
      }
    }
  }
  const db = database();
  if (failed.length) {
    // Keep the record with only the files that could not be deleted,
    // so a retry finishes the job instead of orphaning them.
    const keep = new Set(failed.map((f) => f.rel_path));
    for (const file of files) {
      if (!keep.has(file.rel_path)) {
        db.query('DELETE FROM service_modpack_files WHERE modpack_id = ? AND rel_path = ?')
          .run(pack!.id, file.rel_path);
      }
    }
    fail('upstream',
      `Chưa xoá được ${failed.length} file của modpack (vd ${failed[0].rel_path}); bản ghi vẫn giữ để thử gỡ lại.`, 502);
  }
  db.query('DELETE FROM service_modpack_files WHERE modpack_id = ?').run(pack!.id);
  db.query('DELETE FROM service_modpacks WHERE id = ? AND service_id = ?')
    .run(pack!.id, ctx.serviceId);
  return { removed: pack!, deletedFiles, missingFiles };
}

export async function checkModpackUpdate(
  ctx: InstallerContext,
): Promise<AddonUpdateInfo | null> {
  const profile = requireProfile(ctx);
  const pack = getInstalledModpack(ctx.serviceId);
  if (!pack || !profile.modpack) return null;
  try {
    const versions = parseModpackVersions(
      await fetchUpstreamJson(
        buildModrinthVersionsUrl(profile, 'modpack', pack.project_id),
        MODRINTH_API_HOSTS, 'Modrinth'),
      profile, pack.project_id);
    const latest = pickLatest(versions);
    const latestAt = latest?.publishedAt ? Date.parse(latest.publishedAt) : null;
    const newer = Boolean(latest)
      && latest!.versionId !== pack.version_id
      && (pack.version_published_at === null || latestAt === null
        || latestAt > pack.version_published_at);
    return {
      installId: pack.id,
      updateAvailable: newer,
      latestVersionId: latest?.versionId ?? null,
      latestVersionName: latest?.versionName ?? null,
      latestPublishedAt: latest?.publishedAt ?? null,
      error: null,
    };
  } catch (error) {
    return {
      installId: pack.id,
      updateAvailable: false,
      latestVersionId: null,
      latestVersionName: null,
      latestPublishedAt: null,
      error: error instanceof Error ? error.message : 'Không kiểm tra được.',
    };
  }
}

/* Pack mutations share the per-service install lock with single-addon
 * install/remove: concurrent addon + pack writes would interleave
 * staging/journal moves and corrupt the manifest. */
function withModpackLock<T>(serviceId: string, run: () => Promise<T>): Promise<T> {
  return withServiceInstallLock(serviceId, run);
}
export function installModpack(
  ctx: InstallerContext,
  input: Parameters<typeof installModpackLocked>[1],
): ReturnType<typeof installModpackLocked> {
  return withModpackLock(ctx.serviceId, () => installModpackLocked(ctx, input));
}
export function removeModpack(
  ctx: InstallerContext,
): ReturnType<typeof removeModpackLocked> {
  return withModpackLock(ctx.serviceId, () => removeModpackLocked(ctx));
}
