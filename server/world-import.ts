import { randomUUID } from 'node:crypto';
import {
  createWriteStream, existsSync, mkdirSync, readdirSync, rmSync, statSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { database } from './accounts';
import { getInfraNodeWithToken, isValidServiceId, type InfraNode } from './shop';
import { isPayByPlayService, noteExternalPower } from './shop/sleep';
import {
  getAgentServerStatus, readAgentFile, restoreAgentBackupArchive,
  runAgentPower, type RestoreArchiveOptions,
} from './mica-agent';
import {
  backupConfig, createServiceBackup, eggBackupPaths, fileReadableStream,
  parseDiskBytes, pruneBackupsAfterRestore, resolveBackupDownload, sha256File,
  rollbackRestorePaths,
  type ServiceBackup,
} from './service-backups';
import { isServiceInstallBusy } from './modpack-installer';
import { withOpProgress, type OpProgressHandle } from './op-progress';
import {
  acquireRestoreLock, isRestoreInProgress, releaseRestoreLock,
  RESTORE_IN_PROGRESS_MESSAGE,
} from './service-locks';
import { createLogger } from './logger';
import {
  DEFAULT_WORLD_ZIP_CAPS, WorldImportError, convertWorldZipToTarGz,
  scanWorldZip, type WorldImportSummary, type WorldZipCaps,
} from './world-import-format';

import { javaPropertyValue } from './java-properties';
import {
  PANEL_DISK_RESERVE_BYTES, UploadBudgetError, panelFreeBytes,
  reserveUploadBytes,
} from './upload-budget';

export { WorldImportError } from './world-import-format';
export type { WorldImportSummary } from './world-import-format';

const log = createLogger({ component: 'world-import' });

/**
 * Minecraft world .zip import service wiring (docs/world-import.md).
 *
 * The competitor gap this closes: a customer arriving from Aternos or
 * another host has a world .zip, not a .micasnap. Import reuses the
 * backup safety model end to end — the zip is fully validated and
 * converted to a tar.gz on the panel first (server/world-import-
 * format.ts, CRC-verified, jars/scripts/secrets refused, only the
 * world directories kept), then a pre-restore safety backup of
 * exactly the replaced target paths, stop, agent restore and
 * rollback-on-failure. The server is left stopped.
 *
 * Java Minecraft only for now: Bedrock services and Bedrock world
 * zips get a plain refusal. The target folder follows the server's
 * level-name in server.properties (usually "world"), with reserved
 * server paths (plugins, config, server.properties, …) refused as
 * targets; the safety backup covers exactly the target paths, so a
 * custom level-name world is rollback-safe without archiving (or
 * rolling back) plugins/config the import never touches.
 */

export interface WorldImportConfig {
  maxBytes: number;
  /** Uncompressed world cap; defaults to the agent archive ceiling
      (MICA_AGENT_BACKUP_MAX_BYTES, 32 GiB) so preview never promises
      a world the agent restore will refuse after the stop. */
  maxTotalBytes: number;
  tmpDir: string;
}

const envInt = (name: string, fallback: number, min: number, max: number) => {
  const raw = Number(process.env[name] ?? Number.NaN);
  return Number.isFinite(raw) ? Math.min(max, Math.max(min, Math.trunc(raw))) : fallback;
};

export function worldImportConfig(): WorldImportConfig {
  return {
    maxBytes: envInt('MICAHOST_WORLD_IMPORT_MAX_BYTES',
      DEFAULT_WORLD_ZIP_CAPS.maxFileBytes, 1024 * 1024, 64 * 1024 ** 3),
    maxTotalBytes: envInt('MICAHOST_WORLD_IMPORT_MAX_TOTAL_BYTES',
      32 * 1024 ** 3, 1024 ** 3, 200 * 1024 ** 3),
    tmpDir: resolve(process.env.MICAHOST_WORLD_IMPORT_TMP_DIR?.trim()
      || join(backupConfig().dir, 'world-import-tmp')),
  };
}

function capsFor(cfg: WorldImportConfig, disk: string): WorldZipCaps {
  const diskBytes = parseDiskBytes(disk);
  return {
    ...DEFAULT_WORLD_ZIP_CAPS,
    maxFileBytes: cfg.maxBytes,
    // Bughunt14: the 4 GiB floor let a 1-2 GiB plan import a 4 GiB
    // world. Known plan disk caps the world; the floor only remains
    // as the fallback when the plan disk string is unparseable.
    maxTotalBytes: Math.min(cfg.maxTotalBytes,
      diskBytes > 0 ? diskBytes : 4 * 1024 ** 3),
  };
}

/* ------------------------------------------------------------------ */
/* Service context                                                     */
/* ------------------------------------------------------------------ */

interface WorldCtx {
  id: string;
  account_id: number;
  status: string;
  panel_type: string;
  product_name: string;
  disk: string;
  expires_at: number;
  docker_container_id: string | null;
  infra_node_id: string | null;
  provision_config: string | null;
}

function serviceCtx(serviceId: string): WorldCtx | null {
  if (!isValidServiceId(serviceId)) return null;
  return database().query<WorldCtx, [string]>(`
    SELECT s.id, s.account_id, s.status, s.panel_type, s.product_name,
      s.disk, s.expires_at, s.docker_container_id, s.infra_node_id,
      cp.provision_config
    FROM services s
    JOIN orders o ON o.id = s.order_id
    LEFT JOIN catalog_products cp ON cp.id = o.product_id
    WHERE s.id = ?`).get(serviceId) ?? null;
}

type SupportReason = 'ok' | 'not-minecraft' | 'bedrock' | 'unlinked'
  | 'node-missing' | 'node-disabled' | 'not-agent' | 'no-egg-paths';

interface Support {
  supported: boolean;
  reason: SupportReason;
  node: InfraNode | null;
  eggId: string | null;
  paths: string[];
}

function supportInfo(ctx: WorldCtx): Support {
  const { eggId, category, paths } = eggBackupPaths(ctx);
  const base = { node: null, eggId, paths };
  if (ctx.panel_type !== 'game' || category !== 'minecraft') {
    return { ...base, supported: false, reason: 'not-minecraft' };
  }
  /* Bedrock egg backs up worlds/…; Java eggs name world/… directly. */
  if (!paths.includes('world')) {
    return {
      ...base, supported: false,
      reason: paths.includes('worlds') ? 'bedrock' : 'no-egg-paths',
    };
  }
  if (!ctx.docker_container_id || !ctx.infra_node_id) {
    return { ...base, supported: false, reason: 'unlinked' };
  }
  const node = getInfraNodeWithToken(ctx.infra_node_id);
  if (!node) return { ...base, supported: false, reason: 'node-missing' };
  if (!node.enabled) return { ...base, node, supported: false, reason: 'node-disabled' };
  if (node.driver !== 'mica-agent') {
    return { ...base, node, supported: false, reason: 'not-agent' };
  }
  return { ...base, node, supported: true, reason: 'ok' };
}

const operable = (ctx: WorldCtx, now: number) =>
  ctx.status === 'active'
  && (ctx.expires_at > now || isPayByPlayService(ctx.id));

export interface WorldImportStatus {
  supported: boolean;
  reason: SupportReason;
  eggId: string | null;
  canImport: boolean;
  maxBytes: number;
}

export function getWorldImportStatus(
  serviceId: string, now = Date.now(),
): WorldImportStatus | null {
  const ctx = serviceCtx(serviceId);
  if (!ctx) return null;
  const support = supportInfo(ctx);
  return {
    supported: support.supported,
    reason: support.reason,
    eggId: support.eggId,
    canImport: support.supported && operable(ctx, now),
    maxBytes: worldImportConfig().maxBytes,
  };
}

/** Security round5: eligibility gate the panel route runs BEFORE
 *  receiving the upload body — an ineligible/expired/Bedrock service
 *  could otherwise stream uploads up to the cap only to be rejected
 *  after the transfer. Module checks still run for races. */
export function assertWorldImportEligible(serviceId: string): void {
  const status = getWorldImportStatus(serviceId);
  if (status?.canImport) return;
  if (status?.reason === 'bedrock') {
    throw new WorldImportError('bedrock',
      'Server Bedrock chưa nhập được world .zip (hiện chỉ hỗ trợ Minecraft Java).', 409);
  }
  if (status && !status.supported) {
    throw new WorldImportError('unsupported',
      'Nhập world cần server Minecraft Java trên node Mica Agent.', 409);
  }
  throw new WorldImportError('inactive',
    'Chỉ nhập world khi dịch vụ đang hoạt động và chưa hết hạn. Gia hạn trước nếu đã hết hạn, hoặc chờ server cấp phát xong.', 423);
}

/* ------------------------------------------------------------------ */
/* Dependencies (injectable for tests, same pattern as micasnap)       */
/* ------------------------------------------------------------------ */

export interface WorldImportDeps {
  restore: (node: InfraNode, containerId: string, paths: string[],
    archive: ReadableStream<Uint8Array>, maxBytes?: number,
    options?: RestoreArchiveOptions) =>
    Promise<{ files: number; dirs: number; bytes: number }>;
  inspectRunning: (node: InfraNode, containerId: string) => Promise<boolean>;
  power: (node: InfraNode, containerId: string, action: 'start' | 'stop') =>
    Promise<void>;
  readServerProperties: (node: InfraNode, containerId: string) =>
    Promise<string | null>;
  safetyBackup: (serviceId: string, accountId: number, paths: string[]) =>
    Promise<ServiceBackup>;
}

const defaultDeps: WorldImportDeps = {
  restore: restoreAgentBackupArchive,
  inspectRunning: async (node, containerId) =>
    (await getAgentServerStatus(node, containerId)).running,
  power: (node, containerId, action) => runAgentPower(node, containerId, action),
  readServerProperties: async (node, containerId) => {
    try {
      const { content } = await readAgentFile(node, containerId, 'server.properties');
      return content;
    } catch {
      return null;
    }
  },
  safetyBackup: (serviceId, accountId, paths) => createServiceBackup(
    serviceId, 'pre-restore',
    { accountId, bypassLimits: true, fromRestore: true, pathsOverride: paths }),
};

/** Server-root names a level-name must never target: importing into
 *  one of these would replace plugins/config/server files with world
 *  data. Anything unusual falls back to "world". */
const RESERVED_LEVEL_NAMES = new Set([
  'plugins', 'mods', 'config', 'logs', 'libraries', 'versions',
  'cache', 'resourcepacks', 'datapacks', 'worlds', 'backups',
  'crash-reports', 'debug', 'server.properties', 'eula.txt',
  'bukkit.yml', 'spigot.yml', 'paper.yml', 'paper-global.yml',
  'paper-world-defaults.yml', 'commands.yml', 'help.yml',
  'permissions.yml', 'ops.json', 'whitelist.json',
  'banned-players.json', 'banned-ips.json', 'usercache.json',
  'version_history.json', 'purpur.yml', 'pufferfish.yml',
  'velocity.toml', 'forwarding.secret', 'user_jvm_args.txt',
  'con', 'prn', 'aux', 'nul',
  /* Security round5: mod-loader / pack directories and world-internal
     folder names. level-name=kubejs (plantable via the modpack
     properties-encoding bypass before this round) would have made a
     later world import replace the pack's script/config tree. */
  'kubejs', 'scripts', 'defaultconfigs', 'global_packs', 'openloader',
  'patchouli_books', 'serverconfig', 'generated', 'data', 'region',
  'entities', 'poi', 'playerdata', 'stats', 'advancements',
  'dimensions', 'dim-1', 'dim1', 'world', 'assets', 'saves',
]);

/** Target world folder from level-name; anything unusual falls back
 *  to "world" rather than guessing a path on the node. Parsed like
 *  Java Properties (the server's own parser): comments, `=`/`:`/
 *  whitespace separators, line continuations, escapes, and the LAST
 *  duplicate key wins — a first-match read could import into a
 *  folder the server does not load, or miss the folder it does. */
export function levelNameFromProperties(content: string | null): string {
  if (!content) return 'world';
  /* Shared Java-properties parser (security round5): also decodes
     \uuXXXX escapes the old local unescape missed. */
  const value = javaPropertyValue(content, 'level-name');
  if (value === null) return 'world';
  const name = value.trim();
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)
    && !name.endsWith('.')
    && !/(_nether|_the_end)$/i.test(name)
    && !RESERVED_LEVEL_NAMES.has(name.toLowerCase())
    && !/^com[1-9]$|^lpt[1-9]$/i.test(name)
    && !/\.(jar|ya?ml|json|properties|txt|toml|log|dat|db)$/i.test(name)) {
    return name;
  }
  return 'world';
}

function assertOwner(ctx: WorldCtx, accountId: number | undefined) {
  if (accountId !== undefined && accountId !== ctx.account_id) {
    throw new WorldImportError('forbidden',
      'World này thuộc về tài khoản khác.', 403);
  }
}

function assertImportable(ctx: WorldCtx, now: number): Support & { node: InfraNode } {
  if (!operable(ctx, now)) {
    throw new WorldImportError('inactive',
      'Chỉ nhập world khi dịch vụ đang hoạt động và chưa hết hạn. Gia hạn trước nếu đã hết hạn, hoặc chờ server cấp phát xong.', 423);
  }
  const support = supportInfo(ctx);
  if (!support.supported || !support.node || !ctx.docker_container_id) {
    const message = support.reason === 'bedrock'
      ? 'Server Bedrock chưa nhập được world .zip (hiện chỉ hỗ trợ Minecraft Java).'
      : support.reason === 'not-minecraft'
        ? 'Nhập world .zip chỉ dành cho server Minecraft Java.'
        : 'Nhập world cần server trên node Mica Agent. Liên hệ hỗ trợ để chuyển node.';
    throw new WorldImportError(
      support.reason === 'bedrock' ? 'bedrock' : 'unsupported', message, 409);
  }
  return support as Support & { node: InfraNode };
}

function recordWorldEvent(ctx: WorldCtx, note: string, now: number) {
  try {
    database().query(`INSERT INTO service_events
      (service_id, actor_account_id, event_type, from_status, to_status, note, created_at)
      VALUES (?, NULL, 'status', ?, ?, ?, ?)`)
      .run(ctx.id, ctx.status, ctx.status, note.slice(0, 400), now);
  } catch { /* events are best-effort */ }
}

/* ------------------------------------------------------------------ */
/* Upload receiving                                                    */
/* ------------------------------------------------------------------ */

function tmpPath(cfg: WorldImportConfig, suffix: string): string {
  mkdirSync(cfg.tmpDir, { recursive: true, mode: 0o700 });
  return join(cfg.tmpDir, `${randomUUID()}${suffix}`);
}

/** Sweep upload/conversion temps a restart can leave behind. */
export function sweepWorldImportTmp(
  now = Date.now(), cfg = worldImportConfig(),
): number {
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
    } catch { /* raced removal */ }
  }
  return removed;
}

/** Stream an uploaded .zip body to a capped temp file. */
export async function receiveWorldUpload(
  body: ReadableStream<Uint8Array> | null,
  cfg = worldImportConfig(),
  opts: { contentLength?: number | null } = {},
): Promise<string> {
  if (!body) {
    throw new WorldImportError('invalid', 'Chưa nhận được file .zip.', 400);
  }
  try { sweepWorldImportTmp(Date.now(), cfg); } catch { /* best-effort */ }
  /* Đợt 24: reserve the expected size in the shared (DB-backed,
     cross-process) upload budget before streaming; a concurrent
     snap/world upload that would breach the disk reserve is refused
     here instead of filling the disk mid-stream. */
  const declared = opts.contentLength != null && Number.isFinite(opts.contentLength)
    ? Math.trunc(opts.contentLength) : null;
  if (declared !== null && declared > cfg.maxBytes) {
    throw new WorldImportError('too-large',
      `File .zip vượt quá giới hạn ${Math.round(cfg.maxBytes / 1024 ** 3)} GiB.`, 413);
  }
  let reservation;
  try {
    reservation = reserveUploadBytes(
      Math.min(declared ?? cfg.maxBytes, cfg.maxBytes), { dir: cfg.tmpDir });
  } catch (error) {
    if (error instanceof UploadBudgetError) {
      throw new WorldImportError('failed',
        'Đĩa máy chủ panel sắp đầy, tạm thời không nhận thêm file world. Vui lòng liên hệ hỗ trợ.', 409);
    }
    throw error;
  }
  try {
    return await receiveWorldUploadReserved(body, cfg, reservation);
  } finally {
    reservation.release();
  }
}

async function receiveWorldUploadReserved(
  body: ReadableStream<Uint8Array>,
  cfg: WorldImportConfig,
  reservation: ReturnType<typeof reserveUploadBytes>,
): Promise<string> {
  const filePath = tmpPath(cfg, '.upload.zip');
  const out = createWriteStream(filePath, { flags: 'wx', mode: 0o600 });
  /* Immediate error handler: ENOSPC mid-upload must reject this
     request, not crash the panel via an unhandled 'error' event or
     hang forever waiting for a drain that never comes (bughunt20). */
  const streamFailed = new Promise<never>((_resolve, reject) => {
    out.on('error', () => reject(new WorldImportError('failed',
      'Đĩa máy chủ panel sắp đầy, tạm thời không nhận thêm file world. Vui lòng liên hệ hỗ trợ.', 409)));
  });
  streamFailed.catch(() => { /* races below observe the rejection */ });
  let size = 0;
  let sinceFreeCheck = 0;
  try {
    const reader = body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      sinceFreeCheck += value.length;
      reservation.written(size);
      if (size > cfg.maxBytes) {
        await reader.cancel().catch(() => {});
        throw new WorldImportError('too-large',
          `File .zip vượt quá giới hạn ${Math.round(cfg.maxBytes / 1024 ** 3)} GiB.`, 413);
      }
      /* Concurrent uploads (other services/previews) share the panel
         disk: re-check free space as bytes land and stop at a
         reserve instead of filling the disk to ENOSPC. */
      if (sinceFreeCheck >= 32 * 1024 * 1024) {
        sinceFreeCheck = 0;
        const free = panelFreeBytes(cfg.tmpDir);
        if (free !== null && free < PANEL_DISK_RESERVE_BYTES) {
          await reader.cancel().catch(() => {});
          throw new WorldImportError('failed',
            'Đĩa máy chủ panel sắp đầy, tạm thời không nhận thêm file world. Vui lòng liên hệ hỗ trợ.', 409);
        }
      }
      if (!out.write(value)) {
        await Promise.race([
          new Promise<void>((r) => out.once('drain', r)),
          streamFailed,
        ]);
      }
    }
    await Promise.race([
      new Promise<void>((resolveEnd) => out.end(() => resolveEnd())),
      streamFailed,
    ]);
  } catch (error) {
    out.destroy();
    rmSync(filePath, { force: true });
    if (error instanceof WorldImportError) throw error;
    throw new WorldImportError('failed', 'Tải file .zip lên thất bại.', 502);
  }
  if (size === 0) {
    rmSync(filePath, { force: true });
    throw new WorldImportError('invalid', 'File .zip rỗng.', 400);
  }
  return filePath;
}

export function discardWorldUpload(filePath: string) {
  rmSync(filePath, { force: true });
}

/* ------------------------------------------------------------------ */
/* Preview + import                                                    */
/* ------------------------------------------------------------------ */

const inFlight = new Set<string>();

async function resolveTargetName(
  ctx: WorldCtx, support: Support & { node: InfraNode }, deps: WorldImportDeps,
): Promise<string> {
  const properties = await deps.readServerProperties(
    support.node, ctx.docker_container_id!).catch(() => null);
  return levelNameFromProperties(properties);
}

export async function previewWorldImport(
  serviceId: string,
  zipPath: string,
  options: { accountId?: number; now?: number; deps?: WorldImportDeps } = {},
): Promise<{ summary: WorldImportSummary }> {
  const now = options.now ?? Date.now();
  const deps = options.deps ?? defaultDeps;
  const ctx = serviceCtx(serviceId);
  if (!ctx) throw new WorldImportError('not-found', 'Không tìm thấy dịch vụ.', 404);
  assertOwner(ctx, options.accountId);
  const support = assertImportable(ctx, now);
  const targetName = await resolveTargetName(ctx, support, deps);
  const plan = await scanWorldZip(
    zipPath, capsFor(worldImportConfig(), ctx.disk), targetName);
  return { summary: plan.summary };
}

export interface WorldImportResult {
  files: number;
  bytes: number;
  targetPaths: string[];
  preImportBackupId: string;
  wasRunning: boolean;
  summary: WorldImportSummary;
}

export async function importWorldZip(
  serviceId: string,
  zipPath: string,
  options: {
    accountId?: number; actorId?: number; now?: number;
    deps?: WorldImportDeps; fileName?: string;
  } = {},
): Promise<WorldImportResult> {
  return withOpProgress(serviceId,
    { kind: 'world-import', phase: 'world-verify' },
    (progress) => importWorldZipInner(serviceId, zipPath, options, progress));
}

async function importWorldZipInner(
  serviceId: string,
  zipPath: string,
  options: {
    accountId?: number; actorId?: number; now?: number;
    deps?: WorldImportDeps; fileName?: string;
  },
  progress: OpProgressHandle,
): Promise<WorldImportResult> {
  const now = options.now ?? Date.now();
  const deps = options.deps ?? defaultDeps;
  const cfg = worldImportConfig();
  let ctx = serviceCtx(serviceId);
  if (!ctx) throw new WorldImportError('not-found', 'Không tìm thấy dịch vụ.', 404);
  assertOwner(ctx, options.accountId);
  let support = assertImportable(ctx, now);
  if (inFlight.has(serviceId)) {
    throw new WorldImportError('conflict',
      'Đang có một lượt nhập world chạy cho server này.', 409);
  }
  if (isRestoreInProgress(serviceId)) {
    throw new WorldImportError('conflict', RESTORE_IN_PROGRESS_MESSAGE, 409);
  }
  if (isServiceInstallBusy(serviceId)) {
    throw new WorldImportError('conflict',
      'Đang cài/gỡ plugin/mod trên server này, chờ xong rồi nhập world.', 409);
  }

  inFlight.add(serviceId);
  const tarPath = tmpPath(cfg, '.world.tar.gz');
  let targetPaths: string[] = [];
  let safety: ServiceBackup | null = null;
  let wroteFiles = false;
  let restoreLocked = false;
  try {
    /* Phase 1: validate + convert on the panel. A corrupt, crafted
       or oversized zip fails here — server untouched, still running. */
    progress.update({ phase: 'world-verify' });
    const targetName = await resolveTargetName(ctx, support, deps);
    const caps = capsFor(cfg, ctx.disk);
    const plan = await scanWorldZip(zipPath, caps, targetName);
    targetPaths = plan.summary.targetPaths;
    /* The converted tar.gz shares the panel disk with the upload and
       the safety backup: refuse up front when free space cannot hold
       the estimate (zip-compressed size is a close proxy for the
       re-gzipped tar) plus a reserve, instead of dying mid-convert. */
    const tarEstimate = Math.min(plan.summary.totalBytes,
      Math.ceil(plan.summary.compressedBytes * 1.15)
        + plan.summary.fileCount * 1024 + 16 * 1024 * 1024);
    const freeBeforeConvert = panelFreeBytes(cfg.tmpDir);
    if (freeBeforeConvert !== null
      && freeBeforeConvert < tarEstimate + PANEL_DISK_RESERVE_BYTES) {
      throw new WorldImportError('failed',
        'Đĩa máy chủ panel không đủ chỗ tạm để chuyển đổi world này. Vui lòng liên hệ hỗ trợ.', 409);
    }
    progress.update({
      phase: 'world-convert', filesDone: 0,
      filesTotal: plan.summary.fileCount, bytesDone: 0,
      bytesTotal: plan.summary.totalBytes,
    });
    const converted = await convertWorldZipToTarGz(
      zipPath, plan, tarPath, caps,
      (filesDone, filesTotal, bytesDone) => progress.update({
        filesDone, filesTotal, bytesDone,
      }));

    /* level-name may have changed during a long conversion (config
       edit, another tab): importing into the folder previewed/scanned
       while the server now loads a different one would replace the
       wrong world. Abort untouched instead. */
    const targetAfter = await resolveTargetName(ctx, support, deps);
    if (targetAfter !== targetName) {
      throw new WorldImportError('conflict',
        'level-name trong server.properties đã thay đổi trong lúc kiểm tra file; nhập world đã hủy, dữ liệu chưa bị đụng. Hãy xem trước lại rồi nhập.', 409);
    }

    /* State may have changed during a long conversion: re-check
       before taking the restore lock and touching the server. */
    const fresh = serviceCtx(serviceId);
    if (!fresh) throw new WorldImportError('not-found', 'Không tìm thấy dịch vụ.', 404);
    assertOwner(fresh, options.accountId);
    const freshSupport = assertImportable(fresh, options.now ?? Date.now());
    if (fresh.docker_container_id !== ctx.docker_container_id
      || fresh.infra_node_id !== ctx.infra_node_id) {
      throw new WorldImportError('conflict',
        'Server đã thay đổi trong lúc kiểm tra file; nhập world đã hủy, dữ liệu chưa bị đụng.', 409);
    }
    ctx = fresh;
    support = freshSupport;
    if (isServiceInstallBusy(serviceId)) {
      throw new WorldImportError('conflict',
        'Đang cài/gỡ plugin/mod trên server này, chờ xong rồi nhập world.', 409);
    }
    if (!acquireRestoreLock(serviceId)) {
      throw new WorldImportError('conflict', RESTORE_IN_PROGRESS_MESSAGE, 409);
    }
    restoreLocked = true;

    /* Safety copy covers exactly the target paths import replaces
       (custom level-name included). Archiving egg paths too
       (plugins/mods/config) only widened the rollback blast radius,
       the panel-disk footprint, and the ways safety creation could
       fail on files the import never touches (bughunt20). */
    progress.update({
      phase: 'world-safety', filesDone: undefined, filesTotal: undefined,
      bytesDone: undefined, bytesTotal: undefined,
    });
    const safetyPaths = plan.summary.targetPaths;
    try {
      safety = await deps.safetyBackup(serviceId, ctx.account_id, safetyPaths);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.error('world.safety_backup_failed', { serviceId, message });
      throw new WorldImportError('failed',
        'Chưa tạo được bản sao lưu an toàn nên đã hủy nhập world (dữ liệu chưa bị đụng). Thử lại sau hoặc liên hệ hỗ trợ.',
        502);
    }

    progress.update({ phase: 'world-stop' });
    /* Inspect failure aborts before any write, like micasnap. */
    const wasRunning = await deps.inspectRunning(
      support.node, ctx.docker_container_id!);
    if (wasRunning) {
      await deps.power(support.node, ctx.docker_container_id!, 'stop');
      noteExternalPower(serviceId, 'stop', now);
    }

    progress.update({ phase: 'world-extract' });
    wroteFiles = true;
    const restored = await deps.restore(
      support.node, ctx.docker_container_id!, plan.summary.targetPaths,
      fileReadableStream(tarPath), caps.maxTotalBytes,
      { sha256: await sha256File(tarPath) });

    const fileLabel = options.fileName
      ? ` từ ${options.fileName.replace(/[^\w.\- ]+/g, '').slice(0, 80)}` : '';
    recordWorldEvent(ctx,
      `Đã nhập world .zip${fileLabel} (${restored.files} tệp vào ${plan.summary.targetPaths.join(', ')}); server đang dừng, bản an toàn trước nhập: ${safety.id.slice(0, 8)}`,
      options.now ?? Date.now());
    log.info('world.imported', {
      serviceId, files: restored.files, bytes: converted.bytes,
      targetPaths: plan.summary.targetPaths,
    });
    return {
      files: restored.files,
      bytes: restored.bytes,
      targetPaths: plan.summary.targetPaths,
      preImportBackupId: safety.id,
      wasRunning,
      summary: plan.summary,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (wroteFiles && safety) {
      /* Roll back to the pre-import safety backup. */
      try {
        progress.update({ phase: 'world-rollback' });
        const safetyFile = resolveBackupDownload(serviceId, safety.id, ctx.account_id);
        /* Rollback clears the full target set (not only the safety
           copy's included_paths): a dimension absent before the
           import but created by it must be removed again. The import
           itself only writes targetPaths derived from zip roots that
           are actually present, so it never clears an absent path.
           Absent-before paths go as clearPaths — the safety archive
           cannot contain them, so as restore paths they trip the
           agent coverage guard and no rollback happens at all. */
        const rollback = rollbackRestorePaths(safety, targetPaths);
        await deps.restore(
          support.node, ctx.docker_container_id!,
          rollback.paths,
          fileReadableStream(safetyFile.filePath),
          /* Restoring pre-existing data must not be quota-blocked:
             the old world may exceed the current disk cap (plan
             downgrade). The agent still applies its own ceiling. */
          200 * 1024 ** 3,
          { clearPaths: rollback.clearPaths,
            sha256: safety.sha256 ?? await sha256File(safetyFile.filePath) });
        log.error('world.import_failed', { serviceId, message });
        recordWorldEvent(ctx,
          `Nhập world thất bại; đã khôi phục lại dữ liệu trước nhập từ bản an toàn ${safety.id.slice(0, 8)}`,
          options.now ?? Date.now());
        throw new WorldImportError('failed',
          `Nhập world thất bại. Dữ liệu trước nhập đã được khôi phục từ bản an toàn ${safety.id.slice(0, 8)}.`,
          502);
      } catch (rollbackError) {
        if (rollbackError instanceof WorldImportError
          && rollbackError.message.includes('đã được khôi phục')) {
          throw rollbackError;
        }
        log.error('world.import_rollback_failed', {
          serviceId, message,
          rollbackMessage: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
        });
        recordWorldEvent(ctx,
          `Nhập world thất bại và khôi phục an toàn cũng lỗi; bản an toàn: ${safety.id.slice(0, 8)}`,
          options.now ?? Date.now());
        throw new WorldImportError('failed',
          `Nhập world thất bại. Khôi phục tự động không xong — dữ liệu trước nhập nằm ở bản sao lưu an toàn ${safety.id.slice(0, 8)}, hãy khôi phục bản đó trong mục Sao lưu.`,
          502);
      }
    }
    if (error instanceof WorldImportError) throw error;
    log.error('world.import_failed', { serviceId, message });
    throw new WorldImportError('failed',
      'Nhập world thất bại. Dữ liệu không đổi; thử lại sau hoặc liên hệ hỗ trợ.', 502);
  } finally {
    rmSync(tarPath, { force: true });
    inFlight.delete(serviceId);
    if (restoreLocked) {
      releaseRestoreLock(serviceId);
      // Safety-copy retention was a no-op under the lock; enforce now.
      pruneBackupsAfterRestore(serviceId);
    }
  }
}
