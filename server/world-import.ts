import { randomUUID } from 'node:crypto';
import {
  createWriteStream, existsSync, mkdirSync, readdirSync, rmSync, statSync,
  statfsSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { database } from './accounts';
import { getInfraNode, isValidServiceId, type InfraNode } from './shop';
import { isPayByPlayService, noteExternalPower } from './shop/sleep';
import {
  getAgentServerStatus, readAgentFile, restoreAgentBackupArchive,
  runAgentPower,
} from './mica-agent';
import {
  backupConfig, createServiceBackup, eggBackupPaths, fileReadableStream,
  parseDiskBytes, resolveBackupDownload, type ServiceBackup,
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
 * world directories kept), then the same pre-restore safety backup,
 * stop, agent restore and rollback-on-failure as backup restore /
 * .micasnap import. The server is left stopped.
 *
 * Java Minecraft only for now: Bedrock services and Bedrock world
 * zips get a plain refusal. The target folder follows the server's
 * level-name in server.properties (usually "world"); the safety
 * backup covers the egg paths plus the target paths, so a custom
 * level-name world is still rollback-safe.
 */

export interface WorldImportConfig {
  maxBytes: number;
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
    tmpDir: resolve(process.env.MICAHOST_WORLD_IMPORT_TMP_DIR?.trim()
      || join(backupConfig().dir, 'world-import-tmp')),
  };
}

function capsFor(cfg: WorldImportConfig, disk: string): WorldZipCaps {
  const diskBytes = parseDiskBytes(disk);
  return {
    ...DEFAULT_WORLD_ZIP_CAPS,
    maxFileBytes: cfg.maxBytes,
    maxTotalBytes: Math.min(200 * 1024 ** 3,
      Math.max(4 * 1024 ** 3, diskBytes || 0)),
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
  const node = getInfraNode(ctx.infra_node_id);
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

/* ------------------------------------------------------------------ */
/* Dependencies (injectable for tests, same pattern as micasnap)       */
/* ------------------------------------------------------------------ */

export interface WorldImportDeps {
  restore: (node: InfraNode, containerId: string, paths: string[],
    archive: ReadableStream<Uint8Array>, maxBytes?: number) =>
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

/** Target world folder from level-name; anything unusual falls back
 *  to "world" rather than guessing a path on the node. */
export function levelNameFromProperties(content: string | null): string {
  if (!content) return 'world';
  for (const line of content.split(/\r?\n/)) {
    const match = /^\s*level-name\s*=\s*(.+?)\s*$/.exec(line);
    if (!match) continue;
    const name = match[1].trim();
    if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)
      && !/(_nether|_the_end)$/i.test(name)
      && name !== '.' && name !== '..') {
      return name;
    }
    return 'world';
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
  mkdirSync(cfg.tmpDir, { recursive: true });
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
): Promise<string> {
  if (!body) {
    throw new WorldImportError('invalid', 'Chưa nhận được file .zip.', 400);
  }
  try { sweepWorldImportTmp(Date.now(), cfg); } catch { /* best-effort */ }
  try {
    const fsStat = statfsSync(existsSync(cfg.tmpDir) ? cfg.tmpDir : dirname(cfg.tmpDir));
    if (fsStat.bavail * fsStat.bsize < 1024 ** 3) {
      throw new WorldImportError('failed',
        'Đĩa máy chủ panel sắp đầy, tạm thời không nhận thêm file world. Vui lòng liên hệ hỗ trợ.', 409);
    }
  } catch (error) {
    if (error instanceof WorldImportError) throw error;
  }
  const filePath = tmpPath(cfg, '.upload.zip');
  const out = createWriteStream(filePath, { flags: 'wx', mode: 0o600 });
  let size = 0;
  try {
    const reader = body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > cfg.maxBytes) {
        await reader.cancel().catch(() => {});
        throw new WorldImportError('too-large',
          `File .zip vượt quá giới hạn ${Math.round(cfg.maxBytes / 1024 ** 3)} GiB.`, 413);
      }
      if (!out.write(value)) await new Promise<void>((r) => out.once('drain', r));
    }
    await new Promise<void>((resolveEnd, rejectEnd) => {
      out.on('error', rejectEnd);
      out.end(() => resolveEnd());
    });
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

    /* Safety copy covers egg paths + target paths (custom
       level-name), so rollback restores exactly what import replaces. */
    progress.update({
      phase: 'world-safety', filesDone: undefined, filesTotal: undefined,
      bytesDone: undefined, bytesTotal: undefined,
    });
    const safetyPaths = [...new Set([...support.paths, ...plan.summary.targetPaths])];
    try {
      safety = await deps.safetyBackup(serviceId, ctx.account_id, safetyPaths);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new WorldImportError('failed',
        `Chưa tạo được bản sao lưu an toàn nên đã hủy nhập world (dữ liệu chưa bị đụng): ${message.slice(0, 200)}`,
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
      fileReadableStream(tarPath), caps.maxTotalBytes);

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
        await deps.restore(
          support.node, ctx.docker_container_id!,
          safety.paths.length ? safety.paths : support.paths,
          fileReadableStream(safetyFile.filePath),
          capsFor(cfg, ctx.disk).maxTotalBytes);
        recordWorldEvent(ctx,
          `Nhập world thất bại (${message.slice(0, 160)}); đã khôi phục lại dữ liệu trước nhập từ bản an toàn ${safety.id.slice(0, 8)}`,
          options.now ?? Date.now());
        throw new WorldImportError('failed',
          `Nhập world thất bại: ${message.slice(0, 200)}. Dữ liệu trước nhập đã được khôi phục từ bản an toàn ${safety.id.slice(0, 8)}.`,
          502);
      } catch (rollbackError) {
        if (rollbackError instanceof WorldImportError
          && rollbackError.message.includes('đã được khôi phục')) {
          throw rollbackError;
        }
        recordWorldEvent(ctx,
          `Nhập world thất bại (${message.slice(0, 140)}) và khôi phục an toàn cũng lỗi; bản an toàn: ${safety.id.slice(0, 8)}`,
          options.now ?? Date.now());
        throw new WorldImportError('failed',
          `Nhập world thất bại: ${message.slice(0, 160)}. Khôi phục tự động không xong — dữ liệu trước nhập nằm ở bản sao lưu an toàn ${safety.id.slice(0, 8)}, hãy khôi phục bản đó trong mục Sao lưu.`,
          502);
      }
    }
    if (error instanceof WorldImportError) throw error;
    throw new WorldImportError('failed',
      `Nhập world thất bại: ${message.slice(0, 200)}`, 502);
  } finally {
    rmSync(tarPath, { force: true });
    inFlight.delete(serviceId);
    if (restoreLocked) releaseRestoreLock(serviceId);
  }
}
