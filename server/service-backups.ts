import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, createReadStream, createWriteStream, existsSync, fsyncSync, mkdirSync,
  openSync, readdirSync, renameSync, rmSync, statSync, statfsSync,
} from 'node:fs';
import type { Writable } from 'node:stream';
import { dirname, join, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { database } from './accounts';
import { parseSpecMb } from './pricing';
import { getInfraNodeWithToken, isValidServiceId, type InfraNode } from './shop';
import { ensureSleepSchema, isPayByPlayService, noteExternalPower, parseProductBilling } from './shop/sleep';
import { loadGameEggs } from './games-catalog';
import { codeEggById } from './code-hosting';
import {
  createAgentBackupArchive, getAgentServerStatus, restoreAgentBackupArchive, runAgentPower,
  sendAgentConsoleCommand, type RestoreArchiveOptions,
} from './mica-agent';
import { recordHeartbeat, recordHeartbeatError } from './heartbeat';
import { createLogger } from './logger';
import { recordBackupOutcome, recordSchedulerRun } from './metrics';
import {
  getOpOutcome, getOpProgress, withOpProgress, type OpProgressHandle,
  type OpProgressRecord,
} from './op-progress';
import {
  RESTORE_IN_PROGRESS_MESSAGE, acquireRestoreLock, isRestoreInProgress, releaseRestoreLock,
  restoreLockHeld,
} from './service-locks';

export { isRestoreInProgress };

const log = createLogger({ component: 'service-backups' });

/**
 * Per-service game/code file backups (ops gap from docs/deploy.md §9).
 *
 * Model: the Mica Agent on the node streams a tar.gz of the egg's
 * `mica.files.backupPaths` (agent /backup/archive); the panel stores the
 * artifact under MICAHOST_BACKUP_DIR/<serviceId>/<backupId>.tar.gz plus a
 * metadata row (kind, size, sha256, status, offsite state). Restore stops
 * the container, takes a pre-restore safety backup, then streams the
 * artifact back to the agent (/backup/restore), which validates the whole
 * archive before touching live files. The server is left stopped.
 *
 * Kinds + retention (env-configurable):
 *   scheduled   — scheduler, every MICAHOST_BACKUP_INTERVAL_HOURS (24),
 *                 keep MICAHOST_BACKUP_KEEP_SCHEDULED (3), prune oldest.
 *   manual      — customer-triggered, slots = order ptero_backups snapshot
 *                 (fallback MICAHOST_BACKUP_MANUAL_SLOTS=3); never auto-pruned, the
 *                 customer deletes to free a slot. Cooldown between manual
 *                 creates (MICAHOST_BACKUP_MANUAL_COOLDOWN_MINUTES=10).
 *   pre-restore — safety copy before a restore/import, keep
 *                 MICAHOST_BACKUP_KEEP_PRE_RESTORE (3) newest; pruned
 *                 after the restore lock is released (pruning under
 *                 the lock is a no-op, so without that step safety
 *                 copies accumulated without bound).
 * Byte quota per service: total ready bytes <= clamp(disk * factor, 4GiB,
 * 200GiB), factor MICAHOST_BACKUP_QUOTA_DISK_FACTOR (4). A single archive
 * is also capped by the agent (MICA_AGENT_BACKUP_MAX_BYTES).
 *
 * Only mica-agent nodes support file backups (the Docker-driver core has
 * no archive mechanism); other services surface `supported: false` in the
 * panel and are skipped by the scheduler. Terminated services keep no
 * backups: downloads refuse immediately and the tick purges rows+files
 * (bughunt32). Suspended/expired services are
 * never scheduled; sleeping services are skipped unless their last
 * scheduled backup is >3 intervals old (then backed up in place, without
 * waking — files are static while asleep).
 *
 * Offsite: when MICAHOST_BACKUP_OFFSITE_CMD is set it runs via `sh -c`
 * after each successful backup with MICAHOST_BACKUP_ARTIFACT/_ID/
 * _SERVICE_ID/_SHA256/_SIZE_BYTES/_KIND in the environment — point it at
 * rclone/restic (docs/deploy.md §5). Result is recorded per backup.
 */

export type BackupKind = 'scheduled' | 'manual' | 'pre-restore';
export type BackupStatus = 'running' | 'ready' | 'failed';
export type OffsiteStatus = 'none' | 'pending' | 'ok' | 'failed';

export interface ServiceBackup {
  id: string;
  service_id: string;
  account_id: number;
  kind: BackupKind;
  status: BackupStatus;
  size_bytes: number;
  sha256: string | null;
  paths: string[];
  included_paths: string[];
  skipped_paths: string[];
  entries: number;
  error: string | null;
  offsite_status: OffsiteStatus;
  offsite_error: string | null;
  offsite_attempts: number;
  offsite_next_retry_at: number | null;
  created_at: number;
  completed_at: number | null;
}

/**
 * Split a safety backup into restore paths vs clear-only paths for an
 * import rollback. `paths` is the full set the import could touch;
 * `included_paths` is what actually existed (and is in the archive).
 * A path absent before the import but created by it must be cleared
 * again, yet the archive cannot contain it — passing it as a restore
 * path trips the agent's coverage guard (bughunt19) and the whole
 * rollback fails (regression đợt 20). Legacy rows without
 * included_paths keep the old all-restore-paths behaviour.
 */
export function rollbackRestorePaths(
  safety: Pick<ServiceBackup, 'paths' | 'included_paths'>,
  fallbackPaths: string[],
): { paths: string[]; clearPaths: string[] } {
  const full = safety.paths.length ? safety.paths : fallbackPaths;
  if (!safety.included_paths.length) return { paths: full, clearPaths: [] };
  const paths = safety.included_paths;
  const clearPaths = full.filter((path) => !paths.some(
    (included) => path === included || path.startsWith(`${included}/`)));
  return { paths, clearPaths };
}

export class BackupError extends Error {
  constructor(
    public code: 'not-found' | 'unsupported' | 'inactive' | 'quota' | 'cooldown'
      | 'conflict' | 'forbidden' | 'failed',
    message: string,
    public status = 409,
  ) {
    super(message);
  }
}

export interface BackupConfig {
  dir: string;
  intervalMs: number;
  keepScheduled: number;
  keepPreRestore: number;
  manualSlotsFallback: number;
  manualCooldownMs: number;
  quotaDiskFactor: number;
  concurrency: number;
  /** Global panel-disk cap across all services (0 = off). */
  globalMaxBytes: number;
  offsiteCmd: string;
  offsiteTimeoutMs: number;
}

const envInt = (name: string, fallback: number, min: number, max: number) => {
  const raw = Number(process.env[name] ?? Number.NaN);
  return Number.isFinite(raw) ? Math.min(max, Math.max(min, Math.trunc(raw))) : fallback;
};

export function backupConfig(): BackupConfig {
  return {
    dir: resolve(process.env.MICAHOST_BACKUP_DIR?.trim() || join('data', 'backups')),
    intervalMs: envInt('MICAHOST_BACKUP_INTERVAL_HOURS', 24, 1, 24 * 30) * 3_600_000,
    keepScheduled: envInt('MICAHOST_BACKUP_KEEP_SCHEDULED', 3, 1, 30),
    keepPreRestore: envInt('MICAHOST_BACKUP_KEEP_PRE_RESTORE', 3, 1, 10),
    manualSlotsFallback: envInt('MICAHOST_BACKUP_MANUAL_SLOTS', 3, 1, 20),
    manualCooldownMs: envInt('MICAHOST_BACKUP_MANUAL_COOLDOWN_MINUTES', 10, 0, 24 * 60) * 60_000,
    quotaDiskFactor: envInt('MICAHOST_BACKUP_QUOTA_DISK_FACTOR', 4, 1, 50),
    concurrency: envInt('MICAHOST_BACKUP_CONCURRENCY', 2, 1, 8),
    globalMaxBytes: envInt('MICAHOST_BACKUP_GLOBAL_MAX_GIB', 0, 0, 100_000) * 1024 ** 3,
    offsiteCmd: process.env.MICAHOST_BACKUP_OFFSITE_CMD?.trim() ?? '',
    offsiteTimeoutMs: envInt('MICAHOST_BACKUP_OFFSITE_TIMEOUT_MINUTES', 30, 1, 24 * 60) * 60_000,
  };
}

/* ------------------------------------------------------------------ */
/* Schema                                                              */
/* ------------------------------------------------------------------ */

let schemaReadyFor: ReturnType<typeof database> | null = null;
export function ensureBackupSchema(db: ReturnType<typeof database>) {
  if (schemaReadyFor === db) return;
  db.run(`
    CREATE TABLE IF NOT EXISTS service_backups (
      id TEXT PRIMARY KEY,
      service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
      account_id INTEGER NOT NULL REFERENCES accounts(id),
      kind TEXT NOT NULL CHECK (kind IN ('scheduled', 'manual', 'pre-restore')),
      status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'ready', 'failed')),
      size_bytes INTEGER NOT NULL DEFAULT 0,
      sha256 TEXT,
      paths_json TEXT NOT NULL DEFAULT '[]',
      included_json TEXT NOT NULL DEFAULT '[]',
      skipped_json TEXT NOT NULL DEFAULT '[]',
      entries INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      offsite_status TEXT NOT NULL DEFAULT 'none' CHECK (offsite_status IN ('none', 'pending', 'ok', 'failed')),
      offsite_error TEXT,
      offsite_attempts INTEGER NOT NULL DEFAULT 0,
      offsite_next_retry_at INTEGER,
      created_at INTEGER NOT NULL,
      completed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS service_backups_service ON service_backups(service_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS service_backups_status ON service_backups(status, created_at DESC);
  `);
  // Đợt 23: offsite failures used to be terminal — the scheduler only
  // re-kicked 'pending', so one rclone outage lost the offsite copy
  // forever. Retry bookkeeping columns (migration for existing DBs).
  const backupCols = db.query<{ name: string }, []>(
    'PRAGMA table_info(service_backups)').all();
  if (!backupCols.some((c) => c.name === 'offsite_attempts')) {
    db.run('ALTER TABLE service_backups ADD COLUMN offsite_attempts INTEGER NOT NULL DEFAULT 0');
  }
  if (!backupCols.some((c) => c.name === 'offsite_next_retry_at')) {
    db.run('ALTER TABLE service_backups ADD COLUMN offsite_next_retry_at INTEGER');
  }
  // L10 (bughunt11): cross-process claim — at most one running backup
  // per service, enforced by the DB, not an in-process Set. Legacy
  // duplicate running rows: keep newest, fail the rest first.
  db.exec(`
    UPDATE service_backups SET status = 'failed',
      error = 'Trùng bản sao lưu đang chạy (dọn khi nâng cấp)', completed_at = created_at
    WHERE status = 'running' AND id NOT IN (
      SELECT id FROM service_backups b WHERE b.status = 'running'
        AND b.created_at = (SELECT MAX(created_at) FROM service_backups
          WHERE service_id = b.service_id AND status = 'running'));
    CREATE UNIQUE INDEX IF NOT EXISTS service_backups_one_running
      ON service_backups(service_id) WHERE status = 'running';
  `);
  schemaReadyFor = db;
}

interface BackupRow extends Omit<ServiceBackup, 'paths' | 'included_paths' | 'skipped_paths'> {
  paths_json: string;
  included_json: string;
  skipped_json: string;
}

const parsePaths = (json: string): string[] => {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === 'string') : [];
  } catch {
    return [];
  }
};

const toBackup = (row: BackupRow): ServiceBackup => {
  const { paths_json, included_json, skipped_json, ...rest } = row;
  return {
    ...rest,
    paths: parsePaths(paths_json),
    included_paths: parsePaths(included_json),
    skipped_paths: parsePaths(skipped_json),
  };
};

/* ------------------------------------------------------------------ */
/* Service context: egg paths, quota, support                          */
/* ------------------------------------------------------------------ */

interface ServiceCtx {
  id: string;
  account_id: number;
  status: string;
  panel_type: string;
  product_name: string;
  disk: string;
  expires_at: number;
  docker_container_id: string | null;
  infra_node_id: string | null;
  created_at: number;
  provision_config: string | null;
  ptero_backups: number;
}

function serviceCtx(db: ReturnType<typeof database>, serviceId: string): ServiceCtx | null {
  if (!isValidServiceId(serviceId)) return null;
  // Bughunt32: manual slots are the ORDER snapshot (o.ptero_backups,
  // updated on upgrade), not the live catalog product — editing a
  // plan's slots must not retroactively change bought services.
  return db.query<ServiceCtx, [string]>(`
    SELECT s.id, s.account_id, s.status, s.panel_type, s.product_name, s.disk,
      s.expires_at, s.docker_container_id, s.infra_node_id, s.created_at,
      cp.provision_config, COALESCE(o.ptero_backups, 0) AS ptero_backups
    FROM services s
    JOIN orders o ON o.id = s.order_id
    LEFT JOIN catalog_products cp ON cp.id = o.product_id
    WHERE s.id = ?`).get(serviceId) ?? null;
}

/** Egg backup paths for a service (game egg or code egg), .env filtered. */
export function eggBackupPaths(ctx: Pick<ServiceCtx, 'provision_config'>): { eggId: string | null; category: string | null; paths: string[] } {
  let eggId: string | null = null;
  let codeEggId: string | null = null;
  try {
    const cfg = JSON.parse(ctx.provision_config ?? '{}') as Record<string, unknown>;
    if (typeof cfg.eggId === 'string') eggId = cfg.eggId;
    if (typeof cfg.codeEggId === 'string') codeEggId = cfg.codeEggId;
  } catch { /* malformed config = no egg */ }
  const egg = (eggId ? loadGameEggs().find((e) => e.id === eggId) : null)
    ?? codeEggById(codeEggId)
    ?? (codeEggId ? loadGameEggs().find((e) => e.id === codeEggId) : null);
  if (!egg) return { eggId: eggId ?? codeEggId, category: null, paths: [] };
  const paths = (egg.mica?.files?.backupPaths ?? [])
    .filter((p) => typeof p === 'string' && p && !p.startsWith('/') && !p.split('/').includes('..'))
    .filter((p) => !/(^|\/)\.env($|\.)/.test(p));
  return { eggId: egg.id, category: egg.mica?.category ?? null, paths };
}

export function parseDiskBytes(disk: string): number {
  // Bughunt52: same number provisioning applies (parseSpecMb handles
  // "2x20 GB", decimal commas, TB/MB). The old first-number parse
  // sized backup quota / restore / snap / world caps off 2 GB for a
  // "2x20 GB" plan provisioned with 40 GB.
  return parseSpecMb(disk ?? '', 0) * 1024 * 1024;
}

export function backupQuotaBytes(ctx: Pick<ServiceCtx, 'disk'>, cfg = backupConfig()): number {
  const diskBytes = parseDiskBytes(ctx.disk);
  const scaled = diskBytes > 0 ? diskBytes * cfg.quotaDiskFactor : 0;
  return Math.min(200 * 1024 ** 3, Math.max(4 * 1024 ** 3, scaled));
}

export function manualSlots(ctx: Pick<ServiceCtx, 'ptero_backups'>, cfg = backupConfig()): number {
  return ctx.ptero_backups > 0 ? Math.min(20, ctx.ptero_backups) : cfg.manualSlotsFallback;
}

interface SupportInfo {
  supported: boolean;
  reason: 'ok' | 'not-game' | 'unlinked' | 'node-missing' | 'node-disabled' | 'not-agent' | 'no-egg-paths';
  node: InfraNode | null;
  eggId: string | null;
  category: string | null;
  paths: string[];
}

function supportInfo(ctx: ServiceCtx): SupportInfo {
  const { eggId, category, paths } = eggBackupPaths(ctx);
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

const artifactPath = (cfg: BackupConfig, serviceId: string, backupId: string) =>
  join(cfg.dir, serviceId, `${backupId}.tar.gz`);

function assertArtifactInside(cfg: BackupConfig, filePath: string) {
  const resolved = resolve(filePath);
  if (!resolved.startsWith(resolve(cfg.dir) + sep)) {
    throw new BackupError('failed', 'Đường dẫn bản sao lưu không hợp lệ.', 500);
  }
  return resolved;
}

/* Đợt 23: durability — a 'ready' row must not point at a torn
   archive after a panel crash/power loss. fsync the tmp file before
   the rename and the directory after it (pattern: db-backup.ts).
   Non-POSIX filesystems cannot fsync dirs; those errnos are ignored,
   real write errors (ENOSPC/EIO) fail the backup instead. */
function fsyncPath(path: string) {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EINVAL' && code !== 'ENOTSUP' && code !== 'EPERM') throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Pump a readable into a writable with the write-error handler
 * attached IMMEDIATELY (đợt 23): ENOSPC mid-stream used to emit an
 * unhandled 'error' (handler was only attached at end-of-stream),
 * crashing/hanging the panel and stranding the row 'running' for
 * 3h. A pending drain/read rejects with the stream error instead.
 * `onChunk` runs before each write (quota/disk checks, hashing);
 * throwing from it cancels the source and destroys the sink.
 */
export async function pumpToWritable(
  stream: ReadableStream<Uint8Array>,
  out: Writable,
  onChunk?: (value: Uint8Array, size: number) => Promise<void> | void,
): Promise<number> {
  let streamError: Error | null = null;
  let rejectPending: ((error: Error) => void) | null = null;
  out.on('error', (error) => {
    streamError = error;
    rejectPending?.(error);
    rejectPending = null;
  });
  const reader = stream.getReader();
  let size = 0;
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
      await onChunk?.(value!, size);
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
    throw error;
  }
}

function recordBackupEvent(db: ReturnType<typeof database>, ctx: ServiceCtx, note: string, now: number) {
  try {
    db.query(`INSERT INTO service_events (service_id, actor_account_id, event_type, from_status, to_status, note, created_at)
      VALUES (?, NULL, 'status', ?, ?, ?, ?)`).run(ctx.id, ctx.status, ctx.status, note.slice(0, 400), now);
  } catch { /* events are best-effort */ }
}

/* ------------------------------------------------------------------ */
/* Dependencies (injectable for tests, same pattern as sleep)           */
/* ------------------------------------------------------------------ */

export interface BackupDeps {
  archive: (node: InfraNode, containerId: string, paths: string[]) => Promise<{
    stream: ReadableStream<Uint8Array>; included: string[]; skipped: string[]; entries: number;
  }>;
  restore: (node: InfraNode, containerId: string, paths: string[], archive: ReadableStream<Uint8Array>, maxBytes?: number, options?: RestoreArchiveOptions) => Promise<{ files: number; dirs: number; bytes: number }>;
  inspectRunning: (node: InfraNode, containerId: string) => Promise<boolean>;
  power: (node: InfraNode, containerId: string, action: 'start' | 'stop') => Promise<void>;
  consoleCommand: (node: InfraNode, containerId: string, command: string) => Promise<void>;
  offsite: (cmd: string, env: Record<string, string>, timeoutMs: number) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
}

const defaultDeps: BackupDeps = {
  archive: createAgentBackupArchive,
  restore: restoreAgentBackupArchive,
  inspectRunning: async (node, containerId) => (await getAgentServerStatus(node, containerId)).running,
  power: (node, containerId, action) => runAgentPower(node, containerId, action),
  consoleCommand: sendAgentConsoleCommand,
  offsite: runOffsiteCommand,
  sleep: (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)),
};

/** Run the operator-configured offsite hook. The command is trusted
 *  operator config (env), never customer input; artifact details travel
 *  via environment variables so no shell quoting of paths is needed. */
export function runOffsiteCommand(cmd: string, env: Record<string, string>, timeoutMs: number): Promise<void> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn('sh', ['-c', cmd], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const collect = (chunk: Buffer) => { output = (output + chunk.toString('utf8')).slice(-2000); };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectRun(new Error(`offsite hook timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.on('error', (error) => { clearTimeout(timer); rejectRun(error); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolveRun();
      else rejectRun(new Error(`offsite hook exited ${code}: ${output.trim().slice(-500)}`));
    });
  });
}

const offsiteInFlight = new Map<string, Promise<void>>();
/** Test/ops helper: resolves when a backup's offsite hook settles. */
export function whenOffsiteSettled(backupId: string): Promise<void> {
  return offsiteInFlight.get(backupId) ?? Promise.resolve();
}

/* Đợt 23: bounded offsite retry — backoff after attempts 1..4,
   give up after OFFSITE_MAX_ATTEMPTS total attempts. */
export const OFFSITE_MAX_ATTEMPTS = 5;
const OFFSITE_RETRY_DELAYS_MS = [15 * 60_000, 3_600_000, 6 * 3_600_000, 6 * 3_600_000];

async function runOffsiteHook(
  backup: ServiceBackup, cfg: BackupConfig, deps: BackupDeps, now = Date.now(),
): Promise<void> {
  const db = database();
  ensureBackupSchema(db);
  if (!cfg.offsiteCmd) {
    db.query("UPDATE service_backups SET offsite_status = 'none' WHERE id = ?").run(backup.id);
    return;
  }
  /* Claim atomically: web+API schedulers re-kicking the same failed
     row must not run the hook twice concurrently. While pending,
     offsite_next_retry_at doubles as the claim lease (hook timeout
     + slack); an orphaned pending row becomes claimable again only
     after that lease expires. Legacy failed rows (attempts=0, no
     retry time) are due immediately. */
  const claimed = db.query(
    `UPDATE service_backups SET offsite_status = 'pending', offsite_error = NULL,
       offsite_attempts = offsite_attempts + 1, offsite_next_retry_at = ?
     WHERE id = ? AND status = 'ready' AND offsite_attempts < ?
       AND (offsite_status = 'none'
         OR (offsite_status IN ('pending', 'failed')
           AND (offsite_next_retry_at IS NULL OR offsite_next_retry_at <= ?)))`,
  ).run(Math.max(now, Date.now()) + cfg.offsiteTimeoutMs + 60_000, backup.id, OFFSITE_MAX_ATTEMPTS, now);
  if (!claimed.changes) return;
  const attempts = db.query<{ offsite_attempts: number }, [string]>(
    'SELECT offsite_attempts FROM service_backups WHERE id = ?',
  ).get(backup.id)?.offsite_attempts ?? 1;
  const env = {
    MICAHOST_BACKUP_ARTIFACT: artifactPath(cfg, backup.service_id, backup.id),
    MICAHOST_BACKUP_ID: backup.id,
    MICAHOST_BACKUP_SERVICE_ID: backup.service_id,
    MICAHOST_BACKUP_SHA256: backup.sha256 ?? '',
    MICAHOST_BACKUP_SIZE_BYTES: String(backup.size_bytes),
    MICAHOST_BACKUP_KIND: backup.kind,
  };
  try {
    await deps.offsite(cfg.offsiteCmd, env, cfg.offsiteTimeoutMs);
    db.query(
      "UPDATE service_backups SET offsite_status = 'ok', offsite_error = NULL, offsite_next_retry_at = NULL WHERE id = ?",
    ).run(backup.id);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.error('backup.offsite_failed', { backupId: backup.id, serviceId: backup.service_id, message });
    const delay = OFFSITE_RETRY_DELAYS_MS[attempts - 1];
    const nextRetryAt = attempts < OFFSITE_MAX_ATTEMPTS && delay !== undefined
      ? now + delay
      : null;
    db.query(
      'UPDATE service_backups SET offsite_status = ?, offsite_error = ?, offsite_next_retry_at = ? WHERE id = ?',
    ).run('failed', message.slice(0, 500), nextRetryAt, backup.id);
  }
}

/* Offsite hooks are operator shell commands (typically rclone):
   unbounded kick-off meant every completed backup spawned one
   immediately — a scheduled tick finishing 50 backups, or manual
   creates across services, launched 50 concurrent uploaders
   saturating panel CPU/bandwidth/disk for up to the hook timeout
   (30m default). Bound concurrency with a FIFO queue; overflow
   stays 'pending' in the DB and the scheduler re-kicks it. */
const OFFSITE_MAX_CONCURRENT = 2;
const OFFSITE_MAX_QUEUED = 200;
let offsiteActive = 0;
const offsiteWaiters: Array<() => void> = [];

function kickOffsite(backup: ServiceBackup, cfg: BackupConfig, deps: BackupDeps, now = Date.now()) {
  if (offsiteInFlight.has(backup.id)) return;
  if (cfg.offsiteCmd && offsiteWaiters.length >= OFFSITE_MAX_QUEUED) {
    // Leave the row pending for the scheduler's re-kick instead of
    // growing an unbounded in-memory queue behind a dead remote.
    try {
      ensureBackupSchema(database());
      database().query(
        "UPDATE service_backups SET offsite_status = 'pending' WHERE id = ? AND status = 'ready'",
      ).run(backup.id);
    } catch { /* scheduler re-kick is best-effort */ }
    return;
  }
  const promise = (async () => {
    if (offsiteActive >= OFFSITE_MAX_CONCURRENT) {
      await new Promise<void>((resolve) => offsiteWaiters.push(resolve));
    } else {
      offsiteActive += 1;
    }
    try {
      await runOffsiteHook(backup, cfg, deps, now);
    } finally {
      const next = offsiteWaiters.shift();
      if (next) next(); // slot transfers; offsiteActive unchanged
      else offsiteActive -= 1;
    }
  })().catch((error) => {
    log.error('backup.offsite_error', { err: error });
  });
  offsiteInFlight.set(backup.id, promise);
  void promise.finally(() => {
    if (offsiteInFlight.get(backup.id) === promise) offsiteInFlight.delete(backup.id);
  });
}

/* ------------------------------------------------------------------ */
/* Listing / status                                                    */
/* ------------------------------------------------------------------ */

export interface BackupStatusInfo {
  supported: boolean;
  reason: SupportInfo['reason'];
  eggId: string | null;
  paths: string[];
  backups: ServiceBackup[];
  manualSlots: number;
  manualUsed: number;
  quotaBytes: number;
  usedBytes: number;
  keepScheduled: number;
  intervalHours: number;
  lastScheduledAt: number | null;
  nextScheduledAt: number | null;
  cooldownUntil: number | null;
  offsiteConfigured: boolean;
  /** Live create/restore phase for the panel task tray (advisory). */
  opProgress: OpProgressRecord | null;
  /** Terminal outcome of the last finished op, kept 10 min (M1). */
  opOutcome: OpProgressRecord | null;
}

export function listServiceBackups(serviceId: string): ServiceBackup[] {
  const db = database();
  ensureBackupSchema(db);
  return db.query<BackupRow, [string]>(
    'SELECT * FROM service_backups WHERE service_id = ? ORDER BY created_at DESC, id DESC LIMIT 100',
  ).all(serviceId).map(toBackup);
}

interface BackupAggregates {
  readyBytes: number;
  manualReady: number;
  running: boolean;
  lastManualAt: number | null;
  lastScheduled: { created_at: number; status: BackupStatus } | null;
  lastReadyScheduledAt: number | null;
}

/** Whole-table aggregates for quota/slot/cooldown/status. The display
 *  list is capped at 100 rows; deriving quota or slots from it went
 *  blind once a service had >100 rows (old ready bytes stopped
 *  counting, manual slots looked free). */
function backupAggregates(db: ReturnType<typeof database>, serviceId: string): BackupAggregates {
  ensureBackupSchema(db);
  const agg = db.query<{
    ready_bytes: number; manual_ready: number; running: number;
    last_manual_at: number | null; last_ready_scheduled_at: number | null;
  }, [string]>(`
    SELECT
      COALESCE(SUM(CASE WHEN status = 'ready' THEN size_bytes ELSE 0 END), 0) AS ready_bytes,
      COALESCE(SUM(status = 'ready' AND kind = 'manual'), 0) AS manual_ready,
      COALESCE(SUM(status = 'running'), 0) AS running,
      MAX(CASE WHEN kind = 'manual' AND status <> 'failed' THEN created_at END) AS last_manual_at,
      MAX(CASE WHEN kind = 'scheduled' AND status = 'ready' THEN created_at END) AS last_ready_scheduled_at
    FROM service_backups WHERE service_id = ?`).get(serviceId)!;
  const lastScheduled = db.query<{ created_at: number; status: BackupStatus }, [string]>(
    `SELECT created_at, status FROM service_backups
     WHERE service_id = ? AND kind = 'scheduled'
     ORDER BY created_at DESC, id DESC LIMIT 1`).get(serviceId) ?? null;
  return {
    readyBytes: agg.ready_bytes,
    manualReady: agg.manual_ready,
    running: agg.running > 0,
    lastManualAt: agg.last_manual_at,
    lastScheduled,
    lastReadyScheduledAt: agg.last_ready_scheduled_at,
  };
}

/** Bytes the post-create retention prune will free for scheduled
 *  backups beyond keep-1, computed over the whole table. */
function prunableScheduledBytes(
  db: ReturnType<typeof database>, serviceId: string, keepScheduled: number,
): number {
  return db.query<{ total: number }, [string, number]>(`
    SELECT COALESCE(SUM(size_bytes), 0) AS total FROM (
      SELECT size_bytes FROM service_backups
      WHERE service_id = ? AND kind = 'scheduled' AND status = 'ready'
      ORDER BY created_at DESC, id DESC
      LIMIT -1 OFFSET ?)`)
    .get(serviceId, Math.max(0, keepScheduled - 1))?.total ?? 0;
}

/* Đợt 23: global cap counts ready + RUNNING progress bytes. Running
   rows record size_bytes at the 64MiB cadence, so a concurrent
   create in the other process (web vs API) is visible instead of
   both passing a ready-only check and overshooting together.
   `excludeId` avoids double-counting the caller's own archive
   (its full in-memory size is added by the caller). */
function globalBackupBytes(db: ReturnType<typeof database>, excludeId?: string): number {
  return db.query<{ total: number }, [string]>(
    `SELECT COALESCE(SUM(size_bytes), 0) AS total FROM service_backups
     WHERE status IN ('ready', 'running') AND id <> ?`,
  ).get(excludeId ?? '')?.total ?? 0;
}

export function getBackupStatus(serviceId: string, now = Date.now()): BackupStatusInfo | null {
  const db = database();
  ensureBackupSchema(db);
  const ctx = serviceCtx(db, serviceId);
  if (!ctx) return null;
  const cfg = backupConfig();
  const support = supportInfo(ctx);
  // Bughunt32: a terminated service's backups are retention-dead
  // (7-day window over, abuse termination, session world deleted) —
  // never list them again; the scheduler purge removes rows+files.
  const backups = ctx.status === 'terminated' ? [] : listServiceBackups(serviceId);
  const agg = backupAggregates(db, serviceId);
  const lastScheduled = agg.lastScheduled;
  // L12: a FAILED manual attempt must not burn the cooldown.
  const cooldownUntil = agg.lastManualAt !== null && cfg.manualCooldownMs > 0
    ? agg.lastManualAt + cfg.manualCooldownMs
    : null;
  // Ux9: next-auto must mirror the scheduler, not just last+interval —
  // suspended/expired/unsupported services are never scheduled (the
  // panel showed a next run in the past), a failed attempt retries
  // after 1h, and a fresh service is due at the next tick.
  // Bughunt33: sleeping/stopping/waking services are also skipped
  // until the last ready scheduled backup (or service creation) is
  // 3 intervals old (selectDueBackups) — the panel promised a backup
  // in ~24h that the scheduler would not run for up to ~3 days.
  ensureSleepSchema(db);
  const sleepState = db.query<{ state: string }, [string]>(
    'SELECT state FROM service_sleep_settings WHERE service_id = ?',
  ).get(serviceId)?.state ?? null;
  const lastReadyScheduledAt = agg.lastReadyScheduledAt;
  const awakeNext = !lastScheduled
    ? now
    : lastScheduled.status === 'failed'
      ? lastScheduled.created_at + 3_600_000
      : lastScheduled.created_at + cfg.intervalMs;
  const sleeping = sleepState === 'sleeping' || sleepState === 'stopping'
    || sleepState === 'waking';
  const nextScheduledAt = !support.supported || !operable(ctx, now)
    ? null
    : sleeping
      ? Math.max(awakeNext,
        (lastReadyScheduledAt ?? ctx.created_at) + cfg.intervalMs * 3)
      : awakeNext;
  return {
    supported: support.supported,
    reason: support.reason,
    eggId: support.eggId,
    paths: support.paths,
    // Ux9: raw agent/offsite errors carry server paths and hook output;
    // they stay in the DB for the admin summary, never in the customer
    // payload (the panel renders plain localized failure copy).
    backups: backups.map((b) => ({ ...b, error: null, offsite_error: null })),
    manualSlots: manualSlots(ctx, cfg),
    manualUsed: agg.manualReady,
    quotaBytes: backupQuotaBytes(ctx, cfg),
    usedBytes: agg.readyBytes,
    keepScheduled: cfg.keepScheduled,
    intervalHours: Math.round(cfg.intervalMs / 3_600_000),
    lastScheduledAt: lastScheduled?.created_at ?? null,
    nextScheduledAt,
    cooldownUntil: cooldownUntil && cooldownUntil > now ? cooldownUntil : null,
    offsiteConfigured: Boolean(cfg.offsiteCmd),
    opProgress: getOpProgress(serviceId),
    opOutcome: getOpOutcome(serviceId),
  };
}

function getBackupRow(db: ReturnType<typeof database>, backupId: string): ServiceBackup | null {
  ensureBackupSchema(db);
  if (!/^[0-9a-f-]{36}$/i.test(backupId)) return null;
  const row = db.query<BackupRow, [string]>('SELECT * FROM service_backups WHERE id = ?').get(backupId);
  return row ? toBackup(row) : null;
}

/* ------------------------------------------------------------------ */
/* Create                                                              */
/* ------------------------------------------------------------------ */

const inFlightServices = new Set<string>();

function operable(ctx: ServiceCtx, now: number): boolean {
  if (ctx.status !== 'active') return false;
  return ctx.expires_at > now || isPayByPlayService(ctx.id);
}

export interface CreateBackupOptions {
  accountId?: number; // owner check for manual/restore paths
  now?: number;
  deps?: BackupDeps;
  /** Skip cooldown/slot checks (pre-restore safety copy). */
  bypassLimits?: boolean;
  /** Internal: this create IS the pre-restore safety copy of the
   *  restore holding the lock (M4); external creates are refused. */
  fromRestore?: boolean;
  /** Internal: archive these paths instead of the egg backup paths.
   *  World import uses it so the safety copy also covers a custom
   *  level-name world folder the egg paths do not name; the row
   *  records them, so restore/rollback cover exactly the same set. */
  pathsOverride?: string[];
}

export async function createServiceBackup(
  serviceId: string,
  kind: BackupKind,
  options: CreateBackupOptions = {},
): Promise<ServiceBackup> {
  /* Deferred: the record appears only once validation passed and the
     archive work starts, so a rejected create (cooldown/quota/conflict)
     never flashes over a running restore (bughunt12 L10). */
  return withOpProgress(serviceId,
    { kind: 'backup-create', phase: 'backup-create', label: kind },
    (progress) => createServiceBackupInner(serviceId, kind, options, progress),
    { deferUntilUpdate: true });
}

async function createServiceBackupInner(
  serviceId: string,
  kind: BackupKind,
  options: CreateBackupOptions,
  progress: OpProgressHandle,
): Promise<ServiceBackup> {
  const db = database();
  ensureBackupSchema(db);
  const now = options.now ?? Date.now();
  const deps = options.deps ?? defaultDeps;
  const cfg = backupConfig();
  const ctx = serviceCtx(db, serviceId);
  if (!ctx) throw new BackupError('not-found', 'Không tìm thấy dịch vụ.', 404);
  if (options.accountId !== undefined && options.accountId !== ctx.account_id) {
    throw new BackupError('forbidden', 'Bản sao lưu thuộc về tài khoản khác.', 403);
  }
  if (!operable(ctx, now)) {
    throw new BackupError('inactive', 'Dịch vụ chưa hoạt động, đã hết hạn hoặc đang bị tạm ngưng.', 423);
  }
  const support = supportInfo(ctx);
  if (!support.supported || !support.node || !ctx.docker_container_id) {
    throw new BackupError('unsupported',
      'Sao lưu tệp chỉ hỗ trợ server trên node Mica Agent với egg có đường dẫn sao lưu.', 409);
  }
  const archivePaths = options.pathsOverride?.length
    ? [...new Set(options.pathsOverride.filter((path) =>
      typeof path === 'string' && path && path.length <= 512
      && !path.startsWith('/') && !path.includes('\\')
      && !path.split('/').some((segment) => !segment || segment === '.' || segment === '..')
      && !/(^|\/)\.env($|\.)/.test(path)))]
    : support.paths;
  if (!archivePaths.length) {
    throw new BackupError('unsupported',
      'Sao lưu tệp chỉ hỗ trợ server trên node Mica Agent với egg có đường dẫn sao lưu.', 409);
  }
  if (isRestoreInProgress(serviceId) && !options.fromRestore) {
    throw new BackupError('conflict', RESTORE_IN_PROGRESS_MESSAGE, 409);
  }
  if (inFlightServices.has(serviceId)) {
    throw new BackupError('conflict', 'Đang có một bản sao lưu đang chạy cho server này.', 409);
  }
  const agg = backupAggregates(db, serviceId);
  if (agg.running) {
    throw new BackupError('conflict', 'Đang có một bản sao lưu đang chạy cho server này.', 409);
  }
  // Scheduled backups beyond keep-1 are pruned right after this create,
  // so they must not block it via the byte quota (deadlock otherwise).
  const prunableBytes = kind === 'scheduled'
    ? prunableScheduledBytes(db, serviceId, cfg.keepScheduled)
    : 0;
  const usedBytes = agg.readyBytes - prunableBytes;
  const quota = backupQuotaBytes(ctx, cfg);
  if (kind === 'manual' && !options.bypassLimits) {
    const slots = manualSlots(ctx, cfg);
    if (agg.manualReady >= slots) {
      throw new BackupError('quota',
        `Đã dùng hết ${slots} ô sao lưu thủ công của gói. Hãy xóa bản cũ trước khi tạo mới.`, 409);
    }
    if (agg.lastManualAt !== null && cfg.manualCooldownMs > 0 && now - agg.lastManualAt < cfg.manualCooldownMs) {
      const waitMin = Math.ceil((cfg.manualCooldownMs - (now - agg.lastManualAt)) / 60_000);
      throw new BackupError('cooldown',
        `Vui lòng chờ khoảng ${waitMin} phút nữa trước khi tạo bản sao lưu thủ công tiếp theo.`, 429);
    }
  }
  if (usedBytes >= quota && kind !== 'pre-restore') {
    throw new BackupError('quota',
      'Đã đạt hạn mức dung lượng sao lưu của gói. Hãy xóa bản cũ trước khi tạo mới.', 409);
  }
  // L6: global panel-disk guard — per-service quotas alone let many
  // services fill the panel disk together. Pre-restore safety copies
  // are exempt from the quota/global caps (refusing one would break
  // the restore guarantee; retention bounds them instead), but NOT
  // from the physical free-disk check below: streaming a safety copy
  // onto a full panel disk fills it completely and then aborts the
  // restore anyway. Refuse up front, before touching anything.
  if (kind !== 'pre-restore') {
    if (cfg.globalMaxBytes > 0) {
      const globalUsed = globalBackupBytes(db);
      if (globalUsed >= cfg.globalMaxBytes) {
        throw new BackupError('quota',
          'Kho sao lưu của hệ thống đã đạt giới hạn dung lượng. Vui lòng liên hệ hỗ trợ.', 409);
      }
    }
  }
  try {
    const fsStat = statfsSync(existsSync(cfg.dir) ? cfg.dir : dirname(cfg.dir));
    if (fsStat.bavail * fsStat.bsize < 1024 ** 3) {
      throw new BackupError('quota',
        kind === 'pre-restore'
          ? 'Đĩa máy chủ panel sắp đầy, chưa tạo được bản sao lưu an toàn nên đã hủy khôi phục/nhập (dữ liệu chưa bị đụng). Vui lòng liên hệ hỗ trợ.'
          : 'Đĩa máy chủ panel sắp đầy, tạm thời không tạo thêm bản sao lưu. Vui lòng liên hệ hỗ trợ.', 409);
    }
  } catch (error) {
    if (error instanceof BackupError) throw error;
    /* statfs unavailable: per-service quota still applies */
  }

  const backupId = randomUUID();
  try {
    db.query(`INSERT INTO service_backups
      (id, service_id, account_id, kind, status, paths_json, created_at)
      VALUES (?, ?, ?, ?, 'running', ?, ?)`)
      .run(backupId, serviceId, ctx.account_id, kind, JSON.stringify(archivePaths), now);
  } catch (error) {
    // Unique partial index: another process claimed this service.
    if (String(error).includes('UNIQUE') || String(error).includes('constraint')) {
      throw new BackupError('conflict', 'Đang có một bản sao lưu đang chạy cho server này.', 409);
    }
    throw error;
  }

  inFlightServices.add(serviceId);
  const finalPath = assertArtifactInside(cfg, artifactPath(cfg, serviceId, backupId));
  const tmpPath = `${finalPath}.tmp-${process.pid}`;
  try {
    // Minecraft: flush world to disk first so a live backup is consistent.
    if (support.category === 'minecraft') {
      progress.update({ phase: 'backup-flush' });
      const running = await deps.inspectRunning(support.node, ctx.docker_container_id).catch(() => false);
      if (running) {
        await deps.consoleCommand(support.node, ctx.docker_container_id, 'save-all flush').catch(() => {});
        await deps.sleep(2_000);
      }
    }
    progress.update({ phase: 'backup-archive', bytesDone: 0 });
    const archive = await deps.archive(support.node, ctx.docker_container_id, archivePaths);
    mkdirSync(dirname(finalPath), { recursive: true, mode: 0o700 });
    const hash = createHash('sha256');
    let nextDiskCheckAt = 64 * 1024 * 1024;
    const out = createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 });
    const size = await pumpToWritable(archive.stream, out, async (value, sizeSoFar) => {
      /* Bytes-so-far only: the archive total is unknowable until
         the stream ends, so no percent is ever derived from this. */
      progress.update({ bytesDone: sizeSoFar });
      if (sizeSoFar >= nextDiskCheckAt) {
        nextDiskCheckAt = sizeSoFar + 64 * 1024 * 1024;
        /* Đợt 23: publish progress bytes on the running row so the
           global cap in the other process sees this archive. */
        db.query(
          "UPDATE service_backups SET size_bytes = ? WHERE id = ? AND status = 'running'",
        ).run(sizeSoFar, backupId);
        /* Mid-stream panel-disk reserve for EVERY kind, not just
           pre-restore: the pre-create check only required 1GiB
           free at start, and per-service quotas do not stop many
           concurrent creates (manual across services, scheduled
           workers, web+API processes) from collectively filling
           the panel disk — SQLite and the OS included — before
           any of them finished. Abort while 256MiB remains. */
        try {
          const fsStat = statfsSync(cfg.dir);
          if (fsStat.bavail * fsStat.bsize < 256 * 1024 * 1024) {
            throw new BackupError('quota',
              kind === 'pre-restore'
                ? 'Đĩa máy chủ panel sắp đầy trong lúc tạo bản sao lưu an toàn nên đã hủy khôi phục/nhập (dữ liệu chưa bị đụng). Vui lòng liên hệ hỗ trợ.'
                : 'Đĩa máy chủ panel sắp đầy trong lúc sao lưu nên đã hủy bản sao lưu này. Vui lòng liên hệ hỗ trợ.', 409);
          }
        } catch (error) {
          if (error instanceof BackupError) throw error;
          /* statfs unavailable mid-stream: keep going */
        }
        /* Global cap counts other ready+running bytes (đợt 23). */
        if (kind !== 'pre-restore' && cfg.globalMaxBytes > 0
          && globalBackupBytes(db, backupId) + sizeSoFar > cfg.globalMaxBytes) {
          throw new BackupError('quota',
            'Kho sao lưu của hệ thống đã đạt giới hạn dung lượng. Vui lòng liên hệ hỗ trợ.', 409);
        }
      }
      if (usedBytes + sizeSoFar > quota && kind !== 'pre-restore') {
        throw new BackupError('quota',
          'Bản sao lưu vượt hạn mức dung lượng của gói. Hãy xóa bản cũ hoặc nâng gói.', 409);
      }
      hash.update(value);
    });
    if (size === 0) throw new BackupError('failed', 'Bản sao lưu rỗng từ node.', 502);
    /* Final global-cap check: archives under the 64MiB mid-stream
       cadence never hit the in-loop check, and the pre-create check
       only compared ready bytes against the cap without this
       archive's size — many small concurrent creates could each
       pass and collectively overshoot. */
    if (kind !== 'pre-restore' && cfg.globalMaxBytes > 0) {
      const globalUsed = globalBackupBytes(db, backupId);
      if (globalUsed + size > cfg.globalMaxBytes) {
        throw new BackupError('quota',
          'Kho sao lưu của hệ thống đã đạt giới hạn dung lượng. Vui lòng liên hệ hỗ trợ.', 409);
      }
    }
    fsyncPath(tmpPath);
    renameSync(tmpPath, finalPath);
    fsyncPath(dirname(finalPath));
    const sha256 = hash.digest('hex');
    const completedAt = options.now ?? Date.now();
    db.query(`UPDATE service_backups SET status = 'ready', size_bytes = ?, sha256 = ?,
      included_json = ?, skipped_json = ?, entries = ?, completed_at = ?, error = NULL
      WHERE id = ? AND (status = 'running'
        OR (status = 'failed' AND error = 'Panel khởi động lại trong lúc sao lưu'))`)
      .run(size, sha256, JSON.stringify(archive.included), JSON.stringify(archive.skipped),
        archive.entries, completedAt, backupId);
    recordBackupEvent(db, ctx,
      `Đã tạo bản sao lưu ${kind === 'scheduled' ? 'tự động' : kind === 'manual' ? 'thủ công' : 'trước khôi phục'} (${size} bytes, sha256 ${sha256.slice(0, 12)}…)`,
      completedAt);
    const backup = getBackupRow(db, backupId)!;
    recordBackupOutcome(kind, 'ready');
    log.info('backup.created', { backupId, serviceId, kind, sizeBytes: size });
    pruneBackups(serviceId, cfg);
    kickOffsite(backup, cfg, deps, completedAt);
    return backup;
  } catch (error) {
    rmSync(tmpPath, { force: true });
    rmSync(finalPath, { force: true });
    const message = error instanceof Error ? error.message : String(error);
    db.query(`UPDATE service_backups SET status = 'failed', error = ?, completed_at = ?
      WHERE id = ? AND status = 'running'`)
      .run(message.slice(0, 500), options.now ?? Date.now(), backupId);
    /* Bughunt33: the raw agent error (server paths, errno) stays in
       the DB row + log for ops. Customer channels — the thrown
       message (task-tray outcome slot) and the VI service-history
       note — get plain copy only, like the ux9 row rendering. */
    recordBackupEvent(db, ctx, `Sao lưu ${kind} thất bại`, options.now ?? Date.now());
    recordBackupOutcome(kind, 'failed');
    log.error('backup.create_failed', { backupId, serviceId, kind, message });
    if (error instanceof BackupError) throw error;
    throw new BackupError('failed', 'Tạo bản sao lưu thất bại. Dữ liệu không đổi; thử lại sau hoặc liên hệ hỗ trợ.', 502);
  } finally {
    inFlightServices.delete(serviceId);
  }
}

/** Retention: scheduled keep N, pre-restore keep M (default 3),
 *  manual never pruned. Failed rows keep only the newest 5 per
 *  service (admin visibility). Candidate selection is a whole-table
 *  window query, NOT the 100-row display list: past 100 rows the old
 *  prune never saw the excess and retention silently stopped. */
export function pruneBackups(serviceId: string, cfg = backupConfig()): number {
  // M4: retention must not delete the restore target or the safety
  // copy mid-restore (keep-N pre-restore pruning after the safety
  // create would otherwise eat the very backup being restored when
  // restoring a pre-restore/scheduled-old artifact). Every flow that
  // creates a safety copy prunes again after releasing the restore
  // lock, so this early return cannot leak copies forever.
  if (isRestoreInProgress(serviceId)) return 0;
  const db = database();
  ensureBackupSchema(db);
  const excess = db.query<{ id: string }, [string, number, number]>(`
    SELECT id FROM (
      SELECT id, status, kind,
        ROW_NUMBER() OVER (
          PARTITION BY CASE WHEN status = 'failed' THEN 'failed' ELSE kind END
          ORDER BY created_at DESC, id DESC) AS rn
      FROM service_backups WHERE service_id = ?
    )
    WHERE status <> 'running' AND rn > CASE
      WHEN status = 'failed' THEN 5
      WHEN kind = 'scheduled' THEN ?
      WHEN kind = 'pre-restore' THEN ?
      ELSE 9223372036854775807 END`)
    .all(serviceId, cfg.keepScheduled, cfg.keepPreRestore);
  let pruned = 0;
  for (const row of excess) {
    // Round7: claim the row inside an immediate transaction that
    // rechecks the restore lock — a restore acquiring the lock after
    // the prune's outer check must not have its target unlinked
    // mid-extract. Unlink only after the claim commits.
    const claim = db.transaction((): boolean => {
      if (restoreLockHeld(serviceId)) return false;
      return db.query(
        "DELETE FROM service_backups WHERE id = ? AND status <> 'running'",
      ).run(row.id).changes > 0;
    });
    if (!claim.immediate()) continue;
    rmSync(assertArtifactInside(cfg, artifactPath(cfg, serviceId, row.id)), { force: true });
    pruned += 1;
  }
  return pruned;
}

/** Prune after a restore/import releases the restore lock. Best
 *  effort: a prune failure must not fail the completed restore. */
export function pruneBackupsAfterRestore(serviceId: string): void {
  try {
    pruneBackups(serviceId);
  } catch (error) {
    log.error('backup.prune_after_restore_failed', { serviceId, err: error });
  }
}

/* ------------------------------------------------------------------ */
/* Delete / download                                                   */
/* ------------------------------------------------------------------ */

function ownedBackup(serviceId: string, backupId: string, accountId: number | undefined) {
  const db = database();
  const backup = getBackupRow(db, backupId);
  if (!backup || backup.service_id !== serviceId) {
    throw new BackupError('not-found', 'Không tìm thấy bản sao lưu.', 404);
  }
  if (accountId !== undefined && accountId !== backup.account_id) {
    throw new BackupError('forbidden', 'Bản sao lưu thuộc về tài khoản khác.', 403);
  }
  return backup;
}

export function deleteServiceBackup(serviceId: string, backupId: string, accountId?: number): void {
  const db = database();
  ensureBackupSchema(db);
  const cfg = backupConfig();
  // Round7: claim the row inside an immediate transaction that
  // rechecks the restore lock (see restoreLockHeld) — checking the
  // lock, then unlinking, left a cross-process window where a
  // restore could acquire the lock, validate the artifact, and have
  // it deleted mid-extract. The artifact is unlinked only after the
  // claim commits. A double-submit (row already gone) replays
  // success; a row that exists but belongs to someone else refuses.
  const claim = db.transaction((): string | null => {
    if (restoreLockHeld(serviceId)) {
      throw new BackupError('conflict', RESTORE_IN_PROGRESS_MESSAGE, 409);
    }
    const backup = getBackupRow(db, backupId);
    if (!backup || backup.service_id !== serviceId) return null;
    if (accountId !== undefined && accountId !== backup.account_id) {
      throw new BackupError('forbidden', 'Bản sao lưu thuộc về tài khoản khác.', 403);
    }
    if (backup.status === 'running') {
      throw new BackupError('conflict', 'Bản sao lưu đang chạy, chưa thể xóa.', 409);
    }
    const deleted = db.query(
      "DELETE FROM service_backups WHERE id = ? AND status <> 'running'",
    ).run(backup.id).changes;
    return deleted > 0 ? backup.id : null;
  });
  const claimedId = claim.immediate();
  if (claimedId) {
    rmSync(assertArtifactInside(cfg, artifactPath(cfg, serviceId, claimedId)), { force: true });
  }
}

/** Resolve a downloadable artifact (owner-checked, hash present, file on disk). */
export function resolveBackupDownload(
  serviceId: string,
  backupId: string,
  accountId?: number,
): { backup: ServiceBackup; filePath: string; fileName: string; sizeBytes: number } {
  const backup = ownedBackup(serviceId, backupId, accountId);
  // Bughunt32: termination ends backup access immediately, even
  // before the purge sweep runs — the 7-day export window and the
  // session-retention deletion must not be bypassable via an old
  // backup tarball kept on the panel disk forever.
  const svc = database().query<{ status: string }, [string]>(
    'SELECT status FROM services WHERE id = ?',
  ).get(serviceId);
  if (svc?.status === 'terminated') {
    throw new BackupError('inactive',
      'Dịch vụ đã chấm dứt (terminated), bản sao lưu không còn tải được.', 423);
  }
  if (backup.status !== 'ready') {
    throw new BackupError('conflict', 'Bản sao lưu chưa sẵn sàng để tải.', 409);
  }
  const cfg = backupConfig();
  const filePath = assertArtifactInside(cfg, artifactPath(cfg, serviceId, backup.id));
  if (!existsSync(filePath)) {
    throw new BackupError('not-found', 'Tệp sao lưu không còn trên máy chủ panel.', 404);
  }
  const stamp = new Date(backup.created_at).toISOString().replace(/[:.]/g, '-').slice(0, 19);
  /* Đợt 23: a torn/truncated artifact (crash before fsync existed,
     disk corruption, partial replace) must not download as if it
     were the recorded backup — size mismatch refuses plainly.
     (Restore additionally verifies sha256.) */
  const diskSize = statSync(filePath).size;
  if (diskSize !== backup.size_bytes) {
    throw new BackupError('failed',
      'Tệp sao lưu trên máy chủ panel không khớp kích thước đã ghi (có thể đã hỏng), không tải được. Vui lòng liên hệ hỗ trợ.', 409);
  }
  return {
    backup, filePath, sizeBytes: diskSize,
    fileName: `micahost-backup-${serviceId.slice(0, 8)}-${stamp}.tar.gz`,
  };
}

export async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/* ------------------------------------------------------------------ */
/* Restore                                                             */
/* ------------------------------------------------------------------ */

export interface RestoreResult {
  backup: ServiceBackup;
  preRestoreBackupId: string;
  files: number;
  bytes: number;
  wasRunning: boolean;
}

/**
 * Restore guards: owner, service active (suspended/expired refused),
 * backup ready + sha256 verified, agent node. Takes a pre-restore safety
 * backup first (aborts if that fails), stops the container if running,
 * extracts, and leaves the server stopped for the owner to start.
 */
export async function restoreServiceBackup(
  serviceId: string,
  backupId: string,
  options: CreateBackupOptions = {},
): Promise<RestoreResult> {
  // M4: one restore per service, held across safety backup + stop +
  // extraction. Power/delete/create/second-restore consult the lock.
  if (!acquireRestoreLock(serviceId)) {
    throw new BackupError('conflict', RESTORE_IN_PROGRESS_MESSAGE, 409);
  }
  try {
    return await withOpProgress(serviceId,
      { kind: 'backup-restore', phase: 'restore-safety' },
      (progress) =>
        restoreServiceBackupLocked(serviceId, backupId, options, progress));
  } finally {
    releaseRestoreLock(serviceId);
    // The safety copy's own post-create prune was a no-op under the
    // lock; enforce retention now or pre-restore copies pile up.
    pruneBackupsAfterRestore(serviceId);
  }
}

async function restoreServiceBackupLocked(
  serviceId: string,
  backupId: string,
  options: CreateBackupOptions,
  progress: OpProgressHandle,
): Promise<RestoreResult> {
  const db = database();
  ensureBackupSchema(db);
  const now = options.now ?? Date.now();
  const deps = options.deps ?? defaultDeps;
  const cfg = backupConfig();
  const ctx = serviceCtx(db, serviceId);
  if (!ctx) throw new BackupError('not-found', 'Không tìm thấy dịch vụ.', 404);
  if (options.accountId !== undefined && options.accountId !== ctx.account_id) {
    throw new BackupError('forbidden', 'Bản sao lưu thuộc về tài khoản khác.', 403);
  }
  if (!operable(ctx, now)) {
    throw new BackupError('inactive',
      'Không thể khôi phục khi dịch vụ đang bị tạm ngưng, chưa hoạt động hoặc đã hết hạn.', 423);
  }
  const backup = ownedBackup(serviceId, backupId, options.accountId);
  if (backup.status !== 'ready') {
    throw new BackupError('conflict', 'Bản sao lưu chưa sẵn sàng để khôi phục.', 409);
  }
  const support = supportInfo(ctx);
  if (!support.supported || !support.node || !ctx.docker_container_id) {
    throw new BackupError('unsupported',
      'Khôi phục chỉ hỗ trợ server trên node Mica Agent với egg có đường dẫn sao lưu.', 409);
  }
  const filePath = assertArtifactInside(cfg, artifactPath(cfg, serviceId, backup.id));
  if (!existsSync(filePath)) {
    throw new BackupError('not-found', 'Tệp sao lưu không còn trên máy chủ panel.', 404);
  }
  if (backup.sha256) {
    const actual = await sha256File(filePath);
    if (actual !== backup.sha256) {
      throw new BackupError('failed',
        'Tệp sao lưu hỏng (sha256 không khớp), đã hủy khôi phục để bảo vệ dữ liệu hiện tại.', 409);
    }
  }

  /* No bytesTotal here: the safety copy's size is unknowable, and the
     restore target's size would read as the copy being written. */
  progress.update({ phase: 'restore-safety' });
  /* Safety copy must cover everything the restore can delete/write:
     the backup's own paths (which may predate an egg change) UNION
     the current egg paths. Archiving only today's egg paths left a
     path the restore was about to wipe outside the safety copy. */
  const safetyPaths = [...new Set([
    ...backup.paths, ...backup.included_paths, ...support.paths,
  ])];
  const safety = await createServiceBackup(serviceId, 'pre-restore', {
    accountId: options.accountId, now: options.now, deps, bypassLimits: true,
    fromRestore: true, pathsOverride: safetyPaths,
  });

  progress.update({ phase: 'restore-stop' });
  const wasRunning = await deps.inspectRunning(support.node, ctx.docker_container_id).catch(() => false);
  if (wasRunning) {
    await deps.power(support.node, ctx.docker_container_id, 'stop');
    noteExternalPower(serviceId, 'stop', now);
  }
  progress.update({ phase: 'restore-extract' });
  try {
    const stream = fileReadableStream(filePath);
    // L6: uncompressed restore cap tied to the plan disk (min 4 GiB so
    // small plans still restore, max 200 GiB) instead of the agent's
    // flat 32 GiB — a compressible archive cannot expand past quota.
    const diskBytes = parseDiskBytes(ctx.disk);
    /* Bughunt8: the 4 GiB floor let Free (512MB) / Mini (2GB) code
       services restore 4 GiB into the workspace. Code tiers cap at
       their real disk; game plans keep the floor. */
    const maxRestoreBytes = ctx.panel_type === 'code' && diskBytes > 0
      ? Math.min(200 * 1024 ** 3, diskBytes)
      : Math.min(200 * 1024 ** 3, Math.max(4 * 1024 ** 3, diskBytes));
    /* Only paths actually present in the archive may be cleared and
       rewritten. backup.paths also names paths skipped at backup
       time (e.g. world_nether did not exist yet); passing them made
       the agent delete the live copy and extract nothing back.
       Legacy rows without included_paths fall back to paths. */
    const restorePaths = backup.included_paths.length
      ? backup.included_paths
      : (backup.paths.length ? backup.paths : support.paths);
    const result = await deps.restore(
      support.node, ctx.docker_container_id, restorePaths,
      stream, maxRestoreBytes,
      { sha256: backup.sha256 ?? await sha256File(filePath) });
    recordBackupEvent(db, ctx,
      `Đã khôi phục bản sao lưu ${backup.id.slice(0, 8)} (${result.files} tệp); server đang dừng, bản an toàn trước khôi phục: ${safety.id.slice(0, 8)}`,
      options.now ?? Date.now());
    return { backup, preRestoreBackupId: safety.id, files: result.files, bytes: result.bytes, wasRunning };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.error('backup.restore_failed', { serviceId, backupId: backup.id, message });
    recordBackupEvent(db, ctx,
      `Khôi phục bản sao lưu ${backup.id.slice(0, 8)} thất bại; bản an toàn: ${safety.id.slice(0, 8)}`,
      options.now ?? Date.now());
    throw new BackupError('failed',
      `Khôi phục thất bại. Dữ liệu trước khôi phục nằm ở bản sao lưu an toàn ${safety.id.slice(0, 8)}.`,
      502);
  }
}

/** M5: pull-based file stream with real backpressure. The disk read
 *  pauses whenever the consumer's queue is full (desiredSize <= 0)
 *  and resumes on pull, so a slow download client / slow agent can
 *  never make the panel buffer a multi-GB backup in RAM. */
export function fileReadableStream(filePath: string): ReadableStream<Uint8Array> {
  const nodeStream = createReadStream(filePath, { highWaterMark: 64 * 1024 });
  let closed = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      nodeStream.on('data', (chunk) => {
        if (closed) return;
        controller.enqueue(new Uint8Array(chunk as Buffer));
        if ((controller.desiredSize ?? 1) <= 0) nodeStream.pause();
      });
      nodeStream.on('end', () => {
        if (!closed) { closed = true; controller.close(); }
      });
      nodeStream.on('error', (error) => {
        if (!closed) { closed = true; controller.error(error); }
      });
      // Start paused: nothing is read until the consumer pulls.
      nodeStream.pause();
    },
    pull() {
      nodeStream.resume();
    },
    cancel() {
      closed = true;
      nodeStream.destroy();
    },
  }, { highWaterMark: 1 });
}

/* ------------------------------------------------------------------ */
/* Scheduler                                                           */
/* ------------------------------------------------------------------ */

export interface BackupCandidate {
  serviceId: string;
  due: boolean;
  reason: string;
}

/**
 * Pure selection logic (unit-tested): given candidate rows decide who is
 * due. Suspended/expired/unsupported never due; sleeping skipped unless
 * the last ready scheduled backup is >3 intervals old; a failed attempt
 * retries after 1h instead of waiting a full interval.
 */
export function selectDueBackups(
  rows: Array<{
    serviceId: string; status: string; expiresAt: number; payByPlay: boolean;
    supported: boolean; sleepState: string | null; createdAt: number;
    lastScheduledAt: number | null; lastScheduledStatus: string | null;
    lastReadyScheduledAt: number | null; running: boolean;
  }>,
  now: number,
  cfg: BackupConfig,
): BackupCandidate[] {
  return rows.map((row) => {
    const skip = (reason: string): BackupCandidate => ({ serviceId: row.serviceId, due: false, reason });
    if (row.status !== 'active') return skip('inactive');
    if (!row.payByPlay && row.expiresAt <= now) return skip('expired');
    if (!row.supported) return skip('unsupported');
    if (row.running) return skip('already-running');
    const sleeping = row.sleepState === 'sleeping' || row.sleepState === 'stopping' || row.sleepState === 'waking';
    if (sleeping) {
      const reference = row.lastReadyScheduledAt ?? row.createdAt;
      if (now - reference < cfg.intervalMs * 3) return skip('sleeping');
      // Long-asleep server: back up in place without waking.
    }
    if (row.lastScheduledAt === null) return { serviceId: row.serviceId, due: true, reason: 'first' };
    const sinceLast = now - row.lastScheduledAt;
    if (row.lastScheduledStatus === 'failed') {
      return sinceLast >= 3_600_000
        ? { serviceId: row.serviceId, due: true, reason: 'retry-after-failure' }
        : skip('failure-backoff');
    }
    return sinceLast >= cfg.intervalMs
      ? { serviceId: row.serviceId, due: true, reason: 'interval' }
      : skip('not-due');
  });
}

const STALE_RUNNING_MS = 3 * 3_600_000;

/** Bughunt32: retention end — a terminated service (7-day window
 *  over, abuse/admin termination, session world deleted) keeps no
 *  backups: rows + artifacts are purged on the scheduler tick so
 *  they neither stay downloadable nor count against the global
 *  panel-disk quota forever. A backup still running when the
 *  service terminated is skipped and purged on a later tick.
 *  Returns rows purged. */
export function purgeTerminatedServiceBackups(cfg = backupConfig()): number {
  const db = database();
  ensureBackupSchema(db);
  const rows = db.query<{ id: string; service_id: string }, []>(`
    SELECT b.id, b.service_id FROM service_backups b
    JOIN services s ON s.id = b.service_id
    WHERE s.status = 'terminated' AND b.status <> 'running'
    LIMIT 500`).all();
  let purged = 0;
  for (const row of rows) {
    rmSync(assertArtifactInside(cfg, artifactPath(cfg, row.service_id, row.id)), { force: true });
    db.query('DELETE FROM service_backups WHERE id = ?').run(row.id);
    purged += 1;
  }
  return purged;
}

/** L6: sweep panel-disk orphans a restart can leave behind: `.tmp-*`
 *  partial uploads older than the stale-running window, and artifact
 *  files with no DB row older than 24h (row insert/prune races). Files
 *  backing a live row are never touched. Returns files removed. */
export function sweepBackupArtifacts(now = Date.now(), cfg = backupConfig()): number {
  const db = database();
  ensureBackupSchema(db);
  if (!existsSync(cfg.dir)) return 0;
  const known = new Set(
    db.query<{ id: string }, []>('SELECT id FROM service_backups').all().map((r) => r.id),
  );
  let removed = 0;
  for (const serviceDir of readdirSync(cfg.dir, { withFileTypes: true })) {
    if (!serviceDir.isDirectory()) continue;
    const dirPath = join(cfg.dir, serviceDir.name);
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const filePath = join(dirPath, entry.name);
      let mtimeMs: number;
      try { mtimeMs = statSync(filePath).mtimeMs; } catch { continue; }
      const isTmp = entry.name.includes('.tmp-');
      const artifactId = entry.name.endsWith('.tar.gz') ? entry.name.slice(0, -'.tar.gz'.length) : null;
      const orphan = artifactId !== null && !known.has(artifactId);
      if ((isTmp && now - mtimeMs > STALE_RUNNING_MS)
        || (orphan && now - mtimeMs > 24 * 3_600_000)) {
        rmSync(assertArtifactInside(cfg, filePath), { force: true });
        removed += 1;
      }
    }
  }
  return removed;
}

let backupTickRunning = false;

export async function runBackupSchedulerTick(
  now = Date.now(),
  deps: BackupDeps = defaultDeps,
): Promise<{ attempted: number; succeeded: number; failed: number }> {
  // L10: overlapping ticks (slow tick + interval) must not double-run.
  if (backupTickRunning) return { attempted: 0, succeeded: 0, failed: 0 };
  backupTickRunning = true;
  try {
    return await runBackupSchedulerTickInner(now, deps);
  } finally {
    backupTickRunning = false;
  }
}

async function runBackupSchedulerTickInner(
  now: number,
  deps: BackupDeps,
): Promise<{ attempted: number; succeeded: number; failed: number }> {
  const db = database();
  ensureBackupSchema(db);
  ensureSleepSchema(db);
  const cfg = backupConfig();
  // Recover rows orphaned by a panel restart mid-backup. Never mark a
  // backup genuinely streaming in THIS process (L10); a cross-process
  // long backup that later completes still wins via completion CAS.
  const staleRows = db.query<{ id: string; service_id: string }, [number]>(
    "SELECT id, service_id FROM service_backups WHERE status = 'running' AND created_at < ?",
  ).all(now - STALE_RUNNING_MS);
  for (const row of staleRows) {
    if (inFlightServices.has(row.service_id)) continue;
    db.query(`UPDATE service_backups SET status = 'failed',
        error = 'Panel khởi động lại trong lúc sao lưu', completed_at = ?
      WHERE id = ? AND status = 'running'`).run(now, row.id);
  }
  // L10 + đợt 23: offsite 'pending' orphaned by a restart and
  // 'failed' rows past their retry backoff are re-kicked (bounded
  // attempts; the claim in runOffsiteHook is the cross-process
  // guard, the lease in offsite_next_retry_at keeps a live pending
  // hook in another process from being double-run).
  if (cfg.offsiteCmd) {
    const due = db.query<BackupRow, [number, number]>(
      `SELECT * FROM service_backups WHERE status = 'ready'
         AND offsite_attempts < ?
         AND (offsite_status IN ('pending', 'failed')
           AND (offsite_next_retry_at IS NULL OR offsite_next_retry_at <= ?))
       ORDER BY created_at ASC LIMIT 20`,
    ).all(OFFSITE_MAX_ATTEMPTS, now);
    for (const row of due) {
      if (!offsiteInFlight.has(row.id)) kickOffsite(toBackup(row), cfg, deps, now);
    }
  }
  try { sweepBackupArtifacts(now, cfg); } catch (error) {
    log.error('backup.artifact_sweep_failed', { err: error });
  }
  try { purgeTerminatedServiceBackups(cfg); } catch (error) {
    log.error('backup.terminated_purge_failed', { err: error });
  }

  /* Round9 N+1: this tick used to run serviceCtx() +
     isPayByPlayService() + supportInfo()'s node lookup PER active
     service (3 extra queries × every game/code service, every
     15 min). Fold every column those helpers read into the one
     scan and derive the same booleans in JS:
     - supported = supportInfo(): panel/docker/infra are already
       filtered below; node must exist (UUID-shaped id, as
       getInfraNodeWithToken requires), be enabled, driver
       mica-agent, and the egg must declare backup paths. A service
       whose order row is gone had ctx=null → unsupported, kept via
       has_order.
     - payByPlay = isPayByPlayService(): sleep billing_type or the
       product config's billingType. */
  const rows = db.query<{
    id: string; status: string; expires_at: number; created_at: number;
    sleep_state: string | null; billing_type: string | null;
    provision_config: string | null; has_order: number;
    infra_node_id: string; node_enabled: number | null;
    node_driver: string | null;
    last_scheduled_at: number | null; last_scheduled_status: string | null;
    last_ready_at: number | null; running_count: number;
  }, []>(`
    SELECT s.id, s.status, s.expires_at, s.created_at, s.infra_node_id,
      ss.state AS sleep_state, ss.billing_type,
      cp.provision_config, (o.id IS NOT NULL) AS has_order,
      n.enabled AS node_enabled, n.driver AS node_driver,
      (SELECT MAX(created_at) FROM service_backups b WHERE b.service_id = s.id AND b.kind = 'scheduled') AS last_scheduled_at,
      (SELECT status FROM service_backups b WHERE b.service_id = s.id AND b.kind = 'scheduled'
        ORDER BY created_at DESC LIMIT 1) AS last_scheduled_status,
      (SELECT MAX(created_at) FROM service_backups b WHERE b.service_id = s.id
        AND b.kind = 'scheduled' AND b.status = 'ready') AS last_ready_at,
      (SELECT COUNT(*) FROM service_backups b WHERE b.service_id = s.id AND b.status = 'running') AS running_count
    FROM services s
    LEFT JOIN service_sleep_settings ss ON ss.service_id = s.id
    LEFT JOIN orders o ON o.id = s.order_id
    LEFT JOIN catalog_products cp ON cp.id = o.product_id
    LEFT JOIN infra_nodes n ON n.id = s.infra_node_id
    WHERE s.panel_type IN ('game', 'code') AND s.status = 'active'
      AND s.docker_container_id IS NOT NULL AND s.infra_node_id IS NOT NULL
  `).all();

  const candidates = selectDueBackups(rows.map((row) => ({
    serviceId: row.id,
    status: row.status,
    expiresAt: row.expires_at,
    payByPlay: isValidServiceId(row.id)
      && (row.billing_type === 'pay_by_play'
        || parseProductBilling(row.provision_config).billingType === 'pay_by_play'),
    supported: row.has_order === 1
      && /^[0-9a-f-]{36}$/i.test(row.infra_node_id)
      && row.node_enabled !== null && row.node_enabled !== 0
      && row.node_driver === 'mica-agent'
      && eggBackupPaths({ provision_config: row.provision_config }).paths.length > 0,
    sleepState: row.sleep_state,
    createdAt: row.created_at,
    lastScheduledAt: row.last_scheduled_at,
    lastScheduledStatus: row.last_scheduled_status,
    lastReadyScheduledAt: row.last_ready_at,
    running: row.running_count > 0 || inFlightServices.has(row.id),
  })), now, cfg).filter((c) => c.due);

  let attempted = 0;
  let succeeded = 0;
  let failed = 0;
  // M9/L13 (bughunt13): fair order — longest since last scheduled backup
  // first, so the 50/tick slice rotates instead of starving the tail.
  const lastByService = new Map(rows.map((r) => [r.id, r.last_scheduled_at ?? 0]));
  candidates.sort((a, b) => (lastByService.get(a.serviceId) ?? 0) - (lastByService.get(b.serviceId) ?? 0));
  // Bounded concurrency; leftover candidates wait for the next tick.
  const queue = candidates.slice(0, 50);
  const workers = Array.from({ length: Math.min(cfg.concurrency, queue.length) }, async () => {
    for (;;) {
      const next = queue.shift();
      if (!next) return;
      attempted += 1;
      try {
        await createServiceBackup(next.serviceId, 'scheduled', { now, deps });
        succeeded += 1;
      } catch (error) {
        failed += 1;
        log.error('backup.scheduled_failed', { serviceId: next.serviceId, err: error });
      }
    }
  });
  await Promise.all(workers);
  return { attempted, succeeded, failed };
}

let schedulerStarted = false;
let schedulerTimer: ReturnType<typeof setInterval> | undefined;
let schedulerTickPromise: Promise<unknown> | null = null;
export function startBackupScheduler(intervalMs = 15 * 60_000) {
  if (schedulerStarted) return;
  schedulerStarted = true;
  const tick = () => {
    recordHeartbeat('service-backup', intervalMs);
    const backupStarted = performance.now();
    schedulerTickPromise = runBackupSchedulerTick()
      .then((result) => recordSchedulerRun('service-backup', result.failed > 0 ? 'error' : 'ok', (performance.now() - backupStarted) / 1000))
      .catch((error) => {
        recordHeartbeatError('service-backup', intervalMs);
        recordSchedulerRun('service-backup', 'error', (performance.now() - backupStarted) / 1000);
        log.error('backup.scheduler_failed', { err: error });
      })
      .finally(() => { schedulerTickPromise = null; });
  };
  tick();
  schedulerTimer = setInterval(tick, intervalMs);
  schedulerTimer.unref?.();
}

/** Đợt 23 shutdown: stop ticking and resolve once the in-flight
 *  tick and any offsite hooks it kicked have settled. The caller
 *  bounds the wait with its own budget race. */
export async function stopBackupScheduler(): Promise<void> {
  if (schedulerTimer) clearInterval(schedulerTimer);
  schedulerTimer = undefined;
  schedulerStarted = false;
  await schedulerTickPromise?.catch(() => {});
  await Promise.allSettled([...offsiteInFlight.values()]);
}

/* ------------------------------------------------------------------ */
/* Admin visibility                                                    */
/* ------------------------------------------------------------------ */

export interface AdminBackupSummary {
  readyCount: number;
  readyBytes: number;
  runningCount: number;
  failed7d: number;
  offsiteOk: number;
  offsitePending: number;
  offsiteFailed: number;
  offsiteConfigured: boolean;
  keepScheduled: number;
  intervalHours: number;
  recentFailures: Array<{
    id: string; serviceId: string; serviceName: string; email: string;
    kind: string; error: string | null; createdAt: number;
  }>;
  recentBackups: Array<{
    id: string; serviceId: string; serviceName: string; email: string;
    kind: string; status: string; sizeBytes: number; offsiteStatus: string; createdAt: number;
  }>;
}

export function getAdminBackupSummary(now = Date.now()): AdminBackupSummary {
  const db = database();
  ensureBackupSchema(db);
  const cfg = backupConfig();
  const agg = db.query<{
    ready_count: number; ready_bytes: number; running_count: number; failed_7d: number;
    offsite_ok: number; offsite_pending: number; offsite_failed: number;
  }, [number]>(`
    SELECT
      COALESCE(SUM(status = 'ready'), 0) AS ready_count,
      COALESCE(SUM(CASE WHEN status = 'ready' THEN size_bytes ELSE 0 END), 0) AS ready_bytes,
      COALESCE(SUM(status = 'running'), 0) AS running_count,
      COALESCE(SUM(status = 'failed' AND created_at >= ?), 0) AS failed_7d,
      COALESCE(SUM(offsite_status = 'ok'), 0) AS offsite_ok,
      COALESCE(SUM(offsite_status = 'pending'), 0) AS offsite_pending,
      COALESCE(SUM(offsite_status = 'failed'), 0) AS offsite_failed
    FROM service_backups`).get(now - 7 * 86_400_000)!;
  const recent = (where: string) => db.query<{
    id: string; service_id: string; service_name: string; email: string;
    kind: string; status: string; size_bytes: number; offsite_status: string;
    error: string | null; created_at: number;
  }, []>(`
    SELECT b.id, b.service_id, s.product_name AS service_name, a.email,
      b.kind, b.status, b.size_bytes, b.offsite_status, b.error, b.created_at
    FROM service_backups b
    JOIN services s ON s.id = b.service_id
    JOIN accounts a ON a.id = b.account_id
    WHERE ${where}
    ORDER BY b.created_at DESC LIMIT 10`).all();
  return {
    readyCount: agg.ready_count,
    readyBytes: agg.ready_bytes,
    runningCount: agg.running_count,
    failed7d: agg.failed_7d,
    offsiteOk: agg.offsite_ok,
    offsitePending: agg.offsite_pending,
    offsiteFailed: agg.offsite_failed,
    offsiteConfigured: Boolean(cfg.offsiteCmd),
    keepScheduled: cfg.keepScheduled,
    intervalHours: Math.round(cfg.intervalMs / 3_600_000),
    recentFailures: recent("b.status = 'failed' OR b.offsite_status = 'failed'").map((r) => ({
      id: r.id, serviceId: r.service_id, serviceName: r.service_name, email: r.email,
      kind: r.kind, error: r.error, createdAt: r.created_at,
    })),
    recentBackups: recent('1 = 1').map((r) => ({
      id: r.id, serviceId: r.service_id, serviceName: r.service_name, email: r.email,
      kind: r.kind, status: r.status, sizeBytes: r.size_bytes,
      offsiteStatus: r.offsite_status, createdAt: r.created_at,
    })),
  };
}

export function backupArtifactExists(serviceId: string, backupId: string): boolean {
  const cfg = backupConfig();
  const filePath = artifactPath(cfg, serviceId, backupId);
  return existsSync(filePath) && statSync(filePath).isFile();
}
