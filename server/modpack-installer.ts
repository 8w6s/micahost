import { createHash, randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { database } from './accounts';
import {
  ARTIFACT_TARGET_DIRS,
  type ArtifactKind,
} from './egg-recipe';
import {
  ARTIFACT_MAX_BYTES,
  HANGAR_API_HOSTS,
  MODRINTH_API_HOSTS,
  MODRINTH_DOWNLOAD_HOSTS,
  RecipeArtifactError,
  assertAllowedArtifactHost,
  fetchArtifactCapped,
  rateLimitWaitMs,
  type ArtifactHttpFetch,
} from './egg-recipes';
import {
  modrinthImageProxyUrl,
  safeModrinthImageUrl,
} from './modrinth-images';
import {
  MODRINTH_API_SPACING_MS,
  HANGAR_API_SPACING_MS,
  UpstreamThrottleBusy,
  expireUpstreamCooldown,
  noteUpstreamCooldown,
  resetUpstreamThrottleForTests,
  throttledUpstream,
  upstreamSpacingMs,
} from './upstream-throttle';
import { provisionedVersionLabel, resolvedProvisionEnv } from './version-profile';
import { javaPropertyValue, stripJavaPropertyKeys } from './java-properties';
import { loadGameEggs, slotInfoForEgg, type SlotMode } from './games-catalog';
import { withOpProgress, type OpProgressHandle } from './op-progress';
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
import { getInfraNodeWithToken, isPayByPlayService, type InfraNode } from './shop';
import { parseSpecMb } from './pricing';
import {
  isNestedPackPath, validateNestedZipBytes,
} from './micasnap-format';

/**
 * One-click modpack/plugin installer for the Minecraft panel.
 *
 * Browse/search Modrinth — the canonical (only) source for
 * plugin/mod/datapack/resourcepack/modpack and for project artwork —
 * filtered by the service's Minecraft version + loader/software taken
 * from the egg/service config, then install into the fixed target
 * folder (ARTIFACT_TARGET_DIRS) through the agent / Docker file API.
 *
 * Hangar was removed as a search/versions/install source
 * (2026-12-26, Modrinth-canonical consolidation). A gated legacy path
 * remains ONLY for update-check of already-installed Hangar rows
 * (service_addons.source='hangar'); remove stays source-agnostic and
 * the DB CHECK keeps 'hangar' while such rows may exist. New installs
 * from Hangar are refused; known Modrinth gaps (ProtocolLib,
 * Floodgate Paper build, BetterRTP) go through manual jar upload.
 *
 * Safety (same artifact rules as community recipes, egg-recipes.ts):
 * - No free-form URLs anywhere in this flow: the client only sends
 *   source + kind + project id + version id. Every upstream URL is
 *   built here and fetched through the host-allowlisted, DNS-pinned,
 *   size-capped fetcher (redirect hops re-checked).
 * - Hash verification before anything is written: Modrinth file
 *   sha512 (Modrinth publishes no sha256); the sha256 of the verified
 *   bytes is pinned in service_addons either way.
 * - Compatibility is re-validated at install time against the live
 *   version metadata (loaders + game versions), never trusted from
 *   the search response or the client.
 * - Project icons/gallery are served through the same-origin cache
 *   proxy (server/modrinth-images.ts), never hotlinked.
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
  | 'file-exists' | 'upstream' | 'unlinked' | 'limit' | 'invalid-pack'
  | 'busy' | 'disk-limit' | 'not-running';

export class InstallerError extends Error {
  constructor(
    public readonly code: InstallerErrorCode,
    message: string,
    public readonly status = 400,
    /** Machine-readable detail for the UI (L3: the exact file an
     *  overwrite confirm must name, re-resolved server-side). */
    public readonly detail?: { fileName?: string; path?: string },
  ) {
    super(message);
    this.name = 'InstallerError';
  }
}

const fail = (
  code: InstallerErrorCode, message: string, status = 400,
  detail?: { fileName?: string; path?: string },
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
  // Bughunt49: exact values only — provisioning/install reject
  // space-padded, mixed-case and unknown identity values, so the
  // profile must not trim/lowercase/fall back to a type that was
  // never provisioned.
  const mcVersion = env.MINECRAFT_VERSION ?? '';
  if (!MC_VERSION_RE.test(mcVersion)) return { profile: null, reason: 'bad-version' };
  const shared: Partial<Record<AddonKind, string[]>> = {
    datapack: ['datapack'],
    resourcepack: ['minecraft'],
  };
  if (eggId === 'minecraft-paper') {
    const software = env.SERVER_SOFTWARE || 'paper';
    if (!['paper', 'folia', 'purpur'].includes(software)) {
      return { profile: null, reason: 'bad-version' };
    }
    const loader = software;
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
      },
    };
  }
  const rawLoader = env.LOADER || 'fabric';
  if (!['fabric', 'forge', 'neoforge'].includes(rawLoader)) {
    return { profile: null, reason: 'bad-version' };
  }
  const loader = rawLoader;
  return {
    reason: 'ok',
    profile: {
      eggId, mcVersion, loader,
      kinds: ['mod', 'modpack', 'datapack', 'resourcepack'],
      loaders: { mod: [loader], modpack: [loader], ...shared },
      modpack: true,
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
  /** Ux26: provisioned egg id (panel uses it to surface cron.json
   *  guidance only on cron-runner code services). */
  eggId: string | null;
  /** Ux16: provisioned version/type label for any game egg (panel card). */
  versionLabel: string | null;
  /** Ux17: shipped/provisioned player-slot maximum for the panel
   *  resource card (plan/recipe MAX_PLAYERS wins over the egg default;
   *  config-mode values may since have been edited in the file manager). */
  slotInfo: { max: number; mode: SlotMode; fromPlan: boolean } | null;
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
  // Bughunt48: provisioning precedence (cfg.env beats the legacy
  // environmentJson) via the shared resolver — this used to resolve
  // in reverse, filtering addons for a version never provisioned.
  let overrideRows: Array<{ key: string; value: string }> = [];
  try {
    const hasOverrides = db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'service_env_overrides'",
    ).get();
    if (hasOverrides) {
      overrideRows = db.query<{ key: string; value: string }, [string]>(
        'SELECT key, value FROM service_env_overrides WHERE service_id = ?',
      ).all(serviceId);
    }
  } catch { /* overrides are best-effort */ }
  const env = resolvedProvisionEnv(
    {
      eggId,
      env: typeof cfg.env === 'string' ? cfg.env : undefined,
      environmentJson: typeof cfg.environmentJson === 'string' ? cfg.environmentJson : undefined,
    },
    overrideRows.map((row) => [row.key, row.value] as const),
  );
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
    eggId,
    versionLabel: provisionedVersionLabel(
      { eggId, env: typeof cfg.env === 'string' ? cfg.env : undefined,
        environmentJson: typeof cfg.environmentJson === 'string' ? cfg.environmentJson : undefined },
      overrideRows.map((row) => [row.key, row.value] as const),
    ),
    // Bughunt51: env MAX_PLAYERS only counts when the egg consumes
    // it; Paper/Valheim/unwired env values never reach the game.
    slotInfo: row.panel_type === 'game' && eggId
      ? slotInfoForEgg(loadGameEggs().find((e) => e.id === eggId), env)
      : null,
    reason,
    operable: Boolean(profile) && row.status === 'active' && !expired
      && Boolean(row.docker_container_id && row.infra_node_id),
    diskBytes: parseDiskBytes(row.disk),
  };
}

/** "20 GB" / "512 MB" -> bytes; null when unparseable. Bughunt52:
 *  parseSpecMb semantics, identical to provisioning, so the addon
 *  disk budget cannot diverge from the provisioned cap. */
export function parseDiskBytes(raw: string | null | undefined): number | null {
  const mb = parseSpecMb(raw ?? '', 0);
  return mb > 0 ? mb * 1024 * 1024 : null;
}

function requireProfile(ctx: InstallerContext): InstallerProfile {
  if (!ctx.profile) {
    fail('unsupported', 'Server này chưa hỗ trợ cài plugin/mod tự động (cần Minecraft Java Paper hoặc Modded).', 409);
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
  /** UX M4: last update-check attempt; drives rotation past the cap. */
  last_checked_at: number | null;
  /** Modrinth project icon (cdn.modrinth.com URL) pinned at install
   *  time; null for legacy Hangar rows / pre-artwork installs. The
   *  browser only ever sees the same-origin proxy URL. */
  icon_url: string | null;
  /** Modrinth project colour (0xRRGGBB) for the fallback tile. */
  color: number | null;
  /** Bughunt10 M6: artwork backfill reached a terminal answer for
   *  this row (icon/colour known, or project has none) at this
   *  time; null = not yet checked, backfill may run once. */
  artwork_checked_at: number | null;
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
      last_checked_at INTEGER,
      icon_url TEXT,
      color INTEGER,
      artwork_checked_at INTEGER,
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
      updated_at INTEGER NOT NULL,
      icon_url TEXT,
      color INTEGER,
      artwork_checked_at INTEGER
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
  /* UX M4 migration: update-check rotation timestamp (older DBs). */
  const addonColumns = new Set(
    db.query<{ name: string }, []>('PRAGMA table_info(service_addons)')
      .all().map((row) => row.name),
  );
  if (!addonColumns.has('last_checked_at')) {
    try { db.run('ALTER TABLE service_addons ADD COLUMN last_checked_at INTEGER'); } catch { /* duplicate-column race */ }
  }
  /* Modrinth-canonical artwork migration (older DBs). */
  if (!addonColumns.has('icon_url')) {
    try { db.run('ALTER TABLE service_addons ADD COLUMN icon_url TEXT'); } catch { /* duplicate-column race */ }
  }
  if (!addonColumns.has('color')) {
    try { db.run('ALTER TABLE service_addons ADD COLUMN color INTEGER'); } catch { /* duplicate-column race */ }
  }
  if (!addonColumns.has('artwork_checked_at')) {
    try { db.run('ALTER TABLE service_addons ADD COLUMN artwork_checked_at INTEGER'); } catch { /* duplicate-column race */ }
  }
  const packColumns = new Set(
    db.query<{ name: string }, []>('PRAGMA table_info(service_modpacks)')
      .all().map((row) => row.name),
  );
  if (!packColumns.has('icon_url')) {
    try { db.run('ALTER TABLE service_modpacks ADD COLUMN icon_url TEXT'); } catch { /* duplicate-column race */ }
  }
  if (!packColumns.has('color')) {
    try { db.run('ALTER TABLE service_modpacks ADD COLUMN color INTEGER'); } catch { /* duplicate-column race */ }
  }
  if (!packColumns.has('artwork_checked_at')) {
    try { db.run('ALTER TABLE service_modpacks ADD COLUMN artwork_checked_at INTEGER'); } catch { /* duplicate-column race */ }
  }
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
  /** Test seam: 429 backoff sleep (defaults to real setTimeout). */
  sleep?: (ms: number) => Promise<void>;
  throttleMaxQueue?: number;
  downloadMaxConcurrent?: number;
  ensureDir?: (ctx: InstallerContext, dir: string) => Promise<void>;
  listFiles?: (ctx: InstallerContext, dir: string) =>
    Promise<string[] | { entries: AddonFileEntry[]; truncated: boolean; directories?: string[] }>;
  /** Test seams for queue/lock/memory budgets (bughunt9 M2/M3). */
  installLockWaitMs?: number;
  downloadQueueWaitMs?: number;
  packMemoryMaxBytes?: number;
  phaseDeadlineMs?: number;
  /** Test seam: cap on cosmetic artwork wait inside install (L5). */
  artworkTimeoutMs?: number;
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
  jsonInFlight.clear();
  resetUpstreamThrottleForTests();
  backfillAttemptAt.clear();
  backfillInFlight.clear();
  installLocks.clear();
  downloadActiveByLane.single = 0;
  downloadActiveByLane.pack = 0;
  downloadWaiters.length = 0;
  packMemoryUsed = 0;
  packMemoryWaiters.length = 0;
}
const nowMs = () => deps.now?.() ?? Date.now();

const jsonCache = new Map<string, { at: number; value: unknown; bytes: number }>();
let jsonCacheBytes = 0;
/* Round9 cache stampede: concurrent identical metadata URLs (many
   panels opening addon search/versions for the same project, or one
   install resolving the same version list) each queued a separate
   throttled upstream call — burning the shared per-host spacing
   budget and 429-ing unrelated callers behind them. Join the
   in-flight fetch instead; the TTL cache still serves later calls.
   `fresh` callers bypass both cache and joining (they asked for a
   new read), but their result still populates the cache. The map is
   capped so a burst of distinct URLs cannot pin unbounded promises
   while they wait on the throttle queue. */
const jsonInFlight = new Map<string, Promise<unknown>>();
const JSON_IN_FLIGHT_CAP = 256;

/**
 * Start-spacing + 429 cooldown live in server/upstream-throttle.ts,
 * shared with recipe resolution and the image proxy (bughunt10 M5):
 * Modrinth API 240ms (250/min, margin under the 300/min/IP fleet
 * limit), legacy Hangar 260ms. Re-exported for tests/docs.
 */
export const MODRINTH_SPACING_MS = MODRINTH_API_SPACING_MS;
export const HANGAR_SPACING_MS = HANGAR_API_SPACING_MS;
export { upstreamSpacingMs };

/**
 * Token-bucket spacing per host WITHOUT serializing on fetch
 * completion. The queue is bounded: beyond the cap (or a >15s slot
 * wait, incl. a 429 cooldown — re-checked after the slot sleep, so
 * already-queued waiters honour a cooldown noted while they waited)
 * callers fail fast with 429 instead of piling up.
 */
async function throttled<T>(host: string, spacingMs: number, run: () => Promise<T>): Promise<T> {
  try {
    return await throttledUpstream(host, {
      spacingMs,
      maxQueue: deps.throttleMaxQueue ?? THROTTLE_MAX_QUEUE,
      maxWaitMs: THROTTLE_MAX_WAIT_MS,
    }, run);
  } catch (error) {
    if (error instanceof UpstreamThrottleBusy) {
      throw new InstallerError('upstream',
        'Nguồn plugin/mod đang quá tải yêu cầu, chờ một lúc rồi thử lại.', 429);
    }
    throw error;
  }
}

/* M3 (bughunt8) + M2 (bughunt9): global artifact-download budget
   (RAM + bandwidth) with lanes. A modpack may hold at most half the
   slots, so single-addon installs always have reserved capacity and
   cannot starve behind a pack; the queue is bounded and slot-busy is
   retryable per file (fetchUpstreamBytes) instead of failing a whole
   pack mid-staging. */
type DownloadLane = 'single' | 'pack';
const downloadActiveByLane: Record<DownloadLane, number> = { single: 0, pack: 0 };
interface DownloadWaiter {
  lane: DownloadLane;
  resolve: () => void;
}
const downloadWaiters: DownloadWaiter[] = [];
class DownloadSlotBusy extends Error {}

function downloadCaps(): { total: number; pack: number } {
  const total = Math.max(1, deps.downloadMaxConcurrent ?? DOWNLOAD_MAX_CONCURRENT);
  return { total, pack: total >= 2 ? Math.max(1, Math.floor(total / 2)) : 1 };
}
function downloadCanRun(lane: DownloadLane): boolean {
  const caps = downloadCaps();
  const active = downloadActiveByLane.single + downloadActiveByLane.pack;
  if (active >= caps.total) return false;
  if (lane === 'pack' && downloadActiveByLane.pack >= caps.pack) return false;
  return true;
}
function wakeDownloadWaiters() {
  /* Hand freed capacity to the first waiter that can actually run:
     a pack waiter blocked by the pack lane cap must not block a
     single-addon waiter behind it (that is the reserved capacity). */
  for (;;) {
    const idx = downloadWaiters.findIndex((w) => downloadCanRun(w.lane));
    if (idx < 0) return;
    const [waiter] = downloadWaiters.splice(idx, 1);
    downloadActiveByLane[waiter.lane] += 1;
    waiter.resolve();
  }
}
async function withDownloadSlot<T>(
  lane: DownloadLane,
  waitUntil: number,
  run: () => Promise<T>,
): Promise<T> {
  const blocking = downloadWaiters.some((w) => w.lane === 'single' || lane === 'pack');
  if (!blocking && downloadCanRun(lane)) {
    downloadActiveByLane[lane] += 1;
  } else {
    if (downloadWaiters.length >= DOWNLOAD_MAX_QUEUE * 2) throw new DownloadSlotBusy();
    await new Promise<void>((resolve, reject) => {
      const waiter: DownloadWaiter = { lane, resolve };
      downloadWaiters.push(waiter);
      const waitMs = waitUntil - Date.now();
      if (waitMs <= 0) {
        downloadWaiters.splice(downloadWaiters.indexOf(waiter), 1);
        reject(new DownloadSlotBusy());
        return;
      }
      const timer = setTimeout(() => {
        const idx = downloadWaiters.indexOf(waiter);
        if (idx >= 0) {
          downloadWaiters.splice(idx, 1);
          reject(new InstallerError('busy',
            'Đang có quá nhiều lượt tải plugin/mod cùng lúc, chờ một lúc rồi thử lại.', 429));
        }
      }, waitMs);
      timer.unref?.();
      const originalResolve = waiter.resolve;
      waiter.resolve = () => { clearTimeout(timer); originalResolve(); };
      wakeDownloadWaiters();
    });
  }
  try {
    return await run();
  } finally {
    downloadActiveByLane[lane] -= 1;
    wakeDownloadWaiters();
  }
}

/* M2 (bughunt9): the .mrpack body (<=128MB) plus staged file buffers
   are held for the whole pack install, outside the download-slot
   accounting. Bound concurrent pack installs by a byte budget
   (2 packs worst case) so N queued packs cannot retain N x 128MB. */
const PACK_MEMORY_MAX_BYTES = 256 * 1024 * 1024;
let packMemoryUsed = 0;
const packMemoryWaiters: Array<{ bytes: number; resolve: () => void }> = [];
async function acquirePackMemory(bytes: number): Promise<() => void> {
  const cap = deps.packMemoryMaxBytes ?? PACK_MEMORY_MAX_BYTES;
  if (packMemoryUsed + bytes > cap) {
    if (packMemoryWaiters.length >= 4) {
      throw new InstallerError('busy',
        'Đang có modpack khác đang cài trên hệ thống; chờ xong rồi thử lại.', 429);
    }
    await new Promise<void>((resolve, reject) => {
      const waiter = { bytes, resolve };
      packMemoryWaiters.push(waiter);
      const timer = setTimeout(() => {
        const idx = packMemoryWaiters.indexOf(waiter);
        if (idx >= 0) {
          packMemoryWaiters.splice(idx, 1);
          reject(new InstallerError('busy',
            'Đang có modpack khác đang cài trên hệ thống; chờ xong rồi thử lại.', 429));
        }
      }, 90_000);
      timer.unref?.();
      waiter.resolve = () => { clearTimeout(timer); resolve(); };
    });
  } else {
    packMemoryUsed += bytes;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    packMemoryUsed -= bytes;
    for (;;) {
      const idx = packMemoryWaiters.findIndex(
        (w) => packMemoryUsed + w.bytes <= (deps.packMemoryMaxBytes ?? PACK_MEMORY_MAX_BYTES));
      if (idx < 0) return;
      const [waiter] = packMemoryWaiters.splice(idx, 1);
      packMemoryUsed += waiter.bytes;
      waiter.resolve();
    }
  };
}

/* M1 (bughunt8) + M3 (bughunt9): per-service install/remove mutex.
   The critical section spans download + clash check + write + upsert,
   so two tabs (or owner + admin) can never interleave into DB<->disk
   divergence. Waiters are bounded AND time out: a queued op must fail
   fast with a clear busy error instead of executing minutes later
   against a world that changed while it waited (stale-intent checks
   in the pack paths cover the within-timeout window). */
export interface InstallLockInfo { waitedMs: number; queued: boolean }
const INSTALL_LOCK_WAIT_MS = 45_000;
const installLocks = new Map<string, { tail: Promise<void>; waiters: number }>();
export function getServiceInstallLockState(serviceId: string): { busy: boolean; waiters: number } {
  const lock = installLocks.get(serviceId);
  return { busy: Boolean(lock && lock.waiters > 0), waiters: lock?.waiters ?? 0 };
}
export function isServiceInstallBusy(serviceId: string): boolean {
  return getServiceInstallLockState(serviceId).busy;
}
async function withServiceInstallLock<T>(
  serviceId: string,
  run: (info: InstallLockInfo) => Promise<T>,
): Promise<T> {
  let lock = installLocks.get(serviceId);
  if (!lock) {
    lock = { tail: Promise.resolve(), waiters: 0 };
    installLocks.set(serviceId, lock);
  }
  if (lock.waiters >= 4) {
    throw new InstallerError('busy',
      'Server đang có lượt cài/gỡ plugin/mod khác đang chạy; chờ xong rồi thử lại.', 429);
  }
  const queued = lock.waiters > 0;
  const queuedAt = Date.now();
  lock.waiters += 1;
  let release!: () => void;
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const previous = lock.tail;
  lock.tail = previous.then(() => mine);
  try {
    if (queued) {
      const waitMs = deps.installLockWaitMs ?? INSTALL_LOCK_WAIT_MS;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new InstallerError('busy',
          'Server đang bận cài/gỡ plugin/mod khác (có thể là modpack lớn); '
          + 'chờ lượt đó xong, tải lại trang rồi thử lại.', 429)), waitMs);
        timer.unref?.();
      });
      try {
        await Promise.race([previous, timedOut]);
      } finally {
        clearTimeout(timer);
      }
    } else {
      await previous;
    }
    return await run({ waitedMs: Date.now() - queuedAt, queued });
  } finally {
    lock.waiters -= 1;
    release();
    if (lock.waiters === 0 && installLocks.get(serviceId) === lock) {
      installLocks.delete(serviceId);
    }
  }
}

function mapUpstreamError(
  error: unknown, what: string, kind: 'metadata' | 'artifact' = 'artifact',
): InstallerError {
  if (error instanceof InstallerError) return error;
  const raw = error instanceof Error ? error.message : '';
  /* UX M3: never surface fetcher internals (DNS/host-block jargon) to
     users — the raw cause stays server-side, copy is a human sentence
     naming the source and the retry. Specific cases below keep their
     own human wording. */
  const message = `Không kết nối được tới ${what} lúc này. Kiểm tra mạng rồi thử lại sau ít phút.`;
  if (/danh sách cho phép|host/i.test(raw) && error instanceof RecipeArtifactError) {
    return new InstallerError('host-blocked',
      `Link tải từ ${what} không nằm trên host cho phép nên chưa cài được.`, 502);
  }
  if (/vượt giới hạn|quá giới hạn/i.test(raw)) {
    /* L5: metadata over its 2MB cap must not read as the 64MB
       artifact limit (the shared fetcher's message). */
    return new InstallerError('too-large',
      kind === 'metadata'
        ? `Dữ liệu phiên bản từ ${what} quá lớn để xử lý; thử dự án khác hoặc thử lại sau.`
        : `File từ ${what} vượt giới hạn dung lượng của trình cài đặt; chưa ghi vào server.`, 413);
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
  if (!opts.fresh) {
    const joined = jsonInFlight.get(url);
    if (joined) return joined;
  }
  const run = fetchUpstreamJsonUncached(url, hosts, what, opts);
  if (!opts.fresh && jsonInFlight.size < JSON_IN_FLIGHT_CAP) {
    jsonInFlight.set(url, run);
    const settle = () => {
      if (jsonInFlight.get(url) === run) jsonInFlight.delete(url);
    };
    run.then(settle, settle);
  }
  return run;
}

async function fetchUpstreamJsonUncached(
  url: string, hosts: ReadonlySet<string>, what: string,
  opts: { fresh?: boolean } = {},
): Promise<unknown> {
  const cached = opts.fresh ? undefined : jsonCache.get(url);
  if (cached && nowMs() - cached.at < CACHE_TTL_MS) return cached.value;
  const host = new URL(url).hostname;
  const spacing = deps.throttleMs ?? upstreamSpacingMs(host);
  const fetchHttp = deps.fetchHttp ?? fetchArtifactCapped;
  let bytes: Uint8Array;
  const attempt = () => throttled(host, spacing, () =>
    fetchHttp(url, META_CAP_BYTES, hosts, Date.now() + META_DEADLINE_MS));
  try {
    /* M3: total metadata deadline (not socket inactivity). */
    bytes = await attempt();
  } catch (error) {
    /* Rate-limit compliance: honour 429 + X-Ratelimit-Reset — cool
       the whole host down for the reset window and retry this call
       once when the wait is short; a long reset surfaces the human
       429 copy instead of holding the request. */
    const wait = rateLimitWaitMs(error);
    if (wait === null) throw mapUpstreamError(error, what, 'metadata');
    /* Shared cooldown: queued waiters and the recipe/image paths
       honour it too (bughunt10 M5), not just this retry. */
    const notedUntil = noteUpstreamCooldown(host, wait);
    if (wait > 10_000) throw mapUpstreamError(error, what, 'metadata');
    await (deps.sleep ?? ((ms: number) =>
      new Promise((resolve) => setTimeout(resolve, ms))))(wait);
    expireUpstreamCooldown(host, notedUntil);
    try {
      bytes = await attempt();
    } catch (retryError) {
      const retryWait = rateLimitWaitMs(retryError);
      if (retryWait !== null) noteUpstreamCooldown(host, retryWait);
      throw mapUpstreamError(retryError, what, 'metadata');
    }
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
  cap = ARTIFACT_MAX_BYTES, deadlineAt?: number,
  opts: { lane?: DownloadLane } = {},
): Promise<Uint8Array> {
  const fetchHttp = deps.fetchHttp ?? fetchArtifactCapped;
  const lane = opts.lane ?? 'single';
  /* M2 (bughunt9): queue wait is budgeted separately from the fetch
     deadline. A single-addon install queued behind pack downloads no
     longer burns its 120s fetch deadline in the queue; a pack file
     waits/retryies for a slot inside the pack deadline instead of
     failing the whole pack (or re-queueing against every mirror). */
  const queueWaitUntil = deadlineAt !== undefined
    ? deadlineAt
    : Date.now() + (deps.downloadQueueWaitMs ?? 120_000);
  let backoffMs = 250;
  for (;;) {
    try {
      return await withDownloadSlot(lane, queueWaitUntil, () =>
        fetchHttp(url, cap, hosts, deadlineAt ?? nowMs() + 120_000));
    } catch (error) {
      if (error instanceof DownloadSlotBusy) {
        if (Date.now() + backoffMs >= queueWaitUntil) {
          throw new InstallerError('busy',
            'Đang có quá nhiều lượt tải plugin/mod cùng lúc, chờ một lúc rồi thử lại.', 429);
        }
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        backoffMs = Math.min(backoffMs * 2, 2_000);
        continue;
      }
      throw mapUpstreamError(error, what);
    }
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
  /** Same-origin proxy URL for the Modrinth project icon. */
  iconUrl: string | null;
  /** Same-origin proxy URL for the featured gallery image; only
   *  rendered in the expanded version/detail view, never in lists. */
  featuredGalleryUrl: string | null;
  /** Modrinth project colour (0xRRGGBB) for the fallback tile. */
  color: number | null;
  categories: string[];
  updatedAt: string | null;
  installedVersion: string | null;
  /** Bughunt10 M4: installedVersion comes from a legacy Hangar row
   *  with the same slug; installing this hit migrates/replaces it. */
  installedViaLegacy: boolean;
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

/** Modrinth colour is a 0xRRGGBB integer; anything else is dropped. */
function safeColor(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isInteger(raw)
    && raw >= 0 && raw <= 0xffffff ? raw : null;
}

const MODRINTH_ID_RE = /^[A-Za-z0-9_-]{2,64}$/;
const HANGAR_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

function validateKindSource(
  profile: InstallerProfile, source: string, kind: string,
  opts: { allowModpack?: boolean } = {},
): { source: 'modrinth'; kind: InstallerKind } {
  /* Hangar retired as an install/search source: old clients and
     deep links get a clear, stable refusal instead of a dead path.
     Already-installed Hangar rows keep update-check + remove. */
  if (source === 'hangar') {
    fail('incompatible',
      'Nguồn Hangar đã ngừng hỗ trợ cài mới; Micahost dùng Modrinth làm nguồn plugin/mod. '
      + 'Plugin chưa có trên Modrinth (vd ProtocolLib, Floodgate bản Paper, BetterRTP) '
      + 'hãy tải file jar lên thủ công trong mục Tệp.', 409);
  }
  if (source !== 'modrinth') fail('invalid', 'Nguồn không hợp lệ.');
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
  return { source: 'modrinth', kind: kind as InstallerKind };
}

function validateProjectId(projectId: string) {
  if (!MODRINTH_ID_RE.test(projectId)) fail('invalid', 'Mã dự án không hợp lệ.');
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
      iconUrl: modrinthImageProxyUrl(hit.icon_url),
      featuredGalleryUrl: modrinthImageProxyUrl(hit.featured_gallery),
      color: safeColor(hit.color),
      categories: strList(hit.display_categories).slice(0, 6),
      updatedAt: typeof hit.date_modified === 'string' ? hit.date_modified : null,
      installedVersion: null,
      installedViaLegacy: false,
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
  /* L1 (bughunt9): sources/javadoc/dev jars are never the main file;
     `-api-` variants are not main either EXCEPT fabric-api itself
     (the old filter excluded the real fabric-api jar and could then
     select its sources jar via the primary flag). */
  const isAuxiliary = (name: string) => {
    const lower = name.toLowerCase();
    if (/[-_.](sources|javadoc|dev)([-_.]|$)/.test(lower)) return true;
    if (/[-_.]api[-_.]/.test(lower) && !lower.startsWith('fabric-api-')
      && !lower.includes('-fabric-api-')) return true;
    return false;
  };
  const main = files.filter((f) => !isAuxiliary(String(f.filename)));
  if (!main.length) {
    return { file: files.find((f) => f.primary === true) ?? files[0], blockedReason: 'bad-file' };
  }
  const candidates = main;
  const primaryCandidate = candidates.find((f) => f.primary === true) ?? candidates[0];
  /* Datapack/resourcepack have a single loader facet; per-loader
     file splitting is a plugin/mod shape only. Pick the primary
     among VALID candidates — an unfiltered primary with the wrong
     extension must not block valid zips (L1). */
  if (kind !== 'plugin' && kind !== 'mod') {
    return { file: primaryCandidate, blockedReason: null };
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
  /* L1: even a SINGLE candidate must not name a foreign loader —
     a fabric-tagged version shipping only `coolmod-forge.jar`
     installs the Forge jar on Fabric if we skip this check. */
  const anyLoaderNamed = candidates.some((f) =>
    fileNameLoaderTokens(String(f.filename)).length > 0);
  if (anyLoaderNamed) {
    return { file: primaryCandidate, blockedReason: 'loader-file' };
  }
  const versionLoaders = strList(version.loaders).map((l) => l.toLowerCase());
  const spansForeignLoader = versionLoaders.some((l) => !wanted.includes(l));
  if (candidates.length > 1 && spansForeignLoader) {
    return { file: null, blockedReason: 'loader-file' };
  }
  return { file: primaryCandidate, blockedReason: null };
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

/* -------- Hangar (gated legacy: update-check only) -------- */
/* Search/versions/install from Hangar were removed 2026-12-26.
   What remains below exists solely so checkAddonUpdates can still
   report newer versions for already-installed Hangar rows during
   the deprecation window. Delete this section (plus the recipe
   Hangar resolver) once no service_addons rows / published recipes
   reference Hangar. */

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
  /* Bughunt10 M4: a legacy Hangar row (project_id = Hangar slug)
     for the same project must mark the Modrinth hit installed —
     otherwise the natural search->install path duplicates the jar.
     Slug match is same-kind only; installing then migrates. */
  const legacyBySlug = new Map<string, string>(installed
    .filter((row) => row.source === 'hangar')
    .flatMap((row) => [row.project_id, row.project_slug]
      .filter(Boolean)
      .map((slug) => [`${row.kind}:${slug.toLowerCase()}`, row.version_name] as const)));
  const pack = getInstalledModpack(serviceId);
  for (const hit of hits) {
    const exact = byKey.get(`${hit.source}:${hit.kind}:${hit.projectId}`)
      ?? (hit.kind === 'modpack' && pack && pack.project_id === hit.projectId
        ? pack.version_name : null);
    if (exact !== null) {
      hit.installedVersion = exact;
      hit.installedViaLegacy = false;
      continue;
    }
    const legacy = hit.slug
      ? legacyBySlug.get(`${hit.kind}:${hit.slug.toLowerCase()}`) : undefined;
    hit.installedVersion = legacy ?? null;
    hit.installedViaLegacy = legacy !== undefined;
  }
  return hits;
}

export async function searchAddons(
  ctx: InstallerContext,
  input: { source: string; kind: string; query?: string; offset?: number },
): Promise<{ hits: AddonSearchHit[]; total: number; offset: number }> {
  const profile = requireProfile(ctx);
  const { kind } = validateKindSource(profile, input.source, input.kind);
  const query = (input.query ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80);
  const offset = Math.min(10_000, Math.max(0, Math.floor(input.offset ?? 0) || 0));
  const result = parseModrinthSearch(
    await fetchUpstreamJson(buildModrinthSearchUrl(profile, kind, query, offset),
      MODRINTH_API_HOSTS, 'Modrinth'), kind);
  return { hits: markInstalled(ctx.serviceId, result.hits), total: result.total, offset };
}

function markDependencyInstalled(
  serviceId: string, versions: AddonVersion[],
) {
  const allInstalled = listInstalledAddons(serviceId);
  const installed = allInstalled.filter((r) => r.source === 'modrinth');
  const idsFor = (kind: InstallerKind) =>
    new Set(installed.filter((r) => r.kind === kind).map((r) => r.project_id));
  /* L2 (bughunt8): never match on the client-supplied project_name
     label, and never cross kind boundaries. Name matching is only
     for id-less deps against the server-resolved project id/slug. */
  /* Legacy Hangar rows count for slug/name deps (M4): the plugin is
     on disk even though its row predates Modrinth ids. */
  const slugsFor = (kind: InstallerKind) => new Set(allInstalled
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
  const { kind } = validateKindSource(profile, input.source, input.kind);
  validateProjectId(input.projectId);
  const versions = kind === 'modpack'
    ? parseModpackVersions(
      await fetchUpstreamJson(buildModrinthVersionsUrl(profile, kind, input.projectId),
        MODRINTH_API_HOSTS, 'Modrinth'), profile, input.projectId)
    : parseModrinthVersions(
      await fetchUpstreamJson(buildModrinthVersionsUrl(profile, kind, input.projectId),
        MODRINTH_API_HOSTS, 'Modrinth'), profile, kind, input.projectId);
  await resolveModrinthDependencyNames(versions);
  markDependencyInstalled(ctx.serviceId, versions);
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
  const node = ctx.nodeId ? getInfraNodeWithToken(ctx.nodeId) : null;
  if (!node || !ctx.containerId) fail('unlinked', 'Server chưa gắn container/node nên chưa cài được.', 409);
  return node!;
}
const isAgent = (node: InfraNode) => node.driver === 'mica-agent';
/* H2 (bughunt8): installer writes are artifacts up to 64MB, not 1MB
   editor saves — pass the artifact cap explicitly or every real
   plugin/mod >1MB 413s on docker-driver nodes. */
const dockerOpts = { confineRoot: '/app', maxBytes: ARTIFACT_MAX_BYTES };

export interface FileListing {
  entries: AddonFileEntry[];
  truncated: boolean;
  /** Directory names in the listed dir (M1 bughunt9: a target path
   *  occupied by a directory must not read as "absent"). */
  directories: string[];
}

/* L9 (bughunt9): Docker-driver file ops exec into the container, so a
   stopped container fails every op. Surface that as an actionable
   "start the server first" instead of a generic upstream error.
   Agent nodes operate on the bind-mounted dir and work stopped. */
function mapNodeError(error: unknown): unknown {
  const status = (error as { status?: unknown })?.status;
  const message = error instanceof Error ? error.message : '';
  if (status === 409 && /not running|is not running|container.*stopped/i.test(message)) {
    return new InstallerError('not-running',
      'Server đang tắt nên chưa cài/gỡ được qua node Docker; khởi động server rồi thử lại.', 409);
  }
  return error;
}
async function nodeOp<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw mapNodeError(error);
  }
}

const fileOps = {
  async ensureDir(ctx: InstallerContext, dir: string) {
    if (deps.ensureDir) return nodeOp(() => deps.ensureDir!(ctx, dir));
    const node = nodeFor(ctx);
    await nodeOp(async () => {
      if (isAgent(node)) await mkdirAgentPath(node, ctx.containerId!, dir);
      else await mkdirDockerPath(node, ctx.containerId!, `/app/${dir}`, dockerOpts);
    });
  },
  async listFiles(ctx: InstallerContext, dir: string): Promise<FileListing> {
    if (deps.listFiles) {
      const result = await nodeOp(() => deps.listFiles!(ctx, dir));
      return Array.isArray(result)
        ? { entries: result.map((name) => ({ name, size: null })), truncated: false, directories: [] }
        : { directories: [], ...result };
    }
    const node = nodeFor(ctx);
    if (isAgent(node)) {
      /* M2: honour the agent's truncated flag — a partial listing
         must never read as "no clash". */
      const { entries, truncated } = await nodeOp(() =>
        listAgentFiles(node, ctx.containerId!, dir));
      return {
        entries: entries.filter((e) => e.type !== 'dir')
          .map((e) => ({ name: e.name, size: e.size })),
        directories: entries.filter((e) => e.type === 'dir').map((e) => e.name),
        truncated: truncated === true,
      };
    }
    /* M6 (bughunt9): propagate Docker exec truncation — a partial
       `ls` must fail closed exactly like the agent path. */
    const { entries, truncated } = await nodeOp(() =>
      listDockerFiles(node, ctx.containerId!, `/app/${dir}`, dockerOpts));
    return {
      entries: entries.filter((e) => !e.isDir).map((e) => ({
        name: e.name,
        size: /^\d+$/.test(e.size) ? Number(e.size) : null,
      })),
      directories: entries.filter((e) => e.isDir).map((e) => e.name),
      truncated: truncated === true,
    };
  },
  async readFile(ctx: InstallerContext, relPath: string): Promise<string> {
    if (deps.readFile) return nodeOp(() => deps.readFile!(ctx, relPath));
    const node = nodeFor(ctx);
    return nodeOp(async () => {
      if (isAgent(node)) {
        return (await readAgentFile(node, ctx.containerId!, relPath)).content;
      }
      return (await readDockerFile(node, ctx.containerId!, `/app/${relPath}`, dockerOpts)).content;
    });
  },
  async writeFile(ctx: InstallerContext, relPath: string, bytes: Uint8Array) {
    if (deps.writeFile) return nodeOp(() => deps.writeFile!(ctx, relPath, bytes));
    const node = nodeFor(ctx);
    await nodeOp(async () => {
      if (isAgent(node)) await writeAgentFileBytes(node, ctx.containerId!, relPath, bytes);
      else await writeDockerFileBytes(node, ctx.containerId!, `/app/${relPath}`, bytes, dockerOpts);
    });
  },
  async renameFile(
    ctx: InstallerContext, from: string, to: string, opts: { replace?: boolean } = {},
  ) {
    if (deps.renameFile) return nodeOp(() => deps.renameFile!(ctx, from, to, opts));
    const node = nodeFor(ctx);
    await nodeOp(async () => {
      if (isAgent(node)) {
        await renameAgentPath(node, ctx.containerId!, from, to, opts);
      } else {
        await renameDockerPath(node, ctx.containerId!, `/app/${from}`, `/app/${to}`,
          { ...dockerOpts, replace: opts.replace === true });
      }
    });
  },
  async deleteFile(ctx: InstallerContext, relPath: string) {
    if (deps.deleteFile) return nodeOp(() => deps.deleteFile!(ctx, relPath));
    const node = nodeFor(ctx);
    await nodeOp(async () => {
      if (isAgent(node)) await deleteAgentPath(node, ctx.containerId!, relPath);
      else await deleteDockerPath(node, ctx.containerId!, `/app/${relPath}`, dockerOpts);
    });
  },
};

/* ------------------------------------------------------------------ */
/* Install / update / remove                                           */
/* ------------------------------------------------------------------ */

interface ResolvedInstall {
  projectSlug: string;
  projectName: string;
  iconUrl: string | null;
  color: number | null;
  /** Artwork endpoint answered for this exact project (icon/colour
   *  may legitimately be null then and replace any stale pin). */
  artworkOk: boolean;
  versionName: string;
  versionPublishedAt: number | null;
  fileName: string;
  bytes: Uint8Array;
  sha256: string;
  dependencies: AddonDependencyHint[];
}

/** Project artwork/name from Modrinth, best-effort: an artwork
 *  failure must never fail an install whose file verified. */
interface ModrinthArtwork {
  ok: boolean;
  iconUrl: string | null; color: number | null; slug: string; title: string;
}
const NO_ARTWORK: ModrinthArtwork = {
  ok: false, iconUrl: null, color: null, slug: '', title: '',
};
async function fetchModrinthArtwork(projectId: string): Promise<ModrinthArtwork> {
  try {
    const json = await fetchUpstreamJson(
      `https://api.modrinth.com/v2/project/${encodeURIComponent(projectId)}`,
      MODRINTH_API_HOSTS, 'Modrinth');
    const project = record(json);
    /* L5: never pin another project's artwork/name. */
    if (str(project.id) !== projectId) return NO_ARTWORK;
    return {
      ok: true,
      iconUrl: safeModrinthImageUrl(project.icon_url),
      color: safeColor(project.color),
      slug: str(project.slug).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64),
      title: str(project.title).slice(0, 120),
    };
  } catch {
    return NO_ARTWORK;
  }
}

/**
 * L5 (bughunt10): artwork is cosmetic and fetched inside the
 * per-service install lock; cap how long install completion (and
 * every queued op on that service) waits for it. Started in
 * parallel with the version/download work; on timeout the install
 * proceeds without artwork and backfill (M6) fills it in later.
 */
async function artworkWithinBudget(
  pending: Promise<ModrinthArtwork>,
): Promise<ModrinthArtwork> {
  const budgetMs = deps.artworkTimeoutMs ?? 3_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<ModrinthArtwork>((resolve) => {
        timer = setTimeout(() => resolve(NO_ARTWORK), budgetMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function resolveModrinthInstall(
  profile: InstallerProfile, kind: AddonKind, projectId: string, versionId: string,
  onProgress?: (phase: string, bytesTotal: number) => void,
): Promise<ResolvedInstall> {
  const artworkPending = fetchModrinthArtwork(projectId);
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
  onProgress?.('downloading', size);
  const bytes = await fetchUpstreamBytes(url, MODRINTH_DOWNLOAD_HOSTS, 'Modrinth');
  onProgress?.('verifying', size);
  if (bytes.byteLength !== size
    || createHash('sha512').update(bytes).digest('hex') !== sha512) {
    fail('hash-mismatch', 'File tải về không khớp sha512/kích thước trên Modrinth; chưa ghi vào server.', 502);
  }
  /* Round8 nested archive: datapack/resourcepack zips are inflated
     by the game at load; validate inner entries before staging. */
  if (kind === 'datapack' || kind === 'resourcepack') {
    const problem = validateNestedZipBytes(bytes);
    if (problem) {
      fail('invalid-pack',
        `File pack không an toàn: ${problem}; chưa ghi vào server.`, 422);
    }
  }
  const parsed = parseModrinthVersions([json], profile, kind, projectId)[0];
  const artwork = await artworkWithinBudget(artworkPending);
  return {
    projectSlug: artwork.slug,
    projectName: artwork.title || str(version.name, projectId).slice(0, 120),
    iconUrl: artwork.iconUrl,
    color: artwork.color,
    artworkOk: artwork.ok,
    versionName: str(version.version_number, versionId).slice(0, 80),
    versionPublishedAt: parsed?.publishedAt ? Date.parse(parsed.publishedAt) || null : null,
    fileName: fileName!,
    bytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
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
  /* Security round5: parse like Java Properties (escapes, ':' /
     whitespace separators, continuations, last duplicate wins) —
     the old first-match text scan read a different level-name than
     the server loads, so datapacks landed in the wrong world. */
  const value = javaPropertyValue(properties, 'level-name');
  return value?.trim() || null;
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
  /* M1: serialize install/remove per service for the whole flow.
     The op-progress record lives inside the lock so a queued op never
     overwrites the running op's progress in the tray. */
  return withServiceInstallLock(ctxIn.serviceId, () =>
    withOpProgress(ctxIn.serviceId, {
      kind: 'addon', phase: 'resolving',
      label: (input.projectName ?? '').trim().slice(0, 120) || undefined,
    }, (progress) => installAddonLocked(ctxIn, input, progress)));
}

async function installAddonLocked(
  ctxIn: InstallerContext,
  input: {
    source: string; kind: string; projectId: string; versionId: string;
    projectName?: string; projectSlug?: string; overwrite?: boolean;
    actorId: number;
  },
  progress: OpProgressHandle,
): Promise<{ addon: InstalledAddon; updated: boolean; missingDependencies: AddonDependencyHint[]; warning: string | null }> {
  let ctx = refreshOperableContext(ctxIn);
  const profile = ctx.profile!;
  const { source, kind: kindRaw } = validateKindSource(profile, input.source, input.kind, { allowModpack: false });
  const kind = kindRaw as AddonKind;
  validateProjectId(input.projectId);
  if (!MODRINTH_ID_RE.test(input.versionId)) fail('invalid', 'Mã phiên bản không hợp lệ.');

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
  /* Bughunt10 M4: legacy Hangar row(s) for the same slug are
     migrated/replaced by this install, never duplicated. The
     client slug is only a pre-download hint for the count cap;
     the binding match below uses the server-resolved slug. */
  const readLegacy = (slug: string): InstalledAddon[] => slug
    ? db.query<InstalledAddon, [string, string, string, string]>(
      `SELECT * FROM service_addons
       WHERE service_id = ? AND source = 'hangar' AND kind = ?
         AND (lower(project_id) = lower(?) OR lower(project_slug) = lower(?))`,
    ).all(ctx.serviceId, kind, slug, slug)
    : [];
  const slugHint = (input.projectSlug ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  assertCountCap(readExisting() ?? readLegacy(slugHint)[0] ?? null);

  const resolved = await resolveModrinthInstall(
    profile, kind, input.projectId, input.versionId,
    (phase, bytesTotal) => progress.update(
      { phase, bytesTotal, bytesDone: undefined }));

  /* M4: suspension/expiry/reassignment during the download stops
     the write; M1: existing/count are re-read after the download
     inside the lock. */
  ctx = refreshOperableContext(ctx);
  const existing = readExisting();
  const legacyRows = readLegacy(resolved.projectSlug || slugHint);
  assertCountCap(existing ?? legacyRows[0] ?? null);

  /* L10: managed-addon disk budget on BOTH drivers (docker-direct
     had no quota check at all), with replaced-bytes credit for the
     row being updated. */
  if (ctx.diskBytes) {
    const managed = db.query<{ total: number }, [string]>(
      'SELECT COALESCE(SUM(size_bytes), 0) AS total FROM service_addons WHERE service_id = ?',
    ).get(ctx.serviceId)?.total ?? 0;
    /* H1 (bughunt9): the installed pack's footprint counts toward
       the same disk allowance as single addons. */
    const packBytes = getInstalledModpack(ctx.serviceId)?.total_bytes ?? 0;
    const projected = managed + packBytes
      - (existing?.size_bytes ?? 0)
      - legacyRows.reduce((sum, row) => sum + row.size_bytes, 0)
      + resolved.bytes.byteLength;
    if (projected > ctx.diskBytes) {
      fail('disk-limit',
        'Tổng dung lượng plugin/mod (kèm modpack nếu có) sẽ vượt dung lượng đĩa của gói dịch vụ; gỡ bớt trước khi cài thêm.', 409);
    }
  }

  const targetDir = await resolveTargetDir(ctx, kind);
  const relPath = `${targetDir}/${resolved.fileName}`;
  /* M5 (bughunt9): a pack-managed path is never overwritten by a
     single-addon install — the manifest would keep claiming the
     old sha256, the next pack update would silently erase the
     addon, and pack remove would delete it. */
  const activePack = getInstalledModpack(ctx.serviceId);
  if (activePack) {
    const packManaged = listModpackFiles(ctx.serviceId)
      .some((f) => f.rel_path.toLowerCase() === relPath.toLowerCase());
    if (packManaged) {
      fail('file-exists',
        `File ${relPath} thuộc modpack ${activePack.project_name} đang cài; `
        + 'cập nhật/gỡ modpack thay vì ghi đè file của pack bằng bản cài đơn lẻ.', 409,
        { fileName: resolved.fileName, path: relPath });
    }
  }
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
  const legacyIds = new Set(legacyRows.map((row) => row.id));
  if (trackedByOther && trackedByOther.id !== existing?.id
    && !legacyIds.has(trackedByOther.id)) {
    fail('file-exists',
      `File ${resolved.fileName} đang thuộc một plugin/mod khác đã cài; gỡ bản đó trước.`, 409,
      { fileName: resolved.fileName });
  }
  /* The legacy jar at this path is being replaced by the
     migration, so it needs no manual-overwrite confirm. */
  const ownTracked = Boolean(trackedByOther
    && (trackedByOther.id === existing?.id || legacyIds.has(trackedByOther.id)));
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
  progress.update({
    phase: 'writing', label: resolved.projectName,
    bytesTotal: resolved.bytes.byteLength, bytesDone: undefined,
  });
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
    /* Pin + legacy-row removal in ONE transaction: the unique
       path index forbids the Modrinth row coexisting with a
       same-path legacy row, and a failed pin must roll the
       legacy row back (the backup jar is restored below). */
    const pin = db.transaction(() => {
      for (const legacy of legacyRows) {
        db.query('DELETE FROM service_addons WHERE id = ? AND service_id = ?')
          .run(legacy.id, ctx.serviceId);
      }
      db.query(`INSERT INTO service_addons
      (id, service_id, source, kind, project_id, project_slug, project_name,
       version_id, version_name, version_published_at, file_name, target_dir,
       sha256, size_bytes, installed_by, installed_at, updated_at, icon_url, color,
       artwork_checked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        updated_at = excluded.updated_at,
        icon_url = CASE WHEN ? THEN excluded.icon_url
          ELSE COALESCE(excluded.icon_url, service_addons.icon_url) END,
        color = CASE WHEN ? THEN excluded.color
          ELSE COALESCE(excluded.color, service_addons.color) END,
        artwork_checked_at = CASE WHEN ? THEN excluded.artwork_checked_at
          ELSE NULL END`)
      .run(id, ctx.serviceId, source, kind, input.projectId,
        slugLabel || resolved.projectSlug,
        label || resolved.projectName,
        input.versionId, resolved.versionName, resolved.versionPublishedAt,
        resolved.fileName, targetDir, resolved.sha256, resolved.bytes.byteLength,
        input.actorId, existing?.installed_at ?? now, now,
        resolved.iconUrl, resolved.color,
        resolved.artworkOk ? now : null,
        resolved.artworkOk ? 1 : 0,
        resolved.artworkOk ? 1 : 0,
        resolved.artworkOk ? 1 : 0);
    });
    pin.immediate();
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
  /* M4 migration: the Modrinth jar is pinned; now drop the legacy
     Hangar row(s) and their jar (unless it is the very path just
     written). Failure to delete the old jar warns for manual
     cleanup instead of resurrecting the duplicate row. */
  for (const legacy of legacyRows) {
    const legacyPath = `${legacy.target_dir}/${legacy.file_name}`;
    if (legacyPath.toLowerCase() !== relPath.toLowerCase()) {
      try {
        await fileOps.deleteFile(ctx, legacyPath);
      } catch {
        warning = [warning,
          `Đã thay thế bản Hangar cũ nhưng chưa xoá được file cũ ${legacy.file_name}; xoá tay trong mục Tệp.`]
          .filter(Boolean).join(' ');
      }
    }
  }
  if (legacyRows.length) {
    warning = [warning,
      `Đã thay thế bản cài Hangar cũ (${legacyRows[0].project_name} ${legacyRows[0].version_name}) bằng bản Modrinth.`]
      .filter(Boolean).join(' ');
  }
  /* M5: an extra mod beside a pack is allowed but not durable —
     the next pack install/update quarantines stray mods/.jar. */
  if (activePack && kind === 'mod') {
    warning = `Server đang chạy modpack ${activePack.project_name}; mod cài thêm này `
      + 'sẽ bị chuyển vào bản chụp dự phòng khi cập nhật/cài lại modpack.';
  }
  if (existing
    && (existing.file_name.toLowerCase() !== resolved.fileName.toLowerCase()
      || existing.target_dir !== targetDir)) {
    try {
      await fileOps.deleteFile(ctx, `${existing.target_dir}/${existing.file_name}`);
    } catch {
      warning = [warning,
        `Đã cài bản mới nhưng chưa xoá được file cũ ${existing.file_name}; xoá tay trong mục Tệp.`]
        .filter(Boolean).join(' ');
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
  markDependencyInstalled(ctx.serviceId, [{
    kind, dependencies: resolved.dependencies,
  } as AddonVersion]);
  return {
    addon,
    updated: Boolean(existing || legacyRows.length),
    missingDependencies: resolved.dependencies.filter((d) => d.required && !d.installed),
    warning,
  };
}

export async function removeAddon(
  ctxIn: InstallerContext,
  input: { installId: string },
): Promise<{
  removed: InstalledAddon; fileMissing: boolean;
  /** Another installed row owns the same path: row removed, jar kept. */
  fileKeptForOtherRow: boolean;
}> {
  /* M1: same per-service lock as install — remove can no longer land
     between an update's rename and upsert. M4: fresh context. */
  return withServiceInstallLock(ctxIn.serviceId, () =>
    withOpProgress(ctxIn.serviceId, { kind: 'addon', phase: 'removing' },
      (progress) => removeAddonLocked(ctxIn, input, progress)));
}

async function removeAddonLocked(
  ctxIn: InstallerContext,
  input: { installId: string },
  progress: OpProgressHandle,
): Promise<{
  removed: InstalledAddon; fileMissing: boolean;
  fileKeptForOtherRow: boolean;
}> {
  const ctx = refreshOperableContext(ctxIn);
  ensureAddonTables();
  const db = database();
  const row = db.query<InstalledAddon, [string, string]>(
    'SELECT * FROM service_addons WHERE id = ? AND service_id = ?',
  ).get(input.installId, ctx.serviceId);
  if (!row) fail('not-found', 'Không tìm thấy plugin/mod đã cài này.', 404);
  progress.update({ label: row!.project_name });
  /* M5: legacy addon rows pointing at a pack-managed path must not
     delete the pack's file out from under its manifest. */
  const pack = getInstalledModpack(ctx.serviceId);
  if (pack && listModpackFiles(ctx.serviceId).some(
    (f) => f.rel_path.toLowerCase()
      === `${row!.target_dir}/${row!.file_name}`.toLowerCase())) {
    fail('file-exists',
      `File này thuộc modpack ${pack.project_name} đang cài; gỡ/cập nhật modpack thay vì gỡ bản ghi đơn lẻ này.`, 409,
      { fileName: row!.file_name, path: `${row!.target_dir}/${row!.file_name}` });
  }
  /* Bughunt10 M4: duplicate rows can share one path (legacy
     Hangar row + Modrinth row from before migration dedupe).
     Removing one must never delete the jar the other row owns. */
  const sharedOwner = db.query<{ id: string }, [string, string, string, string]>(
    `SELECT id FROM service_addons
     WHERE service_id = ? AND id <> ? AND target_dir = ?
       AND lower(file_name) = lower(?)`,
  ).get(ctx.serviceId, row!.id, row!.target_dir, row!.file_name);
  if (sharedOwner) {
    db.query('DELETE FROM service_addons WHERE id = ? AND service_id = ?')
      .run(row!.id, ctx.serviceId);
    return { removed: row!, fileMissing: false, fileKeptForOtherRow: true };
  }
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
  return { removed: row!, fileMissing, fileKeptForOtherRow: false };
}

export interface InstalledAddonView extends InstalledAddon {
  /** L4: on-disk presence/size vs the pin. null = could not verify. */
  filePresent: boolean | null;
  fileSizeMatches: boolean | null;
  /** Same-origin proxy URL for the pinned Modrinth icon. */
  iconUrl: string | null;
}

/**
 * Backfill Modrinth artwork for rows installed before icon pinning
 * (one bulk /v2/projects call, chunked; best-effort, never fails
 * the listing). Legacy Hangar rows are skipped — they keep the
 * letter tile until migrated/removed.
 *
 * Bughunt10 M6: this runs in the BACKGROUND — listInstalledAddonViews
 * never awaits it, so a slow/429-ing upstream cannot stall the
 * installed list behind a cosmetic icon fetch (next load shows the
 * icons). A successful bulk answer is terminal per row
 * (artwork_checked_at): icon-less projects and colour are recorded
 * once instead of re-queried every 10 minutes forever, and colour
 * backfills independently of icon presence. Failed attempts retry
 * at most every 10 minutes per service; the attempt map is pruned.
 */
const backfillAttemptAt = new Map<string, number>();
const backfillInFlight = new Map<string, Promise<void>>();

async function backfillArtwork(serviceId: string): Promise<void> {
  const now = nowMs();
  /* Prune stale attempt entries so the map cannot grow unboundedly
     (one entry per service ever listed). */
  for (const [id, at] of backfillAttemptAt) {
    if (now - at >= 600_000) backfillAttemptAt.delete(id);
  }
  if (now - (backfillAttemptAt.get(serviceId) ?? 0) < 600_000) return;
  ensureAddonTables();
  const db = database();
  const missingAddons = db.query<{ id: string; project_id: string }, [string]>(
    `SELECT id, project_id FROM service_addons
     WHERE service_id = ? AND source = 'modrinth'
       AND artwork_checked_at IS NULL
       AND (icon_url IS NULL OR color IS NULL)`,
  ).all(serviceId);
  const pack = getInstalledModpack(serviceId);
  const packMissing = pack && pack.artwork_checked_at === null
    && (!pack.icon_url || pack.color === null) ? pack : null;
  const ids = [...new Set([
    ...missingAddons.map((row) => row.project_id),
    ...(packMissing ? [packMissing.project_id] : []),
  ])];
  if (!ids.length) return;
  backfillAttemptAt.set(serviceId, now);
  const byId = new Map<string, { iconUrl: string | null; color: number | null }>();
  const answered = new Set<string>();
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    try {
      const params = new URLSearchParams({ ids: JSON.stringify(chunk) });
      const json = await fetchUpstreamJson(
        `https://api.modrinth.com/v2/projects?${params}`, MODRINTH_API_HOSTS, 'Modrinth');
      if (!Array.isArray(json)) continue;
      for (const id of chunk) answered.add(id);
      for (const raw of json) {
        const project = record(raw);
        if (str(project.id)) {
          byId.set(str(project.id), {
            iconUrl: safeModrinthImageUrl(project.icon_url),
            color: safeColor(project.color),
          });
        }
      }
    } catch { /* chunk stays unchecked; throttled retry later */ }
  }
  if (!answered.size) return;
  const checkedAt = nowMs();
  /* Terminal per answered row: pin what the project has (icon
     and/or colour, independently), record the check either way. */
  const updateAddon = db.query(
    `UPDATE service_addons
     SET icon_url = COALESCE(icon_url, ?), color = COALESCE(color, ?),
         artwork_checked_at = ?
     WHERE id = ?`);
  for (const row of missingAddons) {
    if (!answered.has(row.project_id)) continue;
    const art = byId.get(row.project_id);
    updateAddon.run(art?.iconUrl ?? null, art?.color ?? null, checkedAt, row.id);
  }
  if (packMissing && answered.has(packMissing.project_id)) {
    const art = byId.get(packMissing.project_id);
    db.query(
      `UPDATE service_modpacks
       SET icon_url = COALESCE(icon_url, ?), color = COALESCE(color, ?),
           artwork_checked_at = ?
       WHERE id = ?`,
    ).run(art?.iconUrl ?? null, art?.color ?? null, checkedAt, packMissing.id);
  }
}

/** Fire-and-forget backfill trigger (M6); deduped per service. */
function scheduleArtworkBackfill(serviceId: string): void {
  if (backfillInFlight.has(serviceId)) return;
  const pending = backfillArtwork(serviceId)
    .catch(() => undefined)
    .finally(() => backfillInFlight.delete(serviceId));
  backfillInFlight.set(serviceId, pending);
}

/** Test seam: wait for a scheduled background backfill to settle. */
export async function waitForArtworkBackfill(serviceId: string): Promise<void> {
  await backfillInFlight.get(serviceId);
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
  /* M6: cosmetic artwork never blocks the installed list. */
  scheduleArtworkBackfill(ctx.serviceId);
  const rows = listInstalledAddons(ctx.serviceId);
  const view = (row: InstalledAddon) => ({
    ...row, iconUrl: modrinthImageProxyUrl(row.icon_url),
  });
  if (!rows.length || !ctx.containerId || !ctx.nodeId) {
    return rows.map((row) => ({ ...view(row), filePresent: null, fileSizeMatches: null }));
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
    if (!entries) return { ...view(row), filePresent: null, fileSizeMatches: null };
    const entry = entries.find(
      (e) => e.name.toLowerCase() === row.file_name.toLowerCase());
    if (!entry) return { ...view(row), filePresent: false, fileSizeMatches: false };
    return {
      ...view(row),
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
  /* UX M4: stalest-CHECKED first (last_checked_at is touched below,
     including errored rows) so the 50 cap genuinely rotates — sorting
     by updated_at alone re-checked the same 50 forever and items past
     the cap were never reached. Never-checked rows go first. */
  const installed = [...all]
    .sort((a, b) => (a.last_checked_at ?? 0) - (b.last_checked_at ?? 0)
      || a.updated_at - b.updated_at)
    .slice(0, ADDON_UPDATE_CHECK_LIMIT);
  const results: AddonUpdateInfo[] = new Array(installed.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(4, installed.length) }, async () => {
    while (cursor < installed.length) {
      const index = cursor++;
      const row = installed[index];
      try {
        /* L1: rows whose kind the current profile no longer offers
           (egg/loader switch) get no update suggestion. Legacy
           Hangar rows keep update-check (gated legacy path) except
           on Folia, where PAPER builds were never guaranteed. */
        if (!profile.kinds.includes(row.kind)
          || (row.source === 'hangar' && profile.loader === 'folia')) {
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
  /* Touch checked-at for every attempted row (success or error) so the
     next run moves on to the unchecked remainder. Timestamps are
     strictly increasing past any existing value — same-millisecond
     re-clicks (or a frozen test clock) still rotate — and preserve
     stalest-first order inside the batch for the next cycle. */
  if (installed.length) {
    const base = Math.max(
      nowMs(),
      ...all.map((row) => (row.last_checked_at ?? 0) + 1),
    );
    const db = database();
    const touch = db.query(
      'UPDATE service_addons SET last_checked_at = ? WHERE id = ? AND service_id = ?',
    );
    installed.forEach((row, index) => {
      touch.run(base + index, row.id, ctx.serviceId);
    });
  }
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
  /** Modrinth project icon pinned at install time (see InstalledAddon). */
  icon_url: string | null;
  color: number | null;
  artwork_checked_at: number | null;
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
  /** Central-directory general-purpose flags (L4 differential checks). */
  flags?: number;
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
  /* L4 (bughunt9): multi-disk archives are refused, not misread. */
  if (u16(eocd + 4) !== 0 || u16(eocd + 6) !== 0) {
    invalidPack('File .mrpack dạng zip nhiều đĩa không được hỗ trợ.');
  }
  const total = u16(eocd + 10);
  if (u16(eocd + 8) !== total) invalidPack('Mục lục zip của .mrpack bị hỏng.');
  const cdSize = u32(eocd + 12);
  const cdOffset = u32(eocd + 16);
  if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    invalidPack('File .mrpack dạng zip64 quá lớn, trình cài đặt không hỗ trợ.');
  }
  if (total > MRPACK_MAX_ENTRIES) {
    invalidPack(`Modpack có quá nhiều file trong zip (>${MRPACK_MAX_ENTRIES}).`);
  }
  /* L4: the central directory must end at or before the EOCD record;
     a CD extending past its declared size is a parser differential. */
  if (cdOffset + cdSize > eocd) invalidPack('Mục lục zip của .mrpack bị hỏng.');
  const cdEnd = cdOffset + cdSize;
  const entries: ZipEntryDesc[] = [];
  const seen = new Set<string>();
  let off = cdOffset;
  for (let i = 0; i < total; i++) {
    if (off + 46 > cdEnd || u32(off) !== 0x02014b50) {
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
    if (nameLen === 0 || nameLen > 512 || next > cdEnd) {
      invalidPack('Tên file trong .mrpack không hợp lệ.');
    }
    if (u16(off + 34) !== 0) invalidPack('File .mrpack dạng zip nhiều đĩa không được hỗ trợ.');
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
    /* L4: entry names are UTF-8 only when flag bit 11 says so;
       otherwise they must be plain ASCII. Lossy decoding of legacy
       codepage names is a parser differential (two tools see two
       different paths), so refuse instead of guessing. */
    const nameBytes = bytes.subarray(nameStart, nameStart + nameLen);
    let name = '';
    if (flags & 0x800) {
      try {
        name = new TextDecoder('utf-8', { fatal: true }).decode(nameBytes);
      } catch {
        invalidPack('Tên file trong .mrpack không phải UTF-8 hợp lệ.');
      }
    } else {
      if (nameBytes.some((b) => b >= 0x80)) {
        invalidPack('Tên file trong .mrpack dùng mã hoá cũ không xác định; từ chối giải nén.');
      }
      name = new TextDecoder().decode(nameBytes);
    }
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
    entries.push({ name, method, compressedSize, size, crc32: crc, localOffset, isDir, flags });
    off = next;
  }
  if (off !== cdEnd) invalidPack('Mục lục zip của .mrpack bị hỏng.');
  /* L4: prepended data (SFX-style) shifts every offset; a real
     .mrpack starts with its first local header at byte 0. */
  if (entries.length && Math.min(...entries.map((e) => e.localOffset)) !== 0) {
    invalidPack('File .mrpack có dữ liệu lạ ở đầu file; từ chối giải nén.');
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
  /* L4 (bughunt9): the local header must agree with the central
     directory (name, method, and crc/sizes when no data descriptor
     is used) — otherwise two parsers extract different files. */
  const localFlags = view.getUint16(off + 6, true);
  const localMethod = view.getUint16(off + 8, true);
  if (localFlags & 0x1) invalidPack('File .mrpack có mục bị mã hoá, không cài được.');
  if (localMethod !== entry.method) invalidPack('File .mrpack bị hỏng (header cục bộ không khớp).');
  if (off + 30 + nameLen + extraLen > bytes.byteLength) {
    invalidPack('File .mrpack bị cắt ngắn.');
  }
  const localName = bytes.subarray(off + 30, off + 30 + nameLen);
  const expectedName = new TextEncoder().encode(entry.name);
  if (localName.length !== expectedName.length
    || localName.some((b, i) => b !== expectedName[i])) {
    invalidPack('File .mrpack bị hỏng (tên file ở header cục bộ không khớp mục lục).');
  }
  if (!(localFlags & 0x8)) {
    const localCrc = view.getUint32(off + 14, true);
    const localCompressed = view.getUint32(off + 18, true);
    const localSize = view.getUint32(off + 22, true);
    if (localCrc !== entry.crc32
      || (localCompressed !== 0xffffffff && localCompressed !== entry.compressedSize)
      || (localSize !== 0xffffffff && localSize !== entry.size)) {
      invalidPack('File .mrpack bị hỏng (header cục bộ không khớp mục lục).');
    }
  }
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
  /* M7 (bughunt9): panel/proxy-managed config + secret files a pack
     must never plant — JVM args (start-script input), Velocity proxy
     config + forwarding secret, Paper global config. */
  'user_jvm_args.txt', 'jvm_args.txt', 'velocity.toml', 'forwarding.secret',
  'paper-global.yml', 'paper-world-defaults.yml',
  // Bughunt14: whole-file overrides of the server's own config plant
  // online-mode=false / known rcon.password / wrong server-port.
  'bukkit.yml', 'spigot.yml', 'purpur.yml',
  'paper.yml', 'commands.yml', 'permissions.yml', 'pufferfish.yml',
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
 *
 * M7 (bughunt9): dotfile/dotdir segments are refused anywhere
 * (`.env`, `config/.env`, `.git/…` — secret-bearing or tooling paths
 * a pack has no business writing), and the top folder must be exact
 * lowercase (`Mods/` creates a sibling directory Minecraft never
 * loads while the manifest claims success).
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
    if (seg.startsWith('.')) return null;
    if (seg.startsWith(' ') || seg.endsWith(' ') || seg.endsWith('.')) return null;
  }
  const base = segments[segments.length - 1].toLowerCase();
  if (PACK_BLOCKED_BASENAMES.has(base)) return null;
  /* Security round5: launcher/JVM-args files are startup input, same
     trust class as the blocked user_jvm_args.txt — a pack must not
     plant fabric-server-launcher.properties (launcher jar/version
     selection) or unix_args.txt/win_args.txt (JVM argument files)
     at the root or under config/. */
  if (/-launcher\.properties$/.test(base) || /(^|[_-])args\.txt$/.test(base)) return null;
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot) : '';
  if (PACK_BLOCKED_EXT.has(ext)) return null;
  if (segments.length === 1) {
    if (opts.index || ext === '.jar') return null;
    /* Root script files are never pack content (KubeJS/CraftTweaker
       scripts live under kubejs/ and scripts/, still allowed). */
    if (['.py', '.php', '.rb', '.pl', '.js', '.mjs', '.cjs', '.ts'].includes(ext)) return null;
    return path;
  }
  const top = segments[0];
  const isWorldDatapack = top === 'world' && segments[1] === 'datapacks'
    && segments.length >= 3;
  if (!PACK_ALLOWED_TOP.has(top) && !isWorldDatapack) return null;
  if (top === 'mods' && ext !== '.jar') return null;
  if ((top === 'resourcepacks' || top === 'datapacks' || isWorldDatapack) && ext !== '.zip') {
    return null;
  }
  return path;
}

/** Bughunt14: server.properties overrides are common in real packs, so
 *  instead of blocking the file, strip allocation/secret/identity keys
 *  (online-mode, rcon, ports, bind address, world folder, forced pack)
 *  before staging. Everything else (motd, difficulty...) passes. */
const PACK_PROPERTIES_STRIP = new Set([
  'online-mode', 'server-port', 'server-ip', 'query.port', 'enable-query',
  'enable-rcon', 'rcon.port', 'rcon.password', 'broadcast-rcon-to-ops',
  'level-name', 'resource-pack', 'resource-pack-sha1', 'resource-pack-id',
  'resource-pack-prompt', 'require-resource-pack', 'enable-command-block',
  'function-permission-level', 'op-permission-level',
  /* Security round5: trust/identity keys a third-party pack must not
     flip on the buyer's server — whitelist enforcement, proxy/secure
     -profile checks, server transfers, console broadcast to ops and
     the initially-enabled datapack set (command execution surface).
     Ordinary gameplay settings (gamemode, difficulty, view distance)
     stay pack-settable. */
  'white-list', 'enforce-whitelist', 'broadcast-console-to-ops',
  'prevent-proxy-connections', 'enforce-secure-profile',
  'accepts-transfers', 'initial-enabled-packs', 'initial-disabled-packs',
]);
export function sanitizePackServerProperties(bytes: Uint8Array): Uint8Array {
  /* Security round5: strip by decoded Java-properties key. The old
     literal text scan let `online\u002dmode=false`,
     `rcon\.password=…` and continuation-split keys through, which
     Java reads as the dangerous key — defeating Bughunt14. */
  const text = new TextDecoder().decode(bytes);
  const kept = stripJavaPropertyKeys(text,
    (key) => PACK_PROPERTIES_STRIP.has(key) || key.startsWith('management-server-'));
  return new TextEncoder().encode(kept);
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
  /** Non-spec zip entries that were NOT applied (L3: surfaced, never
   *  silent — a capitalised `Overrides/` layout installs index-only). */
  ignoredEntries: number;
  ignoredEntryPaths: string[];
  clientOverrideFiles: number;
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
      `Modpack cần Minecraft ${packMc}, server đang chạy ${profile.mcVersion} nên không cài được. Panel chưa có nút tự đổi phiên bản — hãy chọn pack đúng phiên bản server, đặt gói đúng phiên bản, hoặc gửi yêu cầu hỗ trợ và chờ xác nhận.`, 409);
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
      `Modpack cần loader ${packLoader}${loaderVersion ? ` ${loaderVersion}` : ''}, server đang chạy ${profile.loader} nên không cài được. Panel chưa có nút tự đổi loader — hãy chọn pack đúng loader server, đặt gói đúng loader, hoặc gửi yêu cầu hỗ trợ và chờ xác nhận.`, 409);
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
  let clientOverrideFiles = 0;
  const ignoredEntryPaths: string[] = [];
  for (const entry of entries) {
    if (entry.isDir || entry.name === 'modrinth.index.json') continue;
    if (entry.name.startsWith('overrides/') || entry.name.startsWith('server-overrides/')) continue;
    if (entry.name.startsWith('client-overrides/')) {
      clientOverrideFiles++; // correct to skip on a server, but counted
      continue;
    }
    ignoredEntries++;
    if (ignoredEntryPaths.length < 5) ignoredEntryPaths.push(entry.name.slice(0, 100));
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
    ignoredEntryPaths,
    clientOverrideFiles,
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

export interface ModpackInstallResult {
  modpack: InstalledModpack;
  updated: boolean;
  replacedProjectName: string | null;
  stats: {
    downloadedFiles: number; overrideFiles: number;
    skippedClientFiles: number; quarantinedMods: number;
    removedOldFiles: number; totalBytes: number;
    unlinkedAddons: number;
    ignoredEntries: number; ignoredEntryPaths: string[];
    clientOverrideFiles: number;
  };
  prevSnapshotPath: string | null;
  prevSnapshotFiles: string[];
  warning: string | null;
}

/**
 * H1 (bughunt9): managed-disk budget for a pack install. Peak usage
 * during staging/commit is plan bytes (staging, then live) + the
 * retained prev snapshot (everything replaced/quarantined/removed)
 * + the previous snapshot generation (kept until post-commit
 * cleanup) + untouched single addons. Replaced pack files are
 * credited: they move into the snapshot, they are not counted twice
 * as live + snapshot. Steady state after cleanup drops the old
 * snapshot generation.
 */
export function modpackDiskBudget(input: {
  diskBytes: number | null;
  planBytes: number;
  snapshotBytes: number;
  oldSnapshotBytes: number;
  untouchedAddonBytes: number;
}): { peakBytes: number; steadyBytes: number; ok: boolean } {
  const steadyBytes = input.planBytes + input.snapshotBytes
    + input.untouchedAddonBytes;
  const peakBytes = steadyBytes + input.oldSnapshotBytes;
  return {
    peakBytes,
    steadyBytes,
    ok: input.diskBytes === null || peakBytes <= input.diskBytes,
  };
}
const fmtMb = (bytes: number) => `${Math.max(1, Math.round(bytes / (1024 * 1024)))}MB`;

/** Bounded-parallel map: first failure stops new work, in-flight
 *  items settle (journal rollback handles whatever already moved). */
async function runBounded<T>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  let failure: unknown = null;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length && !failure) {
      const index = cursor++;
      try {
        await fn(items[index], index);
      } catch (error) {
        failure ??= error;
      }
    }
  });
  await Promise.all(workers);
  if (failure) throw failure;
}

type TargetExistence =
  | { kind: 'file'; size: number | null }
  | { kind: 'dir' }
  | { kind: 'absent' };

/**
 * M1 (bughunt9): existence preflight for every path the commit will
 * touch, from one listing per distinct parent dir. A listing failure
 * (other than a genuinely absent directory, 404) or a truncated
 * listing aborts BEFORE anything moves — unknown existence must
 * never read as "file does not exist" (the old moveToPrev fail-open
 * silently skipped quarantine/removed-old moves). A target occupied
 * by a directory is a clear error, not a snapshot tree.
 */
async function preflightTargets(
  ctx: InstallerContext,
  targets: string[],
): Promise<Map<string, TargetExistence>> {
  const byDir = new Map<string, string[]>();
  for (const target of targets) {
    const dir = parentDir(target);
    const list = byDir.get(dir) ?? [];
    list.push(target);
    byDir.set(dir, list);
  }
  const result = new Map<string, TargetExistence>();
  await runBounded([...byDir.entries()], 6, async ([dir, dirTargets]) => {
    let listing: FileListing | null = null;
    try {
      listing = await fileOps.listFiles(ctx, dir);
    } catch (error) {
      if ((error as { status?: unknown })?.status === 404) {
        for (const target of dirTargets) result.set(target.toLowerCase(), { kind: 'absent' });
        return;
      }
      if (error instanceof InstallerError) throw error;
      fail('upstream',
        `Không liệt kê được thư mục ${dir || '(gốc)'}/ trên node để kiểm tra file cũ; chưa thay đổi gì.`,
        502, { path: dir || '.' });
    }
    if (listing!.truncated) {
      fail('upstream',
        `Thư mục ${dir || '(gốc)'}/ có quá nhiều file để cài modpack an toàn; dọn bớt file rồi thử lại.`,
        502, { path: dir || '.' });
    }
    const files = new Map(listing!.entries.map((e) => [e.name.toLowerCase(), e]));
    const dirs = new Set(listing!.directories.map((d) => d.toLowerCase()));
    for (const target of dirTargets) {
      const name = baseName(target).toLowerCase();
      if (dirs.has(name)) result.set(target.toLowerCase(), { kind: 'dir' });
      else if (files.has(name)) {
        result.set(target.toLowerCase(), { kind: 'file', size: files.get(name)!.size });
      } else result.set(target.toLowerCase(), { kind: 'absent' });
    }
  });
  return result;
}

async function installModpackLocked(
  ctxIn: InstallerContext,
  input: {
    projectId: string; versionId: string;
    projectName?: string; projectSlug?: string; actorId: number;
  },
  lockInfo: InstallLockInfo,
  packBeforeQueue: InstalledModpack | null,
  progress: OpProgressHandle,
): Promise<ModpackInstallResult> {
  const ctx = refreshOperableContext(ctxIn);
  ensureAddonTables();
  /* M3 (bughunt9): a retry that queued behind the original install
     (proxy timeout) must not reinstall the same pack and destroy
     the original pre-pack snapshot generation. A fresh (unqueued)
     reinstall of the same version still runs as a repair path. */
  const existingAtAcquire = getInstalledModpack(ctx.serviceId);
  if (lockInfo.queued && existingAtAcquire
    && existingAtAcquire.project_id === input.projectId
    && existingAtAcquire.version_id === input.versionId
    && !(packBeforeQueue
      && packBeforeQueue.project_id === input.projectId
      && packBeforeQueue.version_id === input.versionId)) {
    let prevFiles: string[] = [];
    try {
      const parsed = JSON.parse(existingAtAcquire.prev_snapshot_files) as unknown;
      if (Array.isArray(parsed)) prevFiles = parsed.filter((f) => typeof f === 'string');
    } catch { /* snapshot list is display-only here */ }
    return {
      modpack: existingAtAcquire,
      updated: true,
      replacedProjectName: null,
      stats: {
        downloadedFiles: 0, overrideFiles: 0, skippedClientFiles: 0,
        quarantinedMods: 0, removedOldFiles: 0,
        totalBytes: existingAtAcquire.total_bytes, unlinkedAddons: 0,
        ignoredEntries: 0, ignoredEntryPaths: [], clientOverrideFiles: 0,
      },
      prevSnapshotPath: existingAtAcquire.prev_snapshot_path,
      prevSnapshotFiles: prevFiles,
      warning: 'Modpack này vừa được cài xong bởi lượt trước (có thể do timeout rồi thử lại); '
        + 'không cài lại để giữ nguyên bản chụp dự phòng trước khi cài.',
    };
  }
  const releasePackMemory = await acquirePackMemory(MRPACK_MAX_BYTES);
  try {
    return await installModpackBody(ctx, input, progress);
  } finally {
    releasePackMemory();
  }
}

async function installModpackBody(
  ctx: InstallerContext,
  input: {
    projectId: string; versionId: string;
    projectName?: string; projectSlug?: string; actorId: number;
  },
  progress: OpProgressHandle,
): Promise<ModpackInstallResult> {
  const profile = ctx.profile!;
  if (!profile.modpack) {
    fail('incompatible',
      'Modpack .mrpack chỉ cài được trên server Modded (Fabric/Forge/NeoForge).', 409);
  }
  validateProjectId(input.projectId);
  if (!MODRINTH_ID_RE.test(input.versionId)) fail('invalid', 'Mã phiên bản không hợp lệ.');
  /* L5: artwork runs parallel to the pack download and is only
     awaited (capped) at pin time, never blocking the install. */
  const artworkPending = fetchModrinthArtwork(input.projectId);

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
  /* H1: pre-flight before downloading the pack body — a pack file
     alone larger than the whole disk allowance can never fit once
     staging duplicates it. The full plan budget runs after parsing,
     before any index file is downloaded. */
  if (ctx.diskBytes && size > ctx.diskBytes) {
    fail('disk-limit',
      `File modpack (${fmtMb(size)}) đã lớn hơn dung lượng đĩa của gói (${fmtMb(ctx.diskBytes)}); `
      + 'nâng cấp gói đĩa hoặc chọn pack nhỏ hơn.', 409);
  }
  const startedAt = Date.now(); // real clock: deadlines, not DB timestamps
  const deadlineAt = startedAt + MRPACK_DEADLINE_MS;
  /* H2: staging-write/commit/cleanup phases have their own deadline
     (the 15-minute cap only bounded downloads before). */
  const phaseDeadlineAt = startedAt + (deps.phaseDeadlineMs ?? 30 * 60_000);
  progress.update({ phase: 'pack-download', bytesTotal: size, bytesDone: undefined });
  const packBytes = await fetchUpstreamBytes(
    str(file.url), MODRINTH_DOWNLOAD_HOSTS, 'Modrinth', MRPACK_MAX_BYTES, deadlineAt,
    { lane: 'pack' });
  if (packBytes.byteLength !== size
    || createHash('sha512').update(packBytes).digest('hex') !== sha512) {
    fail('hash-mismatch', 'File .mrpack tải về không khớp sha512/kích thước trên Modrinth; chưa ghi vào server.', 502);
  }
  const plan = parseMrpack(packBytes, profile);
  const planTotalBytes = plan.files.reduce((sum, f) => sum + f.size, 0);
  progress.update({
    phase: 'pack-files', filesDone: 0, filesTotal: plan.files.length,
    bytesDone: 0, bytesTotal: planTotalBytes,
  });

  ensureAddonTables();
  const db = database();
  const existing = getInstalledModpack(ctx.serviceId);
  const existingFiles = existing ? listModpackFiles(ctx.serviceId) : [];
  const planKeys = new Set(plan.files.map((f) => f.path.toLowerCase()));

  // Existing mods must be listable before anything moves: jars outside
  // the pack get quarantined, and guessing here would corrupt the set.
  await fileOps.ensureDir(ctx, 'mods').catch((error) => {
    if (error instanceof InstallerError) throw error;
    return undefined;
  });
  let existingMods: AddonFileEntry[];
  let modDirectories: string[];
  try {
    const listing = await fileOps.listFiles(ctx, 'mods');
    /* M2 parity: a truncated listing would quarantine-guess. */
    if (listing.truncated) {
      fail('upstream', 'Thư mục mods/ có quá nhiều file để cài modpack an toàn; dọn bớt file rồi thử lại.', 502);
    }
    existingMods = listing.entries;
    modDirectories = listing.directories;
  } catch (error) {
    if (error instanceof InstallerError) throw error;
    fail('upstream', 'Không đọc được thư mục mods/ trên node; chưa thay đổi gì.', 502);
  }
  const jarDir = modDirectories!.find((d) => d.toLowerCase().endsWith('.jar'));
  if (jarDir) {
    fail('upstream',
      `Thư mục mods/ chứa thư mục tên ${jarDir} (trông như file .jar); đổi tên/xoá thư mục đó rồi cài lại.`,
      502, { path: `mods/${jarDir}` });
  }
  const quarantined = existingMods!
    .filter((e) => e.name.toLowerCase().endsWith('.jar')
      && !planKeys.has(`mods/${e.name}`.toLowerCase()))
    .map((e) => `mods/${e.name}`);
  const removedOld = existingFiles
    .map((f) => f.rel_path)
    .filter((path) => !planKeys.has(path.toLowerCase())
      && !quarantined.some((q) => q.toLowerCase() === path.toLowerCase()));

  /* M1: existence + size preflight for every touched path, before
     staging downloads start. Directory-occupied targets abort here. */
  const touchedTargets = [...new Set([
    ...quarantined, ...removedOld, ...plan.files.map((f) => f.path),
  ])];
  const existence = await preflightTargets(ctx, touchedTargets);
  for (const target of touchedTargets) {
    if (existence.get(target.toLowerCase())?.kind === 'dir') {
      fail('upstream',
        `Đường dẫn ${target} đang là một thư mục trên server; đổi tên/xoá thư mục đó rồi cài lại.`,
        502, { path: target });
    }
  }

  /* H1: full disk budget before downloading index files. Snapshot
     estimate = on-disk sizes of everything that will move into the
     prev snapshot (manifest size as fallback); old snapshot
     generation is estimated by the current pack size. */
  const manifestSizes = new Map(existingFiles.map((f) => [f.rel_path.toLowerCase(), f.size_bytes]));
  let snapshotBytes = 0;
  for (const target of touchedTargets) {
    const found = existence.get(target.toLowerCase());
    if (found?.kind === 'file') {
      snapshotBytes += found.size ?? manifestSizes.get(target.toLowerCase()) ?? 0;
    }
  }
  const touchedKeys = new Set(touchedTargets.map((t) => t.toLowerCase()));
  const addonRowsAll = db.query<{ id: string; target_dir: string; file_name: string; size_bytes: number }, [string]>(
    'SELECT id, target_dir, file_name, size_bytes FROM service_addons WHERE service_id = ?',
  ).all(ctx.serviceId);
  const untouchedAddonBytes = addonRowsAll
    .filter((row) => !touchedKeys.has(`${row.target_dir}/${row.file_name}`.toLowerCase()))
    .reduce((sum, row) => sum + row.size_bytes, 0);
  const budget = modpackDiskBudget({
    diskBytes: ctx.diskBytes,
    planBytes: planTotalBytes,
    snapshotBytes,
    oldSnapshotBytes: existing?.prev_snapshot_path ? existing.total_bytes : 0,
    untouchedAddonBytes,
  });
  if (!budget.ok) {
    fail('disk-limit',
      `Modpack cần khoảng ${fmtMb(budget.peakBytes)} đĩa lúc cài `
      + `(pack ${fmtMb(planTotalBytes)} + bản chụp dự phòng file cũ ${fmtMb(snapshotBytes)}`
      + `${existing?.prev_snapshot_path ? ' + bản chụp thế hệ trước' : ''}), `
      + `vượt dung lượng đĩa của gói (${fmtMb(ctx.diskBytes!)}). `
      + 'Nâng cấp gói đĩa, gỡ pack/mod cũ hoặc chọn pack nhỏ hơn; chưa tải file nào của pack.', 409);
  }

  const rand = randomUUID().replace(/-/g, '').slice(0, 8);
  const stagingDir = `.mica-modpack-staging-${rand}`;
  const prevDir = `.mica-modpack-prev-${rand}`;
  /* Promise-cached mkdir: parallel workers must await the same
     in-flight mkdir, not race past a boolean flag (H2). */
  const ensuredDirs = new Map<string, Promise<void>>();
  const ensureParent = (path: string): Promise<void> => {
    const dir = parentDir(path);
    if (!dir) return Promise.resolve();
    let pending = ensuredDirs.get(dir);
    if (!pending) {
      pending = fileOps.ensureDir(ctx, dir);
      ensuredDirs.set(dir, pending);
    }
    return pending;
  };
  /* H2: one recursive delete for the whole staging tree (both
     drivers delete directories recursively) instead of one node
     round-trip per staged file. */
  const cleanupStaging = async () => {
    await fileOps.deleteFile(ctx, stagingDir).catch(() => undefined);
  };
  const assertPhaseDeadline = (phase: string) => {
    if (Date.now() > phaseDeadlineAt) {
      throw new InstallerError('busy',
        `Cài modpack quá thời gian cho phép ở bước ${phase}; đã dừng và hoàn tác về trạng thái cũ.`, 504);
    }
  };

  /* Stage: download/extract + verify everything before touching the
   * live folders. Workers are bounded and pack downloads use the
   * pack lane (at most half the global slots, M2). */
  const fileSha256 = new Map<string, string>();
  let stagedFiles = 0;
  let stagedBytes = 0;
  let downloadedFiles = 0;
  let overrideFiles = 0;
  try {
    await runBounded(plan.files, 3, async (planFile) => {
      assertPhaseDeadline('tải file vào vùng đệm');
      let bytes: Uint8Array;
      if (planFile.origin === 'index') {
        let lastError: unknown = null;
        let got: Uint8Array | null = null;
        for (const url of planFile.downloads!) {
          try {
            const candidate = await fetchUpstreamBytes(
              url, MRPACK_DOWNLOAD_HOSTS, 'Modrinth', ARTIFACT_MAX_BYTES, deadlineAt,
              { lane: 'pack' });
            if (candidate.byteLength !== planFile.size
              || createHash('sha512').update(candidate).digest('hex') !== planFile.sha512) {
              lastError = new InstallerError('hash-mismatch',
                `File ${planFile.path} tải về không khớp sha512 trong modpack; chưa ghi vào server.`,
                502, { path: planFile.path });
              continue;
            }
            got = candidate;
            break;
          } catch (error) {
            /* Slot-busy is retried inside fetchUpstreamBytes; a busy
               error here means the pack deadline is spent — trying
               the next mirror would only re-queue (M2). */
            if (error instanceof InstallerError && error.code === 'busy') throw error;
            lastError = error;
          }
        }
        if (!got) throw lastError ?? new InstallerError('upstream', `Không tải được ${planFile.path}.`, 502, { path: planFile.path });
        bytes = got;
        downloadedFiles++;
      } else {
        bytes = extractZipEntry(packBytes, planFile.entry!, ARTIFACT_MAX_BYTES);
        if (planFile.path === 'server.properties') {
          bytes = sanitizePackServerProperties(bytes);
        }
        overrideFiles++;
      }
      /* Round8 nested archive: datapack/resourcepack entries inside
         a modpack get the same inner-zip validation before staging. */
      if (isNestedPackPath(planFile.path)) {
        const problem = validateNestedZipBytes(bytes);
        if (problem) {
          throw new InstallerError('invalid-pack',
            `Datapack/resourcepack ${planFile.path} trong modpack không an toàn: ${problem}; chưa ghi vào server.`,
            422, { path: planFile.path });
        }
      }
      fileSha256.set(planFile.path, createHash('sha256').update(bytes).digest('hex'));
      await ensureParent(`${stagingDir}/${planFile.path}`);
      await fileOps.writeFile(ctx, `${stagingDir}/${planFile.path}`, bytes);
      stagedFiles += 1;
      stagedBytes += planFile.size;
      progress.update({ filesDone: stagedFiles, bytesDone: stagedBytes });
    });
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

  /* Commit (H2): journal every move so a failure can roll back.
   * Phase A moves overwritten/quarantined/removed files into the
   * prev snapshot, phase B renames staged files into place. Moves
   * within a phase touch distinct targets, so they run bounded-
   * parallel; journal entries are preallocated in deterministic
   * order and rollback reverses whatever actually moved. */
  const journal: PackJournalEntry[] = [
    ...[...quarantined, ...removedOld].map((target) => ({
      target, prevPath: null, appliedNew: false,
    })),
    ...plan.files.map((f) => ({ target: f.path, prevPath: null, appliedNew: false })),
  ];
  const rollback = async (): Promise<string[]> => {
    const problems: string[] = [];
    await runBounded([...journal].reverse(), 6, async (entry) => {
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
    }).catch(() => undefined);
    return problems;
  };

  progress.update({
    phase: 'pack-snapshot', filesDone: undefined, filesTotal: undefined,
    bytesDone: undefined, bytesTotal: undefined,
  });
  try {
    assertPhaseDeadline('áp file lên server');
    await runBounded(journal, 6, async (entry) => {
      assertPhaseDeadline('áp file lên server');
      const found = existence.get(entry.target.toLowerCase());
      if (found?.kind !== 'file') return; // absent at preflight
      const prevPath = `${prevDir}/${entry.target}`;
      await ensureParent(prevPath);
      await fileOps.renameFile(ctx, entry.target, prevPath);
      entry.prevPath = prevPath;
    });
    const planEntries = journal.slice(quarantined.length + removedOld.length);
    progress.update({ phase: 'pack-apply' });
    await runBounded(planEntries, 6, async (entry) => {
      assertPhaseDeadline('áp file lên server');
      await ensureParent(entry.target);
      await fileOps.renameFile(ctx, `${stagingDir}/${entry.target}`, entry.target);
      entry.appliedNew = true;
    });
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
  progress.update({ phase: 'pack-commit' });
  const artwork = await artworkWithinBudget(artworkPending);
  const now = nowMs();
  const label = (input.projectName ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ')
    .trim().slice(0, 120);
  const slugLabel = (input.projectSlug ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  const packId = existing?.id ?? randomUUID();
  let unlinkedAddons = 0;
  try {
    const run = db.transaction(() => {
      db.query(`INSERT INTO service_modpacks
        (id, service_id, source, project_id, project_slug, project_name,
         version_id, version_name, version_published_at, pack_file_name,
         pack_sha256, mc_version, loader, loader_version, file_count,
         total_bytes, prev_snapshot_path, prev_snapshot_files,
         installed_by, installed_at, updated_at, icon_url, color, artwork_checked_at)
        VALUES (?, ?, 'modrinth', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          updated_at = excluded.updated_at,
          icon_url = CASE WHEN ? THEN excluded.icon_url
            ELSE COALESCE(excluded.icon_url, service_modpacks.icon_url) END,
          color = CASE WHEN ? THEN excluded.color
            ELSE COALESCE(excluded.color, service_modpacks.color) END,
          artwork_checked_at = CASE WHEN ? THEN excluded.artwork_checked_at
            ELSE NULL END`)
        .run(packId, ctx.serviceId, input.projectId, slugLabel || artwork.slug,
          label || artwork.title || plan.packName || input.projectId,
          input.versionId, parsedVersion!.versionName,
          parsedVersion!.publishedAt ? Date.parse(parsedVersion!.publishedAt) || null : null,
          parsedVersion!.fileName,
          createHash('sha256').update(packBytes).digest('hex'),
          profile.mcVersion, profile.loader, plan.loaderVersion,
          plan.files.length, planTotalBytes,
          prevSnapshotFiles.length ? prevDir : null,
          JSON.stringify(prevSnapshotFiles),
          input.actorId, existing?.installed_at ?? now, now,
          artwork.iconUrl, artwork.color, artwork.ok ? now : null,
          artwork.ok ? 1 : 0, artwork.ok ? 1 : 0, artwork.ok ? 1 : 0);
      db.query('DELETE FROM service_modpack_files WHERE service_id = ?')
        .run(ctx.serviceId);
      const insertFile = db.query(`INSERT INTO service_modpack_files
        (modpack_id, service_id, rel_path, origin, sha256, size_bytes)
        VALUES (?, ?, ?, ?, ?, ?)`);
      for (const planFile of plan.files) {
        insertFile.run(packId, ctx.serviceId, planFile.path, planFile.origin,
          fileSha256.get(planFile.path) ?? '', planFile.size);
      }
      // Single-file addon records whose file the pack overwrote,
      // quarantined or removed as old-pack files no longer describe
      // disk state; unlink them (M5: removedOld included).
      for (const row of addonRowsAll) {
        if (touchedKeys.has(`${row.target_dir}/${row.file_name}`.toLowerCase())) {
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
  // One snapshot generation: drop the previous install's prev tree
  // with a single recursive delete (H2), not one call per file.
  const warnings: string[] = [];
  if (existing?.prev_snapshot_path
    && /^\.mica-modpack-prev-[a-z0-9]{8}$/.test(existing.prev_snapshot_path)
    && existing.prev_snapshot_path !== prevDir) {
    try {
      await fileOps.deleteFile(ctx, existing.prev_snapshot_path);
    } catch {
      /* Already gone (manual cleanup) is fine; only warn when the
         tree is still there. */
      const root = await fileOps.listFiles(ctx, '').catch(() => null);
      if (root?.directories.includes(existing.prev_snapshot_path)) {
        warnings.push(`Chưa dọn được bản chụp dự phòng cũ ${existing.prev_snapshot_path}/; xoá tay trong mục Tệp nếu muốn.`);
      }
    }
  }
  /* L9: loader version is recorded, not pinned — say so at install
     time, not only in docs, so a boot crash has a panel hint. */
  if (plan.loaderVersion) {
    warnings.push(`Pack khai báo ${profile.loader} ${plan.loaderVersion}; server không ghim đúng phiên bản loader này `
      + '(egg tự cài loader tương thích). Nếu server không khởi động được sau khi cài, kiểm tra phiên bản loader trước.');
  }
  if (plan.ignoredEntries > 0) {
    warnings.push(`Pack có ${plan.ignoredEntries} file ngoài chuẩn .mrpack không được áp lên server`
      + `${plan.ignoredEntryPaths.length ? ` (vd ${plan.ignoredEntryPaths[0]})` : ''}; `
      + 'config của pack có thể thiếu nếu pack đóng gói sai thư mục overrides/.');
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
      totalBytes: planTotalBytes,
      unlinkedAddons,
      ignoredEntries: plan.ignoredEntries,
      ignoredEntryPaths: plan.ignoredEntryPaths,
      clientOverrideFiles: plan.clientOverrideFiles,
    },
    prevSnapshotPath: prevSnapshotFiles.length ? prevDir : null,
    prevSnapshotFiles,
    warning: warnings.length ? warnings.join(' ') : null,
  };
}

export interface ModpackRemoveResult {
  removed: InstalledModpack;
  deletedFiles: number;
  missingFiles: number;
  /** Manifest files whose on-disk size differs from the pin (user
   *  edited/updated them after install) — kept, never deleted (M4). */
  keptModifiedFiles: string[];
  /** Prev-snapshot files restored to their original paths (M4). */
  restoredFiles: number;
  unrestoredSnapshotFiles: string[];
  /** Snapshot tree retained only when some file could not be
   *  restored (target occupied); null when fully restored/cleaned. */
  prevSnapshotPath: string | null;
  warning: string | null;
}

async function removeModpackLocked(
  ctxIn: InstallerContext,
  expected: { packId: string | null; versionId: string | null },
  progress: OpProgressHandle,
): Promise<ModpackRemoveResult> {
  const ctx = refreshOperableContext(ctxIn);
  ensureAddonTables();
  const pack = getInstalledModpack(ctx.serviceId);
  if (!pack) fail('not-found', 'Server chưa cài modpack nào qua trình cài đặt.', 404);
  /* M3 (bughunt9): stale-intent check — a remove confirmed against
     pack v1 that queued behind a v2 install must not delete v2. */
  if (expected.packId !== pack!.id
    || (expected.versionId && expected.versionId !== pack!.version_id)) {
    fail('busy',
      'Modpack trên server đã thay đổi kể từ lúc bạn xác nhận gỡ; tải lại trang, kiểm tra đúng pack rồi gỡ lại.', 409);
  }
  const files = listModpackFiles(ctx.serviceId);

  /* M4: classify before deleting anything. Size is compared to the
     manifest pin (a full sha256 re-read would pull up to 64MB/file
     through the editor-capped file API); a size mismatch means the
     user edited/updated the file after install — keep it. Listing
     failure aborts the whole remove (fail closed). */
  const existence = files.length
    ? await preflightTargets(ctx, files.map((f) => f.rel_path))
    : new Map<string, TargetExistence>();
  const toDelete: ModpackFileRecord[] = [];
  const keptModifiedFiles: string[] = [];
  let missingFiles = 0;
  for (const file of files) {
    const found = existence.get(file.rel_path.toLowerCase());
    if (!found || found.kind === 'absent') missingFiles++;
    else if (found.kind === 'dir' || found.size === null
      || found.size !== file.size_bytes) keptModifiedFiles.push(file.rel_path);
    else toDelete.push(file);
  }

  let deletedFiles = 0;
  const failed: ModpackFileRecord[] = [];
  progress.update({
    phase: 'removing', label: pack!.project_name,
    filesDone: 0, filesTotal: toDelete.length,
  });
  await runBounded(toDelete, 6, async (file) => {
    try {
      await fileOps.deleteFile(ctx, file.rel_path);
      deletedFiles++;
      progress.update({ filesDone: deletedFiles });
    } catch {
      failed.push(file);
    }
  }).catch(() => undefined);

  const db = database();
  if (failed.length) {
    // Keep the record with only the files that could not be deleted,
    // so a retry finishes the job instead of orphaning them. Kept
    // modified files leave the manifest (user-owned now).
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

  /* L5: re-check operable before the restore phase; if the service
     was suspended mid-delete, keep the pack row (empty manifest) so
     a retry after reactivation restores the snapshot. */
  try {
    refreshOperableContext(ctx);
  } catch (error) {
    db.query('DELETE FROM service_modpack_files WHERE modpack_id = ?').run(pack!.id);
    throw error;
  }

  /* M4: restore the prev snapshot (quarantined mods + overwritten
     configs return to their original paths) instead of orphaning
     it. Files whose target is occupied again (kept modified file,
     user recreated it) stay in the snapshot tree, which is then
     retained and reported — never silently leaked. */
  const warnings: string[] = [];
  let restoredFiles = 0;
  const unrestoredSnapshotFiles: string[] = [];
  let retainedSnapshotPath: string | null = null;
  const snapshotPath = pack!.prev_snapshot_path;
  if (snapshotPath && /^\.mica-modpack-prev-[a-z0-9]{8}$/.test(snapshotPath)) {
    let prevFiles: string[] = [];
    try {
      const parsed = JSON.parse(pack!.prev_snapshot_files) as unknown;
      if (Array.isArray(parsed)) {
        /* Snapshot contents were moved by us from live paths, so the
           pack-path allowlist is the wrong filter here (a quarantined
           dot-jar like mods/.hidden.jar must still restore). Only
           traversal/shape safety applies. */
        prevFiles = parsed.filter((f): f is string =>
          typeof f === 'string' && f.length >= 3 && f.length <= 240
          && !f.includes('\\') && !f.includes(':')
          && !f.startsWith('/') && !f.endsWith('/')
          && f.split('/').every((seg) => seg && seg !== '.' && seg !== '..'
            && !seg.startsWith('.mica')));
      }
    } catch { /* corrupt list: tree retained below via unrestored check */ }
    const ensured = new Map<string, Promise<void>>();
    const ensureParent = (path: string): Promise<void> => {
      const dir = parentDir(path);
      if (!dir) return Promise.resolve();
      let pending = ensured.get(dir);
      if (!pending) {
        pending = fileOps.ensureDir(ctx, dir);
        ensured.set(dir, pending);
      }
      return pending;
    };
    await runBounded(prevFiles, 6, async (rel) => {
      try {
        await ensureParent(rel);
        await fileOps.renameFile(ctx, `${snapshotPath}/${rel}`, rel);
        restoredFiles++;
      } catch {
        /* Distinguish "target occupied" (keep snapshot copy) from
           "snapshot file already gone" (nothing to restore). */
        const target = await preflightTargets(ctx, [rel]).catch(() => null);
        if (target?.get(rel.toLowerCase())?.kind === 'file'
          || target?.get(rel.toLowerCase())?.kind === 'dir') {
          unrestoredSnapshotFiles.push(rel);
        }
      }
    }).catch(() => undefined);
    if (unrestoredSnapshotFiles.length) {
      retainedSnapshotPath = snapshotPath;
      warnings.push(`${unrestoredSnapshotFiles.length} file trong bản chụp dự phòng chưa khôi phục được `
        + `(đích đã có file khác, vd ${unrestoredSnapshotFiles[0]}); bản chụp vẫn giữ ở ${snapshotPath}/ — khôi phục/xoá tay trong mục Tệp.`);
    } else {
      await fileOps.deleteFile(ctx, snapshotPath).catch(() => undefined);
    }
  }
  if (keptModifiedFiles.length) {
    warnings.push(`${keptModifiedFiles.length} file của pack đã bị sửa sau khi cài nên được giữ lại `
      + `(vd ${keptModifiedFiles[0]}); xoá tay trong mục Tệp nếu không cần.`);
  }

  db.query('DELETE FROM service_modpack_files WHERE modpack_id = ?').run(pack!.id);
  db.query('DELETE FROM service_modpacks WHERE id = ? AND service_id = ?')
    .run(pack!.id, ctx.serviceId);
  return {
    removed: pack!,
    deletedFiles,
    missingFiles,
    keptModifiedFiles,
    restoredFiles,
    unrestoredSnapshotFiles,
    prevSnapshotPath: retainedSnapshotPath,
    warning: warnings.length ? warnings.join(' ') : null,
  };
}

export async function checkModpackUpdate(
  ctxIn: InstallerContext,
): Promise<AddonUpdateInfo | null> {
  /* L2 (bughunt9): gate like install (operable, fresh context) —
     the parallel API fetch must not run upstream work for a
     suspended service, and this function must not rely on the
     caller having checked. */
  const ctx = refreshOperableContext(ctxIn);
  const profile = ctx.profile!;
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
    /* L2: "newer" needs both publish dates, same as single addons —
       a missing date must not turn a downgrade into an "update". */
    const newer = Boolean(latest)
      && latest!.versionId !== pack.version_id
      && pack.version_published_at !== null
      && latestAt !== null && Number.isFinite(latestAt)
      && latestAt > pack.version_published_at;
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
 * staging/journal moves and corrupt the manifest. Intent is captured
 * BEFORE queueing so stale queued ops can be recognised (M3). */
export function installModpack(
  ctx: InstallerContext,
  input: Parameters<typeof installModpackBody>[1],
): Promise<ModpackInstallResult> {
  ensureAddonTables();
  const packBeforeQueue = getInstalledModpack(ctx.serviceId);
  return withServiceInstallLock(ctx.serviceId, (info) =>
    withOpProgress(ctx.serviceId, {
      kind: 'modpack', phase: 'resolving',
      label: (input.projectName ?? '').trim().slice(0, 120) || undefined,
    }, (progress) =>
      installModpackLocked(ctx, input, info, packBeforeQueue, progress)));
}
export function removeModpack(
  ctx: InstallerContext,
  input: { expectedPackId?: string; expectedVersionId?: string } = {},
): Promise<ModpackRemoveResult> {
  ensureAddonTables();
  const current = getInstalledModpack(ctx.serviceId);
  const expected = {
    packId: input.expectedPackId ?? current?.id ?? null,
    versionId: input.expectedVersionId ?? current?.version_id ?? null,
  };
  return withServiceInstallLock(ctx.serviceId, () =>
    withOpProgress(ctx.serviceId, { kind: 'modpack', phase: 'removing' },
      (progress) => removeModpackLocked(ctx, expected, progress)));
}
