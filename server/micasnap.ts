import { randomUUID } from 'node:crypto';
import {
  createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync,
  statSync, statfsSync, utimesSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { database } from './accounts';
import {
  getInfraNodeWithToken, isValidServiceId, terminateExpiredDownloadWindowServices,
  type InfraNode,
} from './shop';
import { isPayByPlayService, noteExternalPower } from './shop/sleep';
import { loadGameEggs } from './games-catalog';
import { isVersionIdentityKey, resolvedProvisionEnv } from './version-profile';
import { codeEggById } from './code-hosting';
import type { MicaEgg } from './mica-egg';
import { looksSecretEnvKey, looksSecretValue } from './secret-detect';
import {
  buildAgentEggProvision, createAgentBackupArchive, getAgentServerStatus,
  restoreAgentBackupArchive, runAgentPower, sendAgentConsoleCommand,
  type RestoreArchiveOptions,
} from './mica-agent';
import {
  backupConfig, createServiceBackup, eggBackupPaths, fileReadableStream,
  parseDiskBytes, pruneBackupsAfterRestore, resolveBackupDownload, sha256File,
  rollbackRestorePaths,
  type ServiceBackup,
} from './service-backups';
import {
  getInstalledModpack, getInstallerContext, installAddon, installModpack,
  isServiceInstallBusy, listInstalledAddons, listModpackFiles,
  type InstalledAddon, type InstallerContext,
} from './modpack-installer';
import { withOpProgress, type OpProgressHandle } from './op-progress';
import {
  acquireRestoreLock, isRestoreInProgress, releaseRestoreLock,
  RESTORE_IN_PROGRESS_MESSAGE,
} from './service-locks';
import { recordHeartbeat, recordHeartbeatError } from './heartbeat';
import { recordSchedulerRun } from './metrics';
import { createLogger } from './logger';
import {
  DEFAULT_SNAP_CAPS, SnapError, buildSnapFile, extractSnapPayload,
  filterTarGz, isAddonJarPath, isForbiddenPayloadPath, isSecretSnapPath,
  isSessionLockPath, isSnapAllocationVariable, isSparkTmpPath,
  normalizeSnapServerProperties, snapTrustWarnings,
  parseSnapFile, type SnapArtifact, type SnapCaps, type SnapManifest,
  type SnapTrustWarning,
} from './micasnap-format';

export { SnapError } from './micasnap-format';
import {
  PANEL_DISK_RESERVE_BYTES, UploadBudgetError, panelFreeBytes,
  reserveUploadBytes,
} from './upload-budget';
export type { SnapManifest } from './micasnap-format';

const log = createLogger({ component: 'micasnap' });

/**
 * .micasnap portable snapshot service wiring (docs/micasnap.md).
 *
 * Export reuses the agent backup archive (egg backupPaths + known
 * Minecraft config files), filters secrets/jars/managed addon binaries
 * out of the payload at the panel, and records Modrinth artifacts in
 * the manifest. Import validates the whole file first, takes the same
 * pre-restore safety backup as backup restore, writes the payload via
 * the agent restore API, then re-downloads artifacts/modpack through
 * the existing installer (hash-verified); any failure after the write
 * rolls back to the safety backup. Suspended/expired services can
 * export during the 7-day download window; the scheduler terminates
 * expiry-suspended services past the window via shop lifecycle.
 */

export interface SnapConfig {
  maxBytes: number;
  windowDays: number;
  deleteAfterWindow: boolean;
  tmpDir: string;
  /** How long a queued re-rent import waits for provisioning. */
  pendingTtlMs: number;
  /** Global cap on queued+running pending bytes (0 = off). Per-account
   *  caps alone let many accounts fill the panel disk together. */
  pendingMaxBytes: number;
  /** Refuse to retain a queued file when free panel disk is below
   *  this reserve (same idea as the backup disk guard). */
  pendingMinFreeBytes: number;
}

const envInt = (name: string, fallback: number, min: number, max: number) => {
  const raw = Number(process.env[name] ?? Number.NaN);
  return Number.isFinite(raw) ? Math.min(max, Math.max(min, Math.trunc(raw))) : fallback;
};

export function snapConfig(): SnapConfig {
  return {
    maxBytes: envInt('MICAHOST_SNAP_MAX_BYTES', DEFAULT_SNAP_CAPS.maxFileBytes,
      1024 * 1024, 64 * 1024 ** 3),
    windowDays: envInt('MICAHOST_SNAP_WINDOW_DAYS', 7, 1, 90),
    deleteAfterWindow: process.env.MICAHOST_SNAP_WINDOW_DELETE !== '0',
    tmpDir: resolve(process.env.MICAHOST_SNAP_TMP_DIR?.trim()
      || join(backupConfig().dir, 'snap-tmp')),
    pendingTtlMs: envInt('MICAHOST_SNAP_PENDING_TTL_HOURS', 72, 1, 720) * 3_600_000,
    pendingMaxBytes: envInt('MICAHOST_SNAP_PENDING_MAX_BYTES', 0, 0,
      1024 * 1024 ** 3),
    pendingMinFreeBytes: envInt('MICAHOST_SNAP_PENDING_MIN_FREE_BYTES',
      1024 ** 3, 0, 1024 * 1024 ** 3),
  };
}

function capsFor(cfg: SnapConfig, disk: string, panelType?: string): SnapCaps {
  const diskBytes = parseDiskBytes(disk);
  return {
    ...DEFAULT_SNAP_CAPS,
    maxFileBytes: cfg.maxBytes,
    /* Bughunt8: no 4 GiB floor for code tiers (Free disk is 512MB). */
    maxTotalBytes: panelType === 'code' && diskBytes > 0
      ? Math.min(200 * 1024 ** 3, diskBytes)
      : Math.min(200 * 1024 ** 3, Math.max(4 * 1024 ** 3, diskBytes || 0)),
  };
}

/* ------------------------------------------------------------------ */
/* Service context                                                     */
/* ------------------------------------------------------------------ */

interface SnapCtx {
  id: string;
  account_id: number;
  status: string;
  status_note: string | null;
  suspended_at: number | null;
  panel_type: string;
  product_name: string;
  disk: string;
  expires_at: number;
  docker_container_id: string | null;
  infra_node_id: string | null;
  provision_config: string | null;
}

function serviceCtx(serviceId: string): SnapCtx | null {
  if (!isValidServiceId(serviceId)) return null;
  return database().query<SnapCtx, [string]>(`
    SELECT s.id, s.account_id, s.status, s.status_note, s.panel_type,
      s.product_name, s.disk, s.expires_at, s.docker_container_id,
      s.infra_node_id, cp.provision_config,
      (SELECT MAX(e.created_at) FROM service_events e
        WHERE e.service_id = s.id AND e.to_status = 'suspended'
          AND e.note LIKE '%Tự động tạm ngưng do quá hạn gia hạn') AS suspended_at
    FROM services s
    JOIN orders o ON o.id = s.order_id
    LEFT JOIN catalog_products cp ON cp.id = o.product_id
    WHERE s.id = ?`).get(serviceId) ?? null;
}

function eggForCtx(ctx: SnapCtx): { egg: MicaEgg | null; eggId: string | null } {
  const { eggId } = eggBackupPaths(ctx);
  if (!eggId) return { egg: null, eggId: null };
  const egg = loadGameEggs().find((e) => e.id === eggId)
    ?? codeEggById(eggId) ?? null;
  return { egg, eggId };
}

/** Minecraft root config files that ride along with the egg backup
 *  paths (paper-global.yml / velocity.toml stay out: proxy secrets).
 *  Round8: banned-ips.json / usercache.json stay OUT of new exports —
 *  they carry third-party player IP addresses and name/UUID history,
 *  and the handover flow explicitly encourages giving the file to
 *  someone else. Legacy snaps that already contain them still import
 *  (see assertManifestCompatible). */
export const SNAP_MINECRAFT_CONFIG_PATHS = [
  'server.properties', 'bukkit.yml', 'spigot.yml', 'ops.json',
  'whitelist.json', 'banned-players.json', 'config',
];
const SNAP_LEGACY_IMPORT_PATHS = ['banned-ips.json', 'usercache.json'];
const SNAP_PLAYER_PII_BASENAMES = new Set(SNAP_LEGACY_IMPORT_PATHS);

export function snapshotPaths(ctx: SnapCtx): {
  eggId: string | null; category: string | null; paths: string[];
} {
  const { eggId, category, paths } = eggBackupPaths(ctx);
  const out = [...paths];
  if (category === 'minecraft') {
    for (const extra of SNAP_MINECRAFT_CONFIG_PATHS) {
      if (!out.includes(extra)) out.push(extra);
    }
  }
  return { eggId, category, paths: out };
}

interface Support {
  supported: boolean;
  reason: 'ok' | 'not-game' | 'unlinked' | 'node-missing' | 'node-disabled'
    | 'not-agent' | 'no-egg-paths';
  node: InfraNode | null;
  eggId: string | null;
  category: string | null;
  paths: string[];
}

function supportInfo(ctx: SnapCtx): Support {
  const { eggId, category, paths } = snapshotPaths(ctx);
  const base = { node: null, eggId, category, paths };
  if (ctx.panel_type !== 'game' && ctx.panel_type !== 'code') {
    return { ...base, supported: false, reason: 'not-game' };
  }
  if (!ctx.docker_container_id || !ctx.infra_node_id) {
    return { ...base, supported: false, reason: 'unlinked' };
  }
  const node = getInfraNodeWithToken(ctx.infra_node_id);
  if (!node) return { ...base, supported: false, reason: 'node-missing' };
  if (!node.enabled) return { ...base, node, supported: false, reason: 'node-disabled' };
  if (node.driver !== 'mica-agent') return { ...base, node, supported: false, reason: 'not-agent' };
  if (!paths.length) return { ...base, node, supported: false, reason: 'no-egg-paths' };
  return { ...base, node, supported: true, reason: 'ok' };
}

const expired = (ctx: SnapCtx, now: number) =>
  ctx.expires_at <= now && !isPayByPlayService(ctx.id);
const operable = (ctx: SnapCtx, now: number) =>
  ctx.status === 'active' && !expired(ctx, now);

/** Re-rent import may be uploaded while the freshly ordered service is
 *  still provisioning (service rows only exist after payment, so this
 *  never creates a free service) or once it is active. The egg must be
 *  known from the product config so the manifest can be pre-checked
 *  before a node/container exists. */
function queueableCtx(ctx: SnapCtx, now: number): boolean {
  if (ctx.panel_type !== 'game' && ctx.panel_type !== 'code') return false;
  if (!snapshotPaths(ctx).paths.length) return false;
  if (['pending', 'provisioning'].includes(ctx.status)) {
    return !expired(ctx, now);
  }
  return operable(ctx, now);
}

function assertQueueable(ctx: SnapCtx, now: number) {
  if (ctx.panel_type !== 'game' && ctx.panel_type !== 'code') {
    throw new SnapError('unsupported',
      'Bản chụp .micasnap chỉ nhập vào server game/code.', 409);
  }
  if (!snapshotPaths(ctx).paths.length) {
    throw new SnapError('unsupported',
      'Gói dịch vụ này chưa khai báo egg/đường dẫn sao lưu nên chưa nhập được bản chụp. Liên hệ hỗ trợ để kiểm tra gói.', 409);
  }
  if (ctx.status === 'failed') {
    throw new SnapError('inactive',
      'Server cấp phát chưa thành công nên chưa nhập được bản chụp. Liên hệ hỗ trợ để cấp phát lại, rồi tải file lên.', 423);
  }
  if (!queueableCtx(ctx, now)) {
    throw new SnapError('inactive',
      'Chỉ nhập bản chụp khi dịch vụ đang cấp phát hoặc đang hoạt động và chưa hết hạn. Gia hạn trước nếu đã hết hạn.', 423);
  }
}

/** Manifest vs target service: same egg, declared paths inside the
 *  egg backup paths, and the same Minecraft version + loader /
 *  identity variables. Runs identically at preview, queue and
 *  import time; the egg/profile come from the product config, so it
 *  works before provisioning assigns a node. */
function assertManifestCompatible(
  ctx: SnapCtx, manifest: SnapManifest, now: number,
) {
  const { eggId, paths } = snapshotPaths(ctx);
  if (manifest.egg.id !== eggId) {
    throw new SnapError('egg-mismatch',
      `Bản chụp thuộc egg ${manifest.egg.id}, server này dùng egg ${eggId ?? 'khác'}. Chỉ nhập vào server cùng loại — hãy đặt gói cùng egg với bản chụp.`, 409);
  }
  /* Round8: legacy snaps exported before banned-ips/usercache were
     dropped from new exports must still import into the owner's own
     service — allow the paths on import only. */
  const allowedPaths = new Set([...paths, ...SNAP_LEGACY_IMPORT_PATHS]);
  for (const path of manifest.paths) {
    if (!allowedPaths.has(path)) {
      throw new SnapError('invalid',
        `Bản chụp chứa đường dẫn ${path.slice(0, 80)} không thuộc egg của server này.`, 400);
    }
  }
  for (const file of manifest.files) {
    const inside = manifest.paths.some(
      (path) => file.path === path || file.path.startsWith(`${path}/`));
    if (!inside) {
      throw new SnapError('invalid',
        `Bản chụp chứa tệp ngoài các đường dẫn đã khai báo: ${file.path.slice(0, 80)}`, 400);
    }
  }
  // Bughunt48: the version/loader check runs even without artifacts.
  // A world-only snap from another version restored onto the old jar
  // (downgrade damage) and its variables flipped the env overrides,
  // silently switching the profile for the next recreate.
  const profile = getInstallerContext(ctx.id, now)?.profile;
  if (manifest.game || manifest.artifacts.length || manifest.modpack) {
    if (!profile || !manifest.game
      || profile.mcVersion !== manifest.game.version
      || profile.loader !== manifest.game.loader) {
      throw new SnapError('egg-mismatch',
        `Phiên bản Minecraft/loader của server không khớp bản chụp (${manifest.game ? `${manifest.game.version}/${manifest.game.loader}` : 'không rõ'}; server này ${profile ? `${profile.mcVersion}/${profile.loader}` : 'không rõ'}) nên không nhập được. Panel chưa có nút tự đổi phiên bản/loader — hãy đặt gói đúng phiên bản/loader trong bản chụp, hoặc gửi yêu cầu hỗ trợ và chờ xác nhận trước khi trả tiền.`, 409);
    }
  }
  // Identity variables in the manifest must match the target too
  // (Terraria MODE, jarfile…): they are provisioned identity, not
  // portable config, and import never applies them (below).
  const { egg } = eggForCtx(ctx);
  const targetEnv = resolvedEnv(ctx, egg);
  for (const [key, value] of Object.entries(manifest.variables)) {
    if (isVersionIdentityKey(key) && targetEnv[key] !== undefined
      && targetEnv[key].trim().toLowerCase() !== value.trim().toLowerCase()) {
      throw new SnapError('egg-mismatch',
        `Bản chụp dùng ${key}=${value}, server này đang cấp ${key}=${targetEnv[key]} nên không nhập được. Panel chưa có nút tự đổi phiên bản/loader — hãy đặt gói đúng phiên bản/loader trong bản chụp, hoặc gửi yêu cầu hỗ trợ và chờ xác nhận trước khi trả tiền.`, 409);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Download window                                                     */
/* ------------------------------------------------------------------ */

export interface SnapshotWindow {
  /** active = paid/running; download = expired/suspended inside the
   *  window; closed = past deadline; none = not a monthly service. */
  state: 'active' | 'download' | 'closed' | 'none';
  deadline: number | null;
  daysLeft: number | null;
  windowDays: number;
}

export function snapshotWindow(
  ctx: Pick<SnapCtx, 'id' | 'status' | 'expires_at' | 'panel_type'>
    & { suspended_at?: number | null },
  now = Date.now(),
  cfg = snapConfig(),
): SnapshotWindow {
  const base = { windowDays: cfg.windowDays };
  if ((ctx.panel_type !== 'game' && ctx.panel_type !== 'code')
    || isPayByPlayService(ctx.id)
    || !['active', 'suspended'].includes(ctx.status)) {
    return { ...base, state: 'none', deadline: null, daysLeft: null };
  }
  const windowMs = cfg.windowDays * 86_400_000;
  // Bughunt40: a suspension that only landed after expiry+window
  // (suspend grace longer than the window) starts the window at
  // that suspension; otherwise the deadline is expiry+window.
  const deadline = ctx.suspended_at && ctx.suspended_at > ctx.expires_at + windowMs
    ? ctx.suspended_at + windowMs
    : ctx.expires_at + windowMs;
  // Bughunt40: still active (inside suspend grace, or the sweep is
  // behind) means export stays open — closing it at expiry+window
  // while the service runs only traps the owner's data.
  if (ctx.status === 'active') {
    return { ...base, state: 'active', deadline, daysLeft: null };
  }
  if (now < deadline) {
    return {
      ...base, state: 'download', deadline,
      daysLeft: Math.max(0, Math.ceil((deadline - now) / 86_400_000)),
    };
  }
  return { ...base, state: 'closed', deadline, daysLeft: 0 };
}

export interface SnapshotStatus {
  supported: boolean;
  reason: Support['reason'];
  eggId: string | null;
  paths: string[];
  canExport: boolean;
  canImport: boolean;
  /** Upload accepted now: imports immediately when ready, otherwise
   *  queues until provisioning finishes (re-rent flow). */
  canQueueImport: boolean;
  serviceStatus: string;
  pendingImport: PendingSnapshotImport | null;
  window: SnapshotWindow;
  maxBytes: number;
}

export function getSnapshotStatus(serviceId: string, now = Date.now()): SnapshotStatus | null {
  const ctx = serviceCtx(serviceId);
  if (!ctx) return null;
  const cfg = snapConfig();
  const support = supportInfo(ctx);
  const window = snapshotWindow(ctx, now, cfg);
  return {
    supported: support.supported,
    reason: support.reason,
    eggId: support.eggId,
    paths: support.paths,
    canExport: support.supported
      && ['active', 'suspended'].includes(ctx.status)
      && window.state !== 'closed',
    canImport: support.supported && operable(ctx, now),
    canQueueImport: queueableCtx(ctx, now),
    serviceStatus: ctx.status,
    pendingImport: getPendingSnapshotImport(serviceId, now),
    window,
    maxBytes: cfg.maxBytes,
  };
}

/* ------------------------------------------------------------------ */
/* Variables (non-secret only)                                         */
/* ------------------------------------------------------------------ */

/* Hunt61 + round8: shared secret detector (secret-detect.ts) —
   WEBHOOK_URL / DATABASE_URL / DB_PASS passed the old name test, so
   a Discord webhook and a postgres://user:pass@ URL rode the snap.
   Account-identity variables (STEAM_USERNAME, *_EMAIL, *_LOGIN) are
   the owner's login identity, not portable server config. */
const IDENTITY_KEY_RE = /(^|_)(USERNAME|USER|EMAIL|LOGIN|ACCOUNT)(_|$)/i;
const SHELL_META_RE = /[;&|`$<>\n\r\\'"]/;

function resolvedEnv(ctx: SnapCtx, egg: MicaEgg | null): Record<string, string> {
  // Bughunt48: shared resolver with provisioning precedence (cfg.env
  // beats legacy environmentJson); this used to resolve in reverse.
  let cfg: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(ctx.provision_config ?? '{}') as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      cfg = parsed as Record<string, unknown>;
    }
  } catch { /* malformed product config: egg defaults only */ }
  let overrideRows: Array<{ key: string; value: string }> = [];
  try {
    const db = database();
    const hasOverrides = db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'service_env_overrides'",
    ).get();
    if (hasOverrides) {
      overrideRows = db.query<{ key: string; value: string }, [string]>(
        'SELECT key, value FROM service_env_overrides WHERE service_id = ?',
      ).all(ctx.id);
    }
  } catch { /* overrides best-effort */ }
  const env = resolvedProvisionEnv(
    {
      eggId: egg?.id ?? (typeof cfg.eggId === 'string' ? cfg.eggId : null),
      env: typeof cfg.env === 'string' ? cfg.env : undefined,
      environmentJson: typeof cfg.environmentJson === 'string' ? cfg.environmentJson : undefined,
    },
    overrideRows.map((row) => [row.key, row.value] as const),
  );
  // Code/tool eggs are not in the game catalog: keep their defaults.
  for (const variable of egg?.variables ?? []) {
    if (/^[A-Z][A-Z0-9_]*$/.test(variable.envVariable)
      && env[variable.envVariable] === undefined) {
      env[variable.envVariable] = variable.defaultValue;
    }
  }
  return env;
}

/** Egg variables safe to carry in a portable file. Code/tool eggs keep
 *  their bot tokens in the masked env store, never here: only
 *  userViewable egg variables with non-secret names/values pass. */
export function snapshotVariables(
  ctx: SnapCtx, egg: MicaEgg | null,
): Record<string, string> {
  if (!egg) return {};
  const env = resolvedEnv(ctx, egg);
  const out: Record<string, string> = {};
  for (const variable of egg.variables) {
    const key = variable.envVariable;
    /* Hunt61: the secret RULE excludes too, not only secret-looking
       names — a secret variable with an innocuous name still stays out. */
    if (!variable.userViewable || looksSecretEnvKey(key) || IDENTITY_KEY_RE.test(key)
      || variable.rules.split('|').map((r) => r.trim()).includes('secret')
      || isSnapAllocationVariable(key) || isVersionIdentityKey(key)) continue;
    const value = env[key];
    if (typeof value !== 'string' || value.length > 512
      || SHELL_META_RE.test(value) || /[\0-\x1f\x7f]/.test(value)
      || looksSecretValue(value)
      || /^\s*--?[A-Za-z]/.test(value)) continue;
    out[key] = value;
  }
  return out;
}

function gameInfo(ctx: SnapCtx): SnapManifest['game'] {
  const profile = getInstallerContext(ctx.id)?.profile;
  return profile ? { version: profile.mcVersion, loader: profile.loader } : null;
}

/**
 * The target service's primary container port, derived exactly the
 * way provisioning derives it (egg port specs, *_PORT env overrides,
 * admin cfg.port) so an imported server.properties listens where the
 * target's published port points. Null when it cannot be derived —
 * import then strips server-port instead of carrying the old one.
 */
function targetPrimaryPort(ctx: SnapCtx): number | null {
  try {
    const { egg } = eggForCtx(ctx);
    if (!egg) return null;
    let cfg: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(ctx.provision_config ?? '{}') as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        cfg = parsed as Record<string, unknown>;
      }
    } catch { /* malformed product config: egg defaults only */ }
    const cfgPort = Number(cfg.port);
    const provision = buildAgentEggProvision({
      fullEgg: egg,
      fallback: {
        id: `micahost-${ctx.panel_type}`, name: ctx.product_name,
        image: 'x', startup: '',
      },
      image: 'x',
      env: resolvedEnv(ctx, egg),
      exposedPort: Number.isInteger(cfgPort) && cfgPort >= 1 && cfgPort <= 65535
        ? cfgPort : undefined,
    });
    const port = provision.ports[0]?.containerPort;
    return port && port >= 1 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Dependencies (injectable for tests, same pattern as backups)        */
/* ------------------------------------------------------------------ */

export interface SnapDeps {
  archive: (node: InfraNode, containerId: string, paths: string[]) => Promise<{
    stream: ReadableStream<Uint8Array>; included: string[]; skipped: string[]; entries: number;
  }>;
  restore: (node: InfraNode, containerId: string, paths: string[],
    archive: ReadableStream<Uint8Array>, maxBytes?: number,
    options?: RestoreArchiveOptions) => Promise<{ files: number; dirs: number; bytes: number }>;
  inspectRunning: (node: InfraNode, containerId: string) => Promise<boolean>;
  power: (node: InfraNode, containerId: string, action: 'start' | 'stop') => Promise<void>;
  consoleCommand: (node: InfraNode, containerId: string, command: string) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  safetyBackup: (serviceId: string, accountId: number, paths: string[]) => Promise<ServiceBackup>;
  installAddon: (ctx: InstallerContext, artifact: SnapArtifact, actorId: number)
    => Promise<{ addon: InstalledAddon }>;
  installModpack: (ctx: InstallerContext, pack: NonNullable<SnapManifest['modpack']>, actorId: number)
    => Promise<unknown>;
}

const defaultDeps: SnapDeps = {
  archive: createAgentBackupArchive,
  restore: restoreAgentBackupArchive,
  inspectRunning: async (node, containerId) =>
    (await getAgentServerStatus(node, containerId)).running,
  power: (node, containerId, action) => runAgentPower(node, containerId, action),
  consoleCommand: sendAgentConsoleCommand,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  safetyBackup: (serviceId, accountId, paths) => createServiceBackup(
    serviceId, 'pre-restore',
    { accountId, bypassLimits: true, fromRestore: true, pathsOverride: paths }),
  installAddon: (ctx, artifact, actorId) => installAddon(ctx, {
    source: 'modrinth', kind: artifact.kind,
    projectId: artifact.projectId, versionId: artifact.versionId,
    projectName: artifact.projectName || undefined,
    projectSlug: artifact.projectSlug || undefined,
    overwrite: true, actorId,
  }),
  installModpack: (ctx, pack, actorId) => installModpack(ctx, {
    projectId: pack.projectId, versionId: pack.versionId,
    projectName: pack.projectName || undefined,
    projectSlug: pack.projectSlug || undefined,
    actorId,
  }),
};

function recordSnapEvent(ctx: SnapCtx, note: string, now: number) {
  try {
    database().query(`INSERT INTO service_events
      (service_id, actor_account_id, event_type, from_status, to_status, note, created_at)
      VALUES (?, NULL, 'status', ?, ?, ?, ?)`)
      .run(ctx.id, ctx.status, ctx.status, note.slice(0, 400), now);
  } catch { /* events are best-effort */ }
}

function tmpPath(cfg: SnapConfig, suffix: string): string {
  mkdirSync(cfg.tmpDir, { recursive: true, mode: 0o700 });
  return join(cfg.tmpDir, `${randomUUID()}${suffix}`);
}

export async function streamToFile(
  stream: ReadableStream<Uint8Array>,
  filePath: string,
  maxBytes: number,
  onBytes?: (bytes: number) => void,
): Promise<number> {
  const out = createWriteStream(filePath, { flags: 'wx', mode: 0o600 });
  /* Đợt 23: error handler attached immediately — ENOSPC mid-export
     used to emit an unhandled 'error' (handler only attached at
     end-of-stream), crashing/hanging instead of rejecting. A
     pending drain/read rejects with the stream error. */
  let streamError: Error | null = null;
  let rejectPending: ((error: Error) => void) | null = null;
  out.on('error', (error) => {
    streamError = error;
    rejectPending?.(error);
    rejectPending = null;
  });
  let size = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      if (streamError) throw streamError;
      const { done, value } = await new Promise<{ done: boolean; value?: Uint8Array }>(
        (resolveRead, rejectRead) => {
          rejectPending = rejectRead;
          reader.read().then(
            (result) => { rejectPending = null; resolveRead(result); },
            (error) => { rejectPending = null; rejectRead(error); },
          );
        });
      if (done) break;
      size += value!.length;
      onBytes?.(size);
      if (size > maxBytes) {
        throw new SnapError('too-large',
          'Dữ liệu server vượt quá giới hạn xuất .micasnap.', 413);
      }
      if (streamError) throw streamError;
      if (!out.write(value!)) {
        await new Promise<void>((resolveDrain, rejectDrain) => {
          rejectPending = rejectDrain;
          out.once('drain', () => { rejectPending = null; resolveDrain(); });
        });
      }
    }
    await new Promise<void>((resolveEnd, rejectEnd) => {
      if (streamError) { rejectEnd(streamError); return; }
      rejectPending = rejectEnd;
      out.end(() => { rejectPending = null; resolveEnd(); });
    });
    return size;
  } catch (error) {
    await reader.cancel().catch(() => {});
    out.destroy();
    rmSync(filePath, { force: true });
    throw error;
  }
}

/** Stream a built snapshot to the client, deleting the temp file when
 *  the stream ends or the client disconnects. */
export function streamSnapshotFile(filePath: string): ReadableStream<Uint8Array> {
  const inner = fileReadableStream(filePath);
  const reader = inner.getReader();
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    rmSync(filePath, { force: true });
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) { cleanup(); controller.close(); return; }
        controller.enqueue(value);
      } catch (error) {
        cleanup();
        controller.error(error);
      }
    },
    async cancel() {
      await reader.cancel().catch(() => {});
      cleanup();
    },
  });
}

const inFlight = new Set<string>();

function assertOwner(ctx: SnapCtx, accountId: number | undefined) {
  if (accountId !== undefined && accountId !== ctx.account_id) {
    throw new SnapError('forbidden', 'Bản chụp thuộc về tài khoản khác.', 403);
  }
}

function assertSupported(ctx: SnapCtx): Support & { node: InfraNode } {
  const support = supportInfo(ctx);
  if (!support.supported || !support.node || !ctx.docker_container_id) {
    throw new SnapError('unsupported',
      'Bản chụp .micasnap cần server trên node Mica Agent với egg có đường dẫn sao lưu.', 409);
  }
  return support as Support & { node: InfraNode };
}

/* ------------------------------------------------------------------ */
/* Export                                                              */
/* ------------------------------------------------------------------ */

export interface ExportResult {
  filePath: string;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  manifest: SnapManifest;
}

export async function exportSnapshot(
  serviceId: string,
  options: { accountId?: number; now?: number; deps?: SnapDeps } = {},
): Promise<ExportResult> {
  return withOpProgress(serviceId,
    { kind: 'snap-export', phase: 'snap-archive' },
    (progress) => exportSnapshotInner(serviceId, options, progress),
    { deferUntilUpdate: true });
}

async function exportSnapshotInner(
  serviceId: string,
  options: { accountId?: number; now?: number; deps?: SnapDeps },
  progress: OpProgressHandle,
): Promise<ExportResult> {
  const now = options.now ?? Date.now();
  const deps = options.deps ?? defaultDeps;
  const cfg = snapConfig();
  const ctx = serviceCtx(serviceId);
  if (!ctx) throw new SnapError('not-found', 'Không tìm thấy dịch vụ.', 404);
  assertOwner(ctx, options.accountId);
  if (!['active', 'suspended'].includes(ctx.status)) {
    throw new SnapError('inactive',
      'Chỉ xuất được bản chụp khi dịch vụ đang hoạt động hoặc tạm ngưng.', 423);
  }
  const window = snapshotWindow(ctx, now, cfg);
  if (window.state === 'closed') {
    throw new SnapError('inactive',
      `Đã hết ${cfg.windowDays} ngày tải bản chụp kể từ ngày hết hạn.`, 423);
  }
  const support = assertSupported(ctx);
  if (isRestoreInProgress(serviceId)) {
    throw new SnapError('conflict', RESTORE_IN_PROGRESS_MESSAGE, 409);
  }
  if (isServiceInstallBusy(serviceId)) {
    throw new SnapError('conflict',
      'Đang cài/gỡ plugin/mod trên server này, chờ xong rồi xuất bản chụp.', 409);
  }
  if (inFlight.has(serviceId)) {
    throw new SnapError('conflict', 'Đang có một lượt xuất/nhập bản chụp chạy cho server này.', 409);
  }
  inFlight.add(serviceId);
  const rawPath = tmpPath(cfg, '.raw.tar.gz');
  const payloadPath = tmpPath(cfg, '.payload.tar.gz');
  const snapPath = tmpPath(cfg, '.micasnap');
  try {
    if (support.category === 'minecraft') {
      progress.update({ phase: 'snap-flush' });
      const running = await deps.inspectRunning(support.node, ctx.docker_container_id!)
        .catch(() => false);
      if (running) {
        await deps.consoleCommand(support.node, ctx.docker_container_id!, 'save-all flush')
          .catch(() => {});
        await deps.sleep(2_000);
      }
    }
    progress.update({ phase: 'snap-archive', bytesDone: 0 });
    const archive = await deps.archive(
      support.node, ctx.docker_container_id!, support.paths);
    await streamToFile(archive.stream, rawPath, cfg.maxBytes,
      (bytes) => progress.update({ bytesDone: bytes }));

    /* Managed binaries never ride in the payload: addons + modpack
       files are re-downloaded from Modrinth on import. */
    const addons = listInstalledAddons(serviceId);
    const managedPaths = new Set<string>();
    const artifacts: SnapArtifact[] = [];
    const unmanagedJars: string[] = [];
    for (const addon of addons) {
      managedPaths.add(`${addon.target_dir}/${addon.file_name}`);
      if (addon.source === 'modrinth') {
        artifacts.push({
          source: 'modrinth', kind: addon.kind,
          projectId: addon.project_id, projectSlug: addon.project_slug,
          projectName: addon.project_name, versionId: addon.version_id,
          versionName: addon.version_name, fileName: addon.file_name,
          targetDir: addon.target_dir, sha256: addon.sha256,
          sha512: null, sizeBytes: addon.size_bytes,
        });
      } else {
        unmanagedJars.push(addon.file_name);
      }
    }
    const pack = getInstalledModpack(serviceId);
    if (pack) {
      for (const file of listModpackFiles(serviceId)) {
        managedPaths.add(file.rel_path);
      }
    }

    progress.update({ phase: 'snap-pack', bytesDone: undefined });
    let secretFiles = 0;
    const filtered = await filterTarGz(rawPath, payloadPath, ({ path, type }) => {
      /* Round8: player IP/name history never rides a handover file,
         even when an egg backup path sweeps the server root. */
      if (type === 'file'
        && SNAP_PLAYER_PII_BASENAMES.has((path.split('/').pop() ?? '').toLowerCase())) {
        return false;
      }
      if (isSecretSnapPath(path)) {
        if (type === 'file') secretFiles += 1;
        return false;
      }
      if (managedPaths.has(path)) return false;
      /* Spark profiler scratch is live-process temp data, not server
         data worth carrying to another allocation. */
      if (isSparkTmpPath(path)) return false;
      if ((type === 'file' || isSessionLockPath(path))
        && isForbiddenPayloadPath(path)) {
        if (isAddonJarPath(path)) {
          const name = path.split('/').pop()!;
          if (!unmanagedJars.includes(name)) unmanagedJars.push(name);
        }
        return false;
      }
      return true;
    }, capsFor(cfg, ctx.disk, ctx.panel_type), {
      /* The portable file carries no allocation: server-port & co.
         are stripped here and re-derived for the target on import. */
      rewriteConfigText: (path, text) =>
        normalizeSnapServerProperties(path, text, null),
    });
    if (!filtered.entries.some((e) => e.type === 'file')) {
      throw new SnapError('failed',
        'Server chưa có dữ liệu nào trong các đường dẫn sao lưu để xuất.', 409);
    }
    const includedPaths = support.paths.filter((p) =>
      filtered.entries.some((e) => e.path === p || e.path.startsWith(`${p}/`)));
    const { egg } = eggForCtx(ctx);
    const built = await buildSnapFile(payloadPath, {
      format: 'micasnap',
      version: 1,
      createdAt: new Date(now).toISOString(),
      egg: { id: support.eggId ?? 'unknown', category: support.category },
      game: gameInfo(ctx),
      variables: snapshotVariables(ctx, egg),
      paths: support.paths,
      includedPaths,
      worldIncluded: includedPaths.some((p) =>
        /(^|\/)(world|world_nether|world_the_end|save|saves|savegames?)(\/|$)/i.test(p)),
      files: filtered.entries.map(({ mtimeMs: _mtime, ...entry }) => entry),
      artifacts,
      modpack: pack ? {
        source: 'modrinth', projectId: pack.project_id,
        projectSlug: pack.project_slug, projectName: pack.project_name,
        versionId: pack.version_id, versionName: pack.version_name,
      } : null,
      excluded: {
        secretFiles, redactedFiles: filtered.redactedFiles,
        unmanagedJars: unmanagedJars.slice(0, 200),
      },
      payload: {
        codec: 'tar+gzip',
        entries: filtered.entries.length,
        totalBytes: filtered.totalBytes,
      },
      service: { panelType: ctx.panel_type, productName: ctx.product_name },
    }, snapPath, capsFor(cfg, ctx.disk, ctx.panel_type));

    const stamp = new Date(now).toISOString().replace(/[:.]/g, '-').slice(0, 19);
    recordSnapEvent(ctx,
      `Đã xuất bản chụp .micasnap (${built.sizeBytes} bytes, ${filtered.entries.length} mục, sha256 ${built.sha256.slice(0, 12)}…)`,
      now);
    log.info('snap.exported', {
      serviceId, sizeBytes: built.sizeBytes, entries: filtered.entries.length,
    });
    return {
      filePath: snapPath,
      /* Round8: eggId can fall back to raw provision config; keep the
         download filename header-safe regardless of its content. */
      fileName: `micahost-${(support.eggId ?? 'server')
        .replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 64) || 'server'}-${stamp}.micasnap`,
      sizeBytes: built.sizeBytes,
      sha256: built.sha256,
      manifest: built.manifest,
    };
  } catch (error) {
    rmSync(snapPath, { force: true });
    if (error instanceof SnapError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    log.error('snap.export_failed', { serviceId, message });
    throw new SnapError('failed', 'Xuất bản chụp thất bại. Dữ liệu không đổi; thử lại sau hoặc liên hệ hỗ trợ.', 502);
  } finally {
    rmSync(rawPath, { force: true });
    rmSync(payloadPath, { force: true });
    inFlight.delete(serviceId);
  }
}

/* ------------------------------------------------------------------ */
/* Import                                                              */
/* ------------------------------------------------------------------ */

export interface ImportResult {
  files: number;
  artifactsInstalled: number;
  modpackInstalled: boolean;
  variablesApplied: string[];
  preImportBackupId: string;
  wasRunning: boolean;
  manifest: SnapManifest;
}

export async function importSnapshot(
  serviceId: string,
  snapPath: string,
  options: {
    accountId?: number; actorId?: number; now?: number; deps?: SnapDeps;
    /** Bind the import to the exact bytes previewed/queued: a file
     *  swapped on disk between preview/queue and import is rejected
     *  before any write instead of importing a different snapshot. */
    expectedSha256?: string;
  } = {},
): Promise<ImportResult> {
  return withOpProgress(serviceId,
    { kind: 'snap-import', phase: 'snap-verify' },
    (progress) => importSnapshotInner(serviceId, snapPath, options, progress));
}

async function importSnapshotInner(
  serviceId: string,
  snapPath: string,
  options: {
    accountId?: number; actorId?: number; now?: number; deps?: SnapDeps;
    expectedSha256?: string;
  },
  progress: OpProgressHandle,
): Promise<ImportResult> {
  const now = options.now ?? Date.now();
  const deps = options.deps ?? defaultDeps;
  const cfg = snapConfig();
  let ctx = serviceCtx(serviceId);
  if (!ctx) throw new SnapError('not-found', 'Không tìm thấy dịch vụ.', 404);
  assertOwner(ctx, options.accountId);
  if (!operable(ctx, now)) {
    throw new SnapError('inactive',
      'Chỉ nhập bản chụp khi dịch vụ đang hoạt động và chưa hết hạn. Gia hạn trước nếu đã hết hạn.', 423);
  }
  let support = assertSupported(ctx);
  if (inFlight.has(serviceId)) {
    throw new SnapError('conflict', 'Đang có một lượt xuất/nhập bản chụp chạy cho server này.', 409);
  }
  if (isServiceInstallBusy(serviceId)) {
    throw new SnapError('conflict',
      'Đang cài/gỡ plugin/mod trên server này, chờ xong rồi nhập bản chụp.', 409);
  }

  /* Hold the in-flight slot from before parsing: parsing a multi-GB
     file takes a while, and export/another import must not start in
     that window. State is re-checked after parsing, before the
     restore lock is taken, so expiry/suspension/reassignment during
     the parse aborts the import untouched. */
  inFlight.add(serviceId);
  const payloadPath = tmpPath(cfg, '.payload.tar.gz');
  const cleanedPath = tmpPath(cfg, '.cleaned.tar.gz');
  let safety: ServiceBackup | null = null;
  let wroteFiles = false;
  let restoreLocked = false;
  let oldAddons: InstalledAddon[] = [];
  let oldPack: ReturnType<typeof getInstalledModpack> = null;
  let oldPackFiles: ReturnType<typeof listModpackFiles> = [];
  let oldEnvOverrides = new Map<string, string>();
  let manifestKeys: string[] = [];
  try {
    /* Phase 1: validate everything before touching the target. */
    progress.update({ phase: 'snap-verify' });
    const parsed = await parseSnapFile(snapPath, capsFor(cfg, ctx.disk, ctx.panel_type));
    if (options.expectedSha256 && parsed.sha256 !== options.expectedSha256) {
      throw new SnapError('checksum',
        'File bản chụp không khớp với file đã kiểm tra/xếp hàng (checksum khác) nên đã hủy nhập, dữ liệu chưa bị đụng. Tải file lên lại.', 409);
    }
    const { manifest } = parsed;
    manifestKeys = Object.keys(manifest.variables);

    const fresh = serviceCtx(serviceId);
    if (!fresh) throw new SnapError('not-found', 'Không tìm thấy dịch vụ.', 404);
    assertOwner(fresh, options.accountId);
    if (!operable(fresh, options.now ?? Date.now())) {
      throw new SnapError('inactive',
        'Dịch vụ đã thay đổi trạng thái trong lúc kiểm tra file; nhập bản chụp đã hủy, dữ liệu chưa bị đụng.', 423);
    }
    const freshSupport = assertSupported(fresh);
    if (freshSupport.eggId !== support.eggId
      || fresh.docker_container_id !== ctx.docker_container_id
      || fresh.infra_node_id !== ctx.infra_node_id) {
      throw new SnapError('conflict',
        'Server đã thay đổi trong lúc kiểm tra file; nhập bản chụp đã hủy, dữ liệu chưa bị đụng.', 409);
    }
    ctx = fresh;
    support = freshSupport;
    if (isServiceInstallBusy(serviceId)) {
      throw new SnapError('conflict',
        'Đang cài/gỡ plugin/mod trên server này, chờ xong rồi nhập bản chụp.', 409);
    }

    assertManifestCompatible(ctx, manifest, now);
    const installerCtx = getInstallerContext(serviceId, now);

    if (!acquireRestoreLock(serviceId)) {
      throw new SnapError('conflict', RESTORE_IN_PROGRESS_MESSAGE, 409);
    }
    restoreLocked = true;
    oldAddons = listInstalledAddons(serviceId);
    oldPack = getInstalledModpack(serviceId);
    oldPackFiles = oldPack ? listModpackFiles(serviceId) : [];
    oldEnvOverrides = captureEnvOverrides(serviceId, manifestKeys);

    progress.update({ phase: 'snap-safety' });
    /* Safety copy covers everything the import can delete/write: the
       manifest paths UNION the target's snapshot paths (egg paths +
       Minecraft root configs). The old default archived only egg
       backup paths, so server.properties/ops.json/… the import was
       about to overwrite were outside the safety copy. */
    safety = await deps.safetyBackup(serviceId, ctx.account_id,
      [...new Set([...manifest.paths, ...manifest.includedPaths, ...support.paths])]);

    progress.update({ phase: 'snap-stop' });
    /* Inspect failure aborts before any write: treating it as
       "stopped" would bounce off the agent's running-check after
       wroteFiles is set and trigger a spurious rollback alarm. */
    const wasRunning = await deps.inspectRunning(
      support.node, ctx.docker_container_id!);
    if (wasRunning) {
      await deps.power(support.node, ctx.docker_container_id!, 'stop');
      noteExternalPower(serviceId, 'stop', now);
    }

    progress.update({ phase: 'snap-extract' });
    await extractSnapPayload(snapPath, parsed, payloadPath);
    /* Older snaps may still carry the source allocation in
       server.properties and spark profiler tmp files. Both are
       neutralized here instead of refusing the whole file: spark tmp
       is dropped, server-port is pinned to the TARGET service's
       primary container port (stripped when that cannot be derived),
       so the imported server keeps listening on the target's
       published port. Pending re-rent imports run this same path. */
    const importPort = support.category === 'minecraft'
      ? targetPrimaryPort(ctx) : null;
    const cleaned = await filterTarGz(
      payloadPath, cleanedPath,
      ({ path }) => !isSparkTmpPath(path),
      capsFor(cfg, ctx.disk, ctx.panel_type),
      {
        rewriteConfigText: (path, text) =>
          normalizeSnapServerProperties(path, text, importPort),
      });
    if (!cleaned.entries.some((e) => e.type === 'file')) {
      throw new SnapError('invalid',
        'File .micasnap không còn dữ liệu nào sau khi loại file tạm; nhập đã hủy, dữ liệu chưa bị đụng.', 422);
    }
    const maxRestoreBytes = capsFor(cfg, ctx.disk, ctx.panel_type).maxTotalBytes;
    /* Only paths actually present in the cleaned payload may be
       cleared/rewritten. manifest.paths also names paths the source
       server did not have (skipped at export, e.g. world_nether);
       passing them made the agent delete the target's live copy and
       extract nothing back. Ground truth is the cleaned entry list
       (spark-tmp filtering already applied), not manifest claims. */
    const importPaths = manifest.paths.filter((path) =>
      cleaned.entries.some((e) => e.path === path || e.path.startsWith(`${path}/`)));
    if (!importPaths.length) {
      throw new SnapError('invalid',
        'File .micasnap không còn dữ liệu nào trong các đường dẫn đã khai báo; nhập đã hủy, dữ liệu chưa bị đụng.', 422);
    }
    wroteFiles = true;
    const restored = await deps.restore(
      support.node, ctx.docker_container_id!, importPaths,
      fileReadableStream(cleanedPath), maxRestoreBytes,
      { sha256: await sha256File(cleanedPath) });

    /* Payload replaced the addon dirs; old rows no longer describe
       disk. Clear them, then re-download the manifest set. */
    const db = database();
    db.transaction(() => {
      db.query('DELETE FROM service_addons WHERE service_id = ?').run(serviceId);
      db.query('DELETE FROM service_modpacks WHERE service_id = ?').run(serviceId);
    }).immediate();

    progress.update({
      phase: 'snap-addons', filesDone: 0,
      filesTotal: manifest.artifacts.length + (manifest.modpack ? 1 : 0),
    });
    const actorId = options.actorId ?? ctx.account_id;
    let installed = 0;
    if (manifest.modpack) {
      await deps.installModpack(installerCtx!, manifest.modpack, actorId);
      const packNow = getInstalledModpack(serviceId);
      if (!packNow || packNow.project_id !== manifest.modpack.projectId
        || packNow.version_id !== manifest.modpack.versionId) {
        throw new SnapError('failed',
          'Modpack cài lại không khớp bản chụp.', 502);
      }
      installed += 1;
      progress.update({ filesDone: installed });
    }
    for (const artifact of manifest.artifacts) {
      const { addon } = await deps.installAddon(installerCtx!, artifact, actorId);
      if (addon.sha256 !== artifact.sha256
        || addon.size_bytes !== artifact.sizeBytes
        || addon.file_name.toLowerCase() !== artifact.fileName.toLowerCase()
        || (artifact.kind !== 'datapack'
          && addon.target_dir !== artifact.targetDir)) {
        throw new SnapError('checksum',
          `Plugin/mod ${artifact.projectName || artifact.projectId} tải lại không khớp bản chụp (checksum/kích thước/đường dẫn).`, 502);
      }
      installed += 1;
      progress.update({ filesDone: installed });
    }

    const variablesApplied = applySnapshotVariables(ctx, manifest);
    recordSnapEvent(ctx,
      `Đã nhập bản chụp .micasnap (${restored.files} tệp, ${manifest.artifacts.length} plugin/mod${manifest.modpack ? ' + modpack' : ''}); server đang dừng, bản an toàn trước nhập: ${safety.id.slice(0, 8)}`,
      options.now ?? Date.now());
    log.info('snap.imported', { serviceId, files: restored.files, installed });
    return {
      files: restored.files,
      artifactsInstalled: manifest.artifacts.length,
      modpackInstalled: Boolean(manifest.modpack),
      variablesApplied,
      preImportBackupId: safety.id,
      wasRunning,
      manifest,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (wroteFiles && safety) {
      /* Roll back to the pre-import safety backup: files, addon rows,
         modpack row + file records, and env overrides. */
      try {
        progress.update({ phase: 'snap-rollback' });
        const safetyFile = resolveBackupDownload(serviceId, safety.id, ctx.account_id);
        /* Rollback intentionally clears the FULL safety path set, not
           only included_paths: a path absent before the import but
           created by it must be removed again to undo the import.
           Absent-before paths go as clearPaths — the safety archive
           cannot contain them, so as restore paths they trip the
           agent coverage guard and no rollback happens at all. */
        const rollback = rollbackRestorePaths(safety, support.paths);
        await deps.restore(
          support.node, ctx.docker_container_id!,
          rollback.paths,
          fileReadableStream(safetyFile.filePath),
          capsFor(cfg, ctx.disk, ctx.panel_type).maxTotalBytes,
          { clearPaths: rollback.clearPaths,
            sha256: safety.sha256 ?? await sha256File(safetyFile.filePath) });
        const rowsRestored = restoreAddonRows(serviceId, oldAddons, oldPack, oldPackFiles);
        const envRestored = restoreEnvOverrides(serviceId, manifestKeys, oldEnvOverrides);
        if (!rowsRestored || !envRestored) {
          /* Files are back but bookkeeping is not: never report a
             clean rollback the DB does not match. */
          throw new Error('rollback bookkeeping restore failed');
        }
        log.error('snap.import_failed', { serviceId, message });
        recordSnapEvent(ctx,
          `Nhập bản chụp thất bại; đã khôi phục lại dữ liệu trước nhập từ bản an toàn ${safety.id.slice(0, 8)}`,
          options.now ?? Date.now());
        throw new SnapError('failed',
          `Nhập bản chụp thất bại. Dữ liệu trước nhập đã được khôi phục từ bản an toàn ${safety.id.slice(0, 8)}.`,
          502);
      } catch (rollbackError) {
        if (rollbackError instanceof SnapError
          && rollbackError.message.includes('đã được khôi phục')) {
          throw rollbackError;
        }
        log.error('snap.import_rollback_failed', {
          serviceId, message,
          rollbackMessage: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
        });
        recordSnapEvent(ctx,
          `Nhập bản chụp thất bại và khôi phục an toàn cũng lỗi; bản an toàn: ${safety.id.slice(0, 8)}`,
          options.now ?? Date.now());
        throw new SnapError('failed',
          `Nhập bản chụp thất bại. Khôi phục tự động không xong — dữ liệu trước nhập nằm ở bản sao lưu an toàn ${safety.id.slice(0, 8)}, hãy khôi phục bản đó trong mục Sao lưu.`,
          502);
      }
    }
    if (error instanceof SnapError) throw error;
    log.error('snap.import_failed', { serviceId, message });
    throw new SnapError('failed', 'Nhập bản chụp thất bại. Dữ liệu không đổi; thử lại sau hoặc liên hệ hỗ trợ.', 502);
  } finally {
    rmSync(payloadPath, { force: true });
    rmSync(cleanedPath, { force: true });
    inFlight.delete(serviceId);
    if (restoreLocked) {
      releaseRestoreLock(serviceId);
      // Safety-copy retention was a no-op under the lock; enforce now.
      pruneBackupsAfterRestore(serviceId);
    }
  }
}
function captureEnvOverrides(
  serviceId: string, keys: string[],
): Map<string, string> {
  const out = new Map<string, string>();
  if (!keys.length) return out;
  try {
    const db = database();
    const has = db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'service_env_overrides'",
    ).get();
    if (!has) return out;
    for (const row of db.query<{ key: string; value: string }, [string]>(
      'SELECT key, value FROM service_env_overrides WHERE service_id = ?',
    ).all(serviceId)) {
      if (keys.includes(row.key)) out.set(row.key, row.value);
    }
  } catch { /* best-effort */ }
  return out;
}

function restoreEnvOverrides(
  serviceId: string, keys: string[], captured: Map<string, string>,
): boolean {
  if (!keys.length) return true;
  try {
    const db = database();
    /* Round11: delete+reinsert per key was non-atomic and swallowed —
       a mid-loop failure left a mix of imported and pre-import
       overrides while the user was told rollback succeeded. */
    db.transaction(() => {
      for (const key of keys) {
        db.query('DELETE FROM service_env_overrides WHERE service_id = ? AND key = ?')
          .run(serviceId, key);
        const value = captured.get(key);
        if (value !== undefined) {
          db.query('INSERT OR REPLACE INTO service_env_overrides (service_id, key, value) VALUES (?, ?, ?)')
            .run(serviceId, key, value);
        }
      }
    }).immediate();
    return true;
  } catch (error) {
    log.error('snap.rollback_env_failed', { serviceId, err: error });
    return false;
  }
}

function restoreAddonRows(
  serviceId: string,
  oldAddons: InstalledAddon[],
  oldPack: ReturnType<typeof getInstalledModpack>,
  oldPackFiles: ReturnType<typeof listModpackFiles>,
): boolean {
  const db = database();
  try {
   /* Round11: one transaction — a mid-loop failure previously left
      half the addon/modpack bookkeeping deleted or duplicated while
      rollback reported success. */
   db.transaction(() => {
    db.query('DELETE FROM service_addons WHERE service_id = ?').run(serviceId);
    db.query('DELETE FROM service_modpacks WHERE service_id = ?').run(serviceId);
    for (const addon of oldAddons) {
      db.query(`INSERT OR IGNORE INTO service_addons
        (id, service_id, source, kind, project_id, project_slug, project_name,
         version_id, version_name, version_published_at, file_name, target_dir,
         sha256, size_bytes, installed_by, installed_at, updated_at,
         last_checked_at, icon_url, color, artwork_checked_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(addon.id, serviceId, addon.source, addon.kind, addon.project_id,
          addon.project_slug, addon.project_name, addon.version_id,
          addon.version_name, addon.version_published_at, addon.file_name,
          addon.target_dir, addon.sha256, addon.size_bytes,
          addon.installed_by, addon.installed_at, addon.updated_at,
          addon.last_checked_at, addon.icon_url, addon.color,
          addon.artwork_checked_at);
    }
    /* Resurrect the modpack row + its file records too: the safety
       restore brought the pack's files back, so bookkeeping must
       describe them again instead of forcing a manual reinstall. */
    if (oldPack) {
      db.query(`INSERT OR IGNORE INTO service_modpacks
        (id, service_id, source, project_id, project_slug, project_name,
         version_id, version_name, version_published_at, pack_file_name,
         pack_sha256, mc_version, loader, loader_version, file_count,
         total_bytes, prev_snapshot_path, prev_snapshot_files,
         installed_by, installed_at, updated_at, icon_url, color,
         artwork_checked_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(oldPack.id, serviceId, oldPack.source, oldPack.project_id,
          oldPack.project_slug, oldPack.project_name, oldPack.version_id,
          oldPack.version_name, oldPack.version_published_at,
          oldPack.pack_file_name, oldPack.pack_sha256, oldPack.mc_version,
          oldPack.loader, oldPack.loader_version, oldPack.file_count,
          oldPack.total_bytes, oldPack.prev_snapshot_path,
          oldPack.prev_snapshot_files, oldPack.installed_by,
          oldPack.installed_at, oldPack.updated_at, oldPack.icon_url,
          oldPack.color, oldPack.artwork_checked_at);
      for (const file of oldPackFiles) {
        db.query(`INSERT OR IGNORE INTO service_modpack_files
          (modpack_id, service_id, rel_path, origin, sha256, size_bytes)
          VALUES (?, ?, ?, ?, ?, ?)`)
          .run(oldPack.id, serviceId, file.rel_path, file.origin,
            file.sha256, file.size_bytes);
      }
    }
   }).immediate();
   return true;
  } catch (error) {
    log.error('snap.rollback_rows_failed', { serviceId, err: error });
    return false;
  }
}

/** Egg variable rules (in:/integer/min:/max:) gate imported values,
 *  same shapes the recipe validator enforces. */
export function variableValueAllowed(rules: string, value: string): boolean {
  const parts = rules.split('|').map((r) => r.trim());
  if (parts.includes('secret')) return false;
  const inRule = parts.find((r) => r.startsWith('in:'));
  if (inRule && !inRule.slice(3).split(',').includes(value)) return false;
  if (parts.includes('integer')) {
    if (!/^-?\d+$/.test(value)) return false;
    const n = Number(value);
    const min = parts.find((r) => r.startsWith('min:'));
    const max = parts.find((r) => r.startsWith('max:'));
    if (min && n < Number(min.slice(4))) return false;
    /* Small max bounds the value too (MAX_PLAYERS integer|min:1|max:8);
       the old >=10 guard silently dropped it. PORT-style max:5 length
       rules never reach here: allocation variables are not applied. */
    if (max && n > Number(max.slice(4))) return false;
  } else {
    const max = parts.find((r) => r.startsWith('max:'));
    if (max && value.length > Number(max.slice(4))) return false;
  }
  return true;
}

function applySnapshotVariables(ctx: SnapCtx, manifest: SnapManifest): string[] {
  const { egg } = eggForCtx(ctx);
  if (!egg) return [];
  const editable = new Map(egg.variables
    .filter((v) => v.userEditable && v.userViewable)
    .map((v) => [v.envVariable, v]));
  const applied: string[] = [];
  const db = database();
  try {
    db.run(`CREATE TABLE IF NOT EXISTS service_env_overrides (
      service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      key TEXT NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY (service_id, key))`);
   /* Round11: all-or-nothing — a mid-loop DB failure previously
      applied a prefix of the variables and reported success. */
   db.transaction(() => {
    for (const [key, value] of Object.entries(manifest.variables)) {
      const variable = editable.get(key);
      if (!variable || looksSecretEnvKey(key) || IDENTITY_KEY_RE.test(key)
        || looksSecretValue(value) || isSnapAllocationVariable(key)
        || isVersionIdentityKey(key)
        || SHELL_META_RE.test(value) || /^\s*--?[A-Za-z]/.test(value)
        || !variableValueAllowed(variable.rules, value)) continue;
      db.query('INSERT OR REPLACE INTO service_env_overrides (service_id, key, value) VALUES (?, ?, ?)')
        .run(ctx.id, key, value);
      applied.push(key);
    }
   }).immediate();
  } catch (error) {
    log.error('snap.variables_apply_failed', { serviceId: ctx.id, err: error });
    return [];
  }
  return applied;
}

/** Receive an uploaded .micasnap body into a temp file (capped). */
export async function receiveSnapshotUpload(
  body: ReadableStream<Uint8Array> | null,
  cfg = snapConfig(),
  opts: { contentLength?: number | null } = {},
): Promise<string> {
  if (!body) {
    throw new SnapError('invalid', 'Chưa nhận được file .micasnap.', 400);
  }
  /* Đợt 24: same free-disk reserve + shared upload budget as world
     import — previously a snap upload only had a per-file cap, so
     concurrent uploads could fill the panel disk to ENOSPC. */
  const declared = opts.contentLength != null && Number.isFinite(opts.contentLength)
    ? Math.trunc(opts.contentLength) : null;
  if (declared !== null && declared > cfg.maxBytes) {
    throw new SnapError('too-large',
      `File .micasnap vượt quá giới hạn ${Math.round(cfg.maxBytes / 1024 ** 3)} GiB.`, 413);
  }
  let reservation;
  try {
    reservation = reserveUploadBytes(
      Math.min(declared ?? cfg.maxBytes, cfg.maxBytes), { dir: cfg.tmpDir });
  } catch (error) {
    if (error instanceof UploadBudgetError) {
      throw new SnapError('failed',
        'Đĩa máy chủ panel sắp đầy, tạm thời không nhận thêm file .micasnap. Vui lòng liên hệ hỗ trợ.', 409);
    }
    throw error;
  }
  const filePath = tmpPath(cfg, '.upload.micasnap');
  let lastFreeCheckAt = 0;
  try {
    const size = await streamToFile(body, filePath, cfg.maxBytes, (total) => {
      reservation.written(total);
      if (total - lastFreeCheckAt >= 32 * 1024 * 1024) {
        lastFreeCheckAt = total;
        const free = panelFreeBytes(cfg.tmpDir);
        if (free !== null && free < PANEL_DISK_RESERVE_BYTES) {
          throw new SnapError('failed',
            'Đĩa máy chủ panel sắp đầy, tạm thời không nhận thêm file .micasnap. Vui lòng liên hệ hỗ trợ.', 409);
        }
      }
    });
    if (size === 0) {
      rmSync(filePath, { force: true });
      throw new SnapError('invalid', 'File .micasnap rỗng.', 400);
    }
    return filePath;
  } catch (error) {
    rmSync(filePath, { force: true });
    if (error instanceof SnapError) throw error;
    throw new SnapError('failed', 'Tải file .micasnap lên thất bại.', 502);
  } finally {
    reservation.release();
  }
}

export function discardSnapshotUpload(filePath: string) {
  rmSync(filePath, { force: true });
}

/* ------------------------------------------------------------------ */
/* Re-rent pending import                                              */
/*                                                                     */
/* A customer who just ordered/paid a compatible service can upload   */
/* a .micasnap while it is still provisioning. The manifest is fully  */
/* validated and pre-checked against the ordered egg first; the file  */
/* is then queued on disk and imported automatically once the         */
/* service is active on a Mica Agent node. This only attaches to an   */
/* existing paid service (service rows are created after payment) —   */
/* it never creates a service or bypasses payment/quota.              */
/* ------------------------------------------------------------------ */

export type PendingImportStatus =
  | 'queued' | 'running' | 'done' | 'failed' | 'expired' | 'cancelled';

export interface SnapImportSummary {
  eggId: string;
  category: string | null;
  game: { version: string; loader: string } | null;
  createdAt: string;
  productName: string;
  worldIncluded: boolean;
  fileCount: number;
  totalBytes: number;
  includedPaths: string[];
  artifacts: { name: string; kind: string; versionName: string }[];
  modpack: { name: string; versionName: string } | null;
  variableKeys: string[];
  unmanagedJars: string[];
  secretFiles: number;
  redactedFiles: number;
  /** F8: ops/whitelist/plugin-config trust decisions riding along. */
  trustWarnings: SnapTrustWarning[];
}

export interface SnapImportPreview {
  summary: SnapImportSummary;
  sizeBytes: number;
  sha256: string;
  serviceStatus: string;
  /** True when the import would run right away on confirm. */
  ready: boolean;
}

export interface PendingSnapshotImport {
  id: string;
  status: PendingImportStatus;
  fileName: string;
  sizeBytes: number;
  summary: SnapImportSummary | null;
  error: string | null;
  preImportBackupId: string | null;
  createdAt: number;
  expiresAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

interface PendingRow {
  id: string;
  service_id: string;
  account_id: number;
  file_path: string;
  file_name: string;
  size_bytes: number;
  sha256: string;
  summary_json: string;
  status: PendingImportStatus;
  error: string | null;
  pre_import_backup_id: string | null;
  created_at: number;
  expires_at: number;
  started_at: number | null;
  finished_at: number | null;
  retry_after: number | null;
}

const PENDING_PER_ACCOUNT = 3;
const PENDING_RUNNING_STALE_MS = 2 * 3_600_000;
/** Bughunt22: transient requeues back off instead of re-parsing a
 *  multi-GiB snap every 60s tick until TTL (restore/install busy can
 *  last a while; each attempt re-validates the whole file). */
const PENDING_REQUEUE_BACKOFF_MS = 10 * 60_000;

export function ensurePendingImportSchema() {
  const db = database();
  db.run(`CREATE TABLE IF NOT EXISTS snap_pending_imports (
    id TEXT PRIMARY KEY,
    service_id TEXT NOT NULL,
    account_id INTEGER NOT NULL,
    file_path TEXT NOT NULL,
    file_name TEXT NOT NULL DEFAULT '',
    size_bytes INTEGER NOT NULL DEFAULT 0,
    sha256 TEXT NOT NULL DEFAULT '',
    summary_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'queued',
    error TEXT,
    pre_import_backup_id TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER,
    retry_after INTEGER)`);
  const pendingCols = db.query<{ name: string }, []>(
    'PRAGMA table_info(snap_pending_imports)').all();
  if (!pendingCols.some((c) => c.name === 'retry_after')) {
    db.run('ALTER TABLE snap_pending_imports ADD COLUMN retry_after INTEGER');
  }
  /* One live queued/running import per service, enforced by the DB so
     double submits and racing ticks cannot double-run an import. */
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS snap_pending_imports_live
    ON snap_pending_imports (service_id)
    WHERE status IN ('queued', 'running')`);
  db.run(`CREATE INDEX IF NOT EXISTS snap_pending_imports_queue
    ON snap_pending_imports (status, created_at)`);
}

function summarizeManifest(manifest: SnapManifest): SnapImportSummary {
  return {
    eggId: manifest.egg.id,
    category: manifest.egg.category,
    game: manifest.game,
    createdAt: manifest.createdAt,
    productName: manifest.service.productName,
    worldIncluded: manifest.worldIncluded,
    fileCount: manifest.files.filter((f) => f.type === 'file').length,
    totalBytes: manifest.payload.totalBytes,
    includedPaths: manifest.includedPaths,
    artifacts: manifest.artifacts.map((a) => ({
      name: a.projectName || a.projectSlug || a.projectId,
      kind: a.kind,
      versionName: a.versionName,
    })),
    modpack: manifest.modpack ? {
      name: manifest.modpack.projectName || manifest.modpack.projectSlug
        || manifest.modpack.projectId,
      versionName: manifest.modpack.versionName,
    } : null,
    variableKeys: Object.keys(manifest.variables).filter((key) => !isVersionIdentityKey(key)),
    unmanagedJars: manifest.excluded.unmanagedJars,
    secretFiles: manifest.excluded.secretFiles,
    redactedFiles: manifest.excluded.redactedFiles,
    trustWarnings: snapTrustWarnings(manifest.files),
  };
}

function pendingView(row: PendingRow): PendingSnapshotImport {
  let summary: SnapImportSummary | null = null;
  try {
    summary = JSON.parse(row.summary_json) as SnapImportSummary;
  } catch { /* summary is display-only */ }
  return {
    id: row.id,
    status: row.status,
    fileName: row.file_name,
    sizeBytes: row.size_bytes,
    summary,
    error: row.error,
    preImportBackupId: row.pre_import_backup_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function livePendingRow(serviceId: string): PendingRow | null {
  ensurePendingImportSchema();
  return database().query<PendingRow, [string]>(
    `SELECT * FROM snap_pending_imports
     WHERE service_id = ? AND status IN ('queued', 'running')
     ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(serviceId) ?? null;
}

/** Latest pending import for the panel; terminal rows stay visible for
 *  7 days so the outcome (and support path) survives reloads. */
export function getPendingSnapshotImport(
  serviceId: string, now = Date.now(),
): PendingSnapshotImport | null {
  ensurePendingImportSchema();
  const row = database().query<PendingRow, [string]>(
    `SELECT * FROM snap_pending_imports WHERE service_id = ?
     ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(serviceId);
  if (!row) return null;
  if (!['queued', 'running'].includes(row.status)
    && row.finished_at !== null
    && now - row.finished_at > 7 * 86_400_000) return null;
  return pendingView(row);
}

const importReady = (ctx: SnapCtx, now: number) =>
  operable(ctx, now) && supportInfo(ctx).supported;

/** Manifest pre-check for the confirm dialog: full file validation +
 *  egg/version compatibility, without touching the target service. */
export async function previewSnapshotImport(
  serviceId: string,
  snapPath: string,
  options: { accountId?: number; now?: number } = {},
): Promise<SnapImportPreview> {
  const now = options.now ?? Date.now();
  const before = serviceCtx(serviceId);
  if (!before) throw new SnapError('not-found', 'Không tìm thấy dịch vụ.', 404);
  assertOwner(before, options.accountId);
  assertQueueable(before, now);
  const parsed = await parseSnapFile(snapPath, capsFor(snapConfig(), before.disk, before.panel_type));
  /* Parsing a large file takes a while: owner/status/egg may have
     changed meanwhile (transfer, suspension, product swap), so the
     compatibility verdict must use fresh state, not the pre-parse row. */
  const ctx = serviceCtx(serviceId);
  if (!ctx) throw new SnapError('not-found', 'Không tìm thấy dịch vụ.', 404);
  assertOwner(ctx, options.accountId);
  assertQueueable(ctx, now);
  assertManifestCompatible(ctx, parsed.manifest, now);
  return {
    summary: summarizeManifest(parsed.manifest),
    sizeBytes: parsed.sizeBytes,
    sha256: parsed.sha256,
    serviceStatus: ctx.status,
    ready: importReady(ctx, now),
  };
}

export type SubmitImportResult =
  | { state: 'imported'; consumedFile: false; result: ImportResult }
  | { state: 'queued'; consumedFile: boolean; pending: PendingSnapshotImport };

/** Confirm step of the re-rent flow: import now when the service is
 *  ready, otherwise queue the validated file until provisioning
 *  finishes. Re-submitting the same file while queued is idempotent;
 *  a different file must wait for cancel/finish. */
export async function submitSnapshotImport(
  serviceId: string,
  snapPath: string,
  options: {
    accountId?: number; actorId?: number; fileName?: string;
    now?: number; deps?: SnapDeps;
  } = {},
): Promise<SubmitImportResult> {
  const now = options.now ?? Date.now();
  const cfg = snapConfig();
  const preview = await previewSnapshotImport(serviceId, snapPath, {
    accountId: options.accountId, now,
  });
  /* Fresh state after the preview parse: a transfer/suspension/product
     swap during parsing must not queue the old owner's file onto the
     new state. */
  const ctx = serviceCtx(serviceId);
  if (!ctx) throw new SnapError('not-found', 'Không tìm thấy dịch vụ.', 404);
  assertOwner(ctx, options.accountId);
  assertQueueable(ctx, now);
  if (snapshotPaths(ctx).eggId !== preview.summary.eggId) {
    throw new SnapError('egg-mismatch',
      'Server đã thay đổi loại egg trong lúc kiểm tra file; tải file lên lại để kiểm tra với gói hiện tại.', 409);
  }
  const live = livePendingRow(serviceId);
  if (live) {
    if (live.sha256 === preview.sha256) {
      return { state: 'queued', consumedFile: false, pending: pendingView(live) };
    }
    throw new SnapError('pending-exists',
      'Server này đã có một bản chụp đang chờ nhập. Hủy bản đang chờ trước nếu muốn dùng file khác.', 409);
  }
  if (preview.ready && importReady(ctx, now)) {
    const result = await importSnapshot(serviceId, snapPath, {
      accountId: options.accountId, actorId: options.actorId,
      now: options.now, deps: options.deps,
      expectedSha256: preview.sha256,
    });
    return { state: 'imported', consumedFile: false, result };
  }
  ensurePendingImportSchema();
  const db = database();
  const id = randomUUID();
  const pendingDir = join(cfg.tmpDir, 'pending');
  mkdirSync(pendingDir, { recursive: true });
  const filePath = join(pendingDir, `${id}.micasnap`);
  const expiresAt = now + cfg.pendingTtlMs;
  /* Disk reserve: retaining multi-GiB queues must not be the thing
     that fills the panel disk (the upload already occupies its bytes,
     so this is about keeping them for up to the TTL). */
  if (cfg.pendingMinFreeBytes > 0) {
    try {
      const fsStat = statfsSync(pendingDir);
      if (fsStat.bavail * fsStat.bsize < cfg.pendingMinFreeBytes) {
        throw new SnapError('pending-quota',
          'Đĩa máy chủ panel sắp đầy nên chưa giữ được file bản chụp chờ nhập. Liên hệ hỗ trợ hoặc thử lại sau.', 429);
      }
    } catch (error) {
      if (error instanceof SnapError) throw error;
      /* statfs unavailable: caps below still apply */
    }
  }
  /* Move the file into place BEFORE the row exists: a runner/cancel in
     another process must never see a queued row whose file is not
     there yet (it would fail the import and delete the path, then the
     rename would resurrect an orphan). A crash between move and
     insert leaves an orphan the runner sweeps. */
  try {
    renameSync(snapPath, filePath);
    const stamp = new Date();
    utimesSync(filePath, stamp, stamp);
  } catch {
    throw new SnapError('failed',
      'Chưa lưu được file bản chụp để chờ nhập. Tải lên lại sau ít phút.', 502);
  }
  try {
    /* Account cap + global byte cap + insert under BEGIN IMMEDIATE so
       parallel submits (other services, other processes) cannot both
       pass the count check and exceed the caps / fill the disk. */
    const insert = db.transaction(() => {
      const queuedForAccount = db.query<{ n: number }, [number]>(
        `SELECT COUNT(*) AS n FROM snap_pending_imports
         WHERE account_id = ? AND status IN ('queued', 'running')`,
      ).get(ctx.account_id)?.n ?? 0;
      if (queuedForAccount >= PENDING_PER_ACCOUNT) {
        throw new SnapError('pending-quota',
          `Tài khoản đang có ${PENDING_PER_ACCOUNT} bản chụp chờ nhập. Chờ các bản đó xong hoặc hủy bớt rồi thử lại.`, 429);
      }
      if (cfg.pendingMaxBytes > 0) {
        const globalBytes = db.query<{ total: number }, []>(
          `SELECT COALESCE(SUM(size_bytes), 0) AS total
           FROM snap_pending_imports WHERE status IN ('queued', 'running')`,
        ).get()?.total ?? 0;
        if (globalBytes + preview.sizeBytes > cfg.pendingMaxBytes) {
          throw new SnapError('pending-quota',
            'Kho file bản chụp chờ nhập của hệ thống đã đạt giới hạn dung lượng. Chờ các bản đang chờ xong hoặc liên hệ hỗ trợ.', 429);
        }
      }
      db.query(`INSERT INTO snap_pending_imports
        (id, service_id, account_id, file_path, file_name, size_bytes,
         sha256, summary_json, status, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`)
        .run(id, serviceId, ctx.account_id, filePath,
          (options.fileName ?? '').slice(0, 200), preview.sizeBytes,
          preview.sha256, JSON.stringify(preview.summary), now, expiresAt);
    });
    insert.immediate();
  } catch (error) {
    rmSync(filePath, { force: true });
    if (error instanceof SnapError) throw error;
    /* Unique live index raced a parallel submit: same-file retry is
       idempotent, anything else is the plain conflict. */
    const raced = livePendingRow(serviceId);
    if (raced && raced.sha256 === preview.sha256) {
      return { state: 'queued', consumedFile: true, pending: pendingView(raced) };
    }
    throw new SnapError('pending-exists',
      'Server này đã có một bản chụp đang chờ nhập. Hủy bản đang chờ trước nếu muốn dùng file khác.', 409);
  }
  recordSnapEvent(ctx,
    `Đã xếp hàng nhập bản chụp .micasnap (${preview.summary.fileCount} tệp, egg ${preview.summary.eggId}); tự nhập khi server cấp phát xong, hết hạn chờ ${new Date(expiresAt).toISOString()}`,
    now);
  log.info('snap.pending_queued', { serviceId, pendingId: id });
  const queuedRow = livePendingRow(serviceId);
  return {
    state: 'queued', consumedFile: true,
    pending: pendingView(queuedRow ?? {
      id, service_id: serviceId, account_id: ctx.account_id,
      file_path: filePath, file_name: (options.fileName ?? '').slice(0, 200),
      size_bytes: preview.sizeBytes, sha256: preview.sha256,
      summary_json: JSON.stringify(preview.summary), status: 'queued',
      error: null, pre_import_backup_id: null, created_at: now,
      expires_at: expiresAt, started_at: null, finished_at: null, retry_after: null,
    }),
  };
}

export function cancelPendingSnapshotImport(
  serviceId: string,
  options: { accountId?: number; now?: number } = {},
): PendingSnapshotImport {
  const now = options.now ?? Date.now();
  const ctx = serviceCtx(serviceId);
  if (!ctx) throw new SnapError('not-found', 'Không tìm thấy dịch vụ.', 404);
  assertOwner(ctx, options.accountId);
  const live = livePendingRow(serviceId);
  if (!live || live.status !== 'queued') {
    throw new SnapError('conflict',
      live
        ? 'Bản chụp đang nhập dở nên không hủy được nữa.'
        : 'Server này không có bản chụp nào đang chờ nhập.', 409);
  }
  const db = database();
  const claimed = db.query(
    `UPDATE snap_pending_imports SET status = 'cancelled', finished_at = ?
     WHERE id = ? AND status = 'queued'`).run(now, live.id);
  if (!claimed.changes) {
    throw new SnapError('conflict',
      'Bản chụp đang nhập dở nên không hủy được nữa.', 409);
  }
  rmSync(live.file_path, { force: true });
  recordSnapEvent(ctx, 'Đã hủy bản chụp .micasnap đang chờ nhập', now);
  return pendingView({ ...live, status: 'cancelled', finished_at: now });
}

/** Terminal transition, guarded by the status the caller believes the
 *  row is in. Overlapping runners (other process, stale snapshot of
 *  the queue) must never overwrite a row another runner already
 *  finished/claimed, nor delete a file a running import still needs.
 *  Returns true only when this call won the transition. */
function finishPending(
  row: PendingRow, status: PendingImportStatus,
  now: number, error: string | null, preImportBackupId: string | null = null,
  from: PendingImportStatus = 'queued',
  staleBefore?: number,
): boolean {
  const claimed = staleBefore === undefined
    ? database().query(
      `UPDATE snap_pending_imports
       SET status = ?, error = ?, pre_import_backup_id = ?, finished_at = ?
       WHERE id = ? AND status = ?`)
      .run(status, error?.slice(0, 500) ?? null, preImportBackupId, now,
        row.id, from)
    : database().query(
      `UPDATE snap_pending_imports
       SET status = ?, error = ?, pre_import_backup_id = ?, finished_at = ?
       WHERE id = ? AND status = ? AND started_at IS NOT NULL
         AND started_at < ?`)
      .run(status, error?.slice(0, 500) ?? null, preImportBackupId, now,
        row.id, from, staleBefore);
  if (!claimed.changes) return false;
  rmSync(row.file_path, { force: true });
  return true;
}

/** One runner pass: expire stale queues, fail queues whose service
 *  will never become importable (provisioning failed, terminated,
 *  wrong node type), and run imports whose service is ready. The
 *  queued->running claim and every terminal transition are atomic,
 *  so overlapping ticks/processes cannot double-run or overwrite a
 *  finished row. Returns counts for logs/tests. */
export async function runPendingSnapshotImports(
  now = Date.now(),
  deps?: SnapDeps,
): Promise<{
  ran: number; done: number; failed: number; expired: number;
  requeued: number;
}> {
  ensurePendingImportSchema();
  const db = database();
  const counts = { ran: 0, done: 0, failed: 0, expired: 0, requeued: 0 };
  /* Imports in one pass can take a long time; decisions for later rows
     must use a clock that advanced with the pass, not the stale start
     time (a row expiring mid-pass must not import after its TTL). */
  const passStartReal = Date.now();
  const clock = () => now + (Date.now() - passStartReal);

  /* A runner that died mid-import leaves a stale 'running' row; the
     import's own safety backup is the recovery path, so fail plainly
     instead of silently re-running a half-applied import. Live
     runners renew started_at as a lease (below), so a long import is
     not mistaken for a dead one. */
  const staleBefore = clock() - PENDING_RUNNING_STALE_MS;
  const stale = db.query<PendingRow, [number]>(
    `SELECT * FROM snap_pending_imports
     WHERE status = 'running' AND started_at IS NOT NULL AND started_at < ?
     LIMIT 100`,
  ).all(staleBefore);
  for (const row of stale) {
    if (finishPending(row, 'failed', clock(),
      'Lượt nhập bị gián đoạn giữa chừng. Kiểm tra mục Sao lưu (bản an toàn trước nhập) rồi tải file lên lại, hoặc liên hệ hỗ trợ kèm mã dịch vụ.',
      null, 'running', staleBefore)) {
      counts.failed += 1;
    }
  }

  /* TTL expiry is its own sweep, oldest first: expired files are
     removed even when many not-yet-ready queues sit ahead of them. */
  const expiring = db.query<PendingRow, [number]>(
    `SELECT * FROM snap_pending_imports
     WHERE status = 'queued' AND expires_at < ?
     ORDER BY expires_at ASC LIMIT 500`,
  ).all(clock());
  for (const row of expiring) {
    if (finishPending(row, 'expired', clock(),
      'Bản chụp chờ quá lâu nên đã hết hạn chờ và file đã bị xóa. Tải file lên lại khi server sẵn sàng.')) {
      const ctx = serviceCtx(row.service_id);
      if (ctx) recordSnapEvent(ctx, 'Bản chụp .micasnap chờ nhập đã hết hạn chờ', clock());
      counts.expired += 1;
    }
  }

  /* Scan past not-ready queues (provisioning can legitimately wait
     hours) instead of letting the first 20 block every ready import
     behind them; still cap imports actually run per pass. */
  const queued = db.query<PendingRow, []>(
    `SELECT * FROM snap_pending_imports WHERE status = 'queued'
     ORDER BY created_at ASC LIMIT 500`).all();
  for (const row of queued) {
    if (counts.ran >= 20) break;
    const rowNow = clock();
    if (rowNow > row.expires_at) continue; /* expiry sweep next pass */
    if (row.retry_after !== null && row.retry_after > rowNow) continue;
    const ctx = serviceCtx(row.service_id);
    if (ctx && ctx.account_id !== row.account_id) {
      const reason = 'Dịch vụ đã chuyển sang tài khoản khác trong lúc chờ nên bản chụp chờ nhập đã hủy. Tài khoản mới tải file lên lại nếu vẫn cần.';
      if (finishPending(row, 'failed', rowNow, reason)) {
        recordSnapEvent(ctx, `Nhập bản chụp chờ thất bại: ${reason}`, rowNow);
        counts.failed += 1;
      }
      continue;
    }
    if (!ctx || ['terminated', 'suspended', 'failed'].includes(ctx.status)) {
      const reason = !ctx
        ? 'Dịch vụ không còn tồn tại nên bản chụp chờ nhập đã hủy.'
        : ctx.status === 'failed'
          ? 'Server cấp phát chưa thành công nên chưa nhập được bản chụp. Liên hệ hỗ trợ để cấp phát lại, rồi tải file lên lại.'
          : 'Dịch vụ đang tạm ngưng/chấm dứt nên chưa nhập được bản chụp. Gia hạn/khôi phục dịch vụ rồi tải file lên lại, hoặc liên hệ hỗ trợ.';
      if (finishPending(row, 'failed', rowNow, reason)) {
        if (ctx) recordSnapEvent(ctx, `Nhập bản chụp chờ thất bại: ${reason}`, rowNow);
        counts.failed += 1;
      }
      continue;
    }
    if (!importReady(ctx, rowNow)) {
      const support = supportInfo(ctx);
      /* Active on a node that can never import (Docker driver / no egg
         paths) will not fix itself by waiting. */
      if (ctx.status === 'active' && !expired(ctx, rowNow)
        && ['not-agent', 'no-egg-paths', 'not-game'].includes(support.reason)) {
        const reason = 'Server đang ở node chưa hỗ trợ nhập bản chụp .micasnap (cần node Mica Agent). Liên hệ hỗ trợ để chuyển node, rồi tải file lên lại.';
        if (finishPending(row, 'failed', rowNow, reason)) {
          recordSnapEvent(ctx, `Nhập bản chụp chờ thất bại: ${reason}`, rowNow);
          counts.failed += 1;
        }
      }
      continue;
    }
    const claimed = db.query(
      `UPDATE snap_pending_imports
       SET status = 'running', started_at = ?, retry_after = NULL
       WHERE id = ? AND status = 'queued'`).run(rowNow, row.id);
    if (!claimed.changes) continue;
    counts.ran += 1;
    /* Lease renewal: a multi-GiB import can outlive the stale window;
       keep started_at fresh while this runner is alive. */
    const lease = setInterval(() => {
      try {
        db.query(
          `UPDATE snap_pending_imports SET started_at = ?
           WHERE id = ? AND status = 'running'`).run(clock(), row.id);
      } catch { /* lease renewal is best-effort */ }
    }, 60_000);
    lease.unref?.();
    try {
      const result = await importSnapshot(row.service_id, row.file_path, {
        accountId: row.account_id, actorId: row.account_id, now: clock(),
        deps, expectedSha256: row.sha256 || undefined,
      });
      if (finishPending(row, 'done', clock(), null,
        result.preImportBackupId, 'running')) {
        counts.done += 1;
      }
      log.info('snap.pending_done', { serviceId: row.service_id, pendingId: row.id });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      /* Transient blockers (restore/install busy, service briefly
         expired-but-renewable, state changed mid-parse) must not
         destroy the queued file: put it back and retry next tick
         until the TTL decides. Terminal states still fail plainly. */
      const code = error instanceof SnapError ? error.code : null;
      const fresh = serviceCtx(row.service_id);
      const transient = (code === 'conflict'
        || (code === 'inactive' && fresh
          && ['pending', 'provisioning', 'active'].includes(fresh.status)))
        && clock() <= row.expires_at;
      if (transient) {
        const back = db.query(
          `UPDATE snap_pending_imports
           SET status = 'queued', started_at = NULL, retry_after = ?
           WHERE id = ? AND status = 'running'`)
          .run(clock() + PENDING_REQUEUE_BACKOFF_MS, row.id);
        if (back.changes) counts.requeued += 1;
        log.info('snap.pending_requeued', {
          serviceId: row.service_id, pendingId: row.id, code,
        });
      } else if (finishPending(row, 'failed', clock(),
        `${message} Nếu cần, liên hệ hỗ trợ kèm mã dịch vụ và bản sao lưu an toàn trong mục Sao lưu.`,
        null, 'running')) {
        /* importSnapshot already rolled back to its safety backup when
           files were written; its message carries that state. */
        counts.failed += 1;
        log.error('snap.pending_failed', {
          serviceId: row.service_id, pendingId: row.id, err: error,
        });
      }
    } finally {
      clearInterval(lease);
    }
  }

  /* Terminal rows are display history for 7 days; drop them after 30
     so the table cannot grow forever. */
  try {
    db.query(
      `DELETE FROM snap_pending_imports
       WHERE status NOT IN ('queued', 'running')
         AND finished_at IS NOT NULL AND finished_at < ?`,
    ).run(clock() - 30 * 86_400_000);
  } catch { /* hygiene is best-effort */ }

  /* Orphan queued files (crash between move and row insert/cleanup).
     The move->insert window is milliseconds and queueing stamps the
     mtime, so an hour-old unreferenced file is definitely orphaned. */
  try {
    const pendingDir = join(snapConfig().tmpDir, 'pending');
    if (existsSync(pendingDir)) {
      // Resolve both sides: a tmpDir spelling change (symlink/relative)
      // must not make a live queued file look orphaned and get deleted
      // an hour into its 72h TTL.
      const referenced = new Set(db.query<{ file_path: string }, []>(
        `SELECT file_path FROM snap_pending_imports
         WHERE status IN ('queued', 'running')`).all()
        .map((r) => resolve(r.file_path)));
      for (const entry of readdirSync(pendingDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const filePath = join(pendingDir, entry.name);
        if (!referenced.has(resolve(filePath))
          && Date.now() - statSync(filePath).mtimeMs > 3_600_000) {
          rmSync(filePath, { force: true });
        }
      }
    }
  } catch { /* orphan sweep is best-effort */ }
  return counts;
}

let pendingKickRunning = false;
let pendingKickPromise: Promise<unknown> | null = null;
/** Fire-and-forget runner kick (panel polls, scheduler): safe to call
 *  often, the DB claim prevents double-runs. */
export function kickPendingSnapshotImports() {
  if (pendingKickRunning) return;
  pendingKickRunning = true;
  pendingKickPromise = runPendingSnapshotImports()
    .catch((error) => log.error('snap.pending_kick_failed', { err: error }))
    .finally(() => { pendingKickRunning = false; pendingKickPromise = null; });
}

/* ------------------------------------------------------------------ */
/* Window scheduler                                                    */
/* ------------------------------------------------------------------ */

export function sweepSnapTmp(now = Date.now(), cfg = snapConfig()): number {
  if (!existsSync(cfg.tmpDir)) return 0;
  let removed = 0;
  for (const entry of readdirSync(cfg.tmpDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const filePath = join(cfg.tmpDir, entry.name);
    try {
      if (now - statSync(filePath).mtimeMs > 24 * 3_600_000) {
        rmSync(filePath, { force: true });
        removed += 1;
      }
    } catch { /* vanished mid-sweep */ }
  }
  return removed;
}

export function runSnapshotWindowTick(now = Date.now()): { terminated: number } {
  const cfg = snapConfig();
  try { sweepSnapTmp(now, cfg); } catch (error) {
    log.error('snap.tmp_sweep_failed', { err: error });
  }
  if (!cfg.deleteAfterWindow) return { terminated: 0 };
  const terminated = terminateExpiredDownloadWindowServices(
    now, cfg.windowDays * 86_400_000);
  if (terminated) log.info('snap.window_terminated', { terminated });
  return { terminated };
}

let schedulerStarted = false;
let schedulerTimers: Array<ReturnType<typeof setInterval>> = [];
export function startSnapshotScheduler(intervalMs = 15 * 60_000) {
  if (schedulerStarted) return;
  schedulerStarted = true;
  const tick = () => {
    recordHeartbeat('micasnap-window', intervalMs);
    const started = performance.now();
    try {
      runSnapshotWindowTick();
      recordSchedulerRun('micasnap-window', 'ok',
        (performance.now() - started) / 1000);
    } catch (error) {
      recordHeartbeatError('micasnap-window', intervalMs);
      recordSchedulerRun('micasnap-window', 'error',
        (performance.now() - started) / 1000);
      log.error('snap.window_tick_failed', { err: error });
    }
  };
  tick();
  const windowTimer = setInterval(tick, intervalMs);
  windowTimer.unref?.();
  schedulerTimers.push(windowTimer);
  /* Queued re-rent imports should start soon after provisioning
     finishes, not on the 15-minute window cadence. */
  const pendingTick = () => {
    recordHeartbeat('micasnap-pending', 60_000);
    kickPendingSnapshotImports();
  };
  pendingTick();
  const pendingTimer = setInterval(pendingTick, 60_000);
  pendingTimer.unref?.();
  schedulerTimers.push(pendingTimer);
}

/** Đợt 23 shutdown: stop ticking and resolve once a pending-import
 *  run kicked by the scheduler has settled. Caller bounds the wait. */
export async function stopSnapshotScheduler(): Promise<void> {
  for (const timer of schedulerTimers) clearInterval(timer);
  schedulerTimers = [];
  schedulerStarted = false;
  await pendingKickPromise?.catch(() => {});
}
