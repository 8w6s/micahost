import { database, hasStaffPermission, isFullAdmin } from '../../../../../server/accounts';
import { customerDisplayHost, customerPanelUrl } from '../../../../lib/public-address';
import type { APIRoute } from 'astro';
import { checkSubdomainAvailability, claimGameSubdomain, convertToPayByPlay, getCustomerService, customerGameSubdomainView, getGameSubdomain, releaseGameSubdomain, renameGameSubdomain, revokeWakeLinks, rotateWakeLink, getInfraNodeWithToken, getSleepStatus, isPayByPlayService, noteExternalPower, panelPowerGuard, primaryContainerPortForService, recordPanelOperation, setSleepSettings, sleepServiceNow, SubdomainError, syncGameSubdomainForService, wakeService, type ShopService } from '../../../../../server/shop';
import {
  createProxmoxBackup,
  createProxmoxSnapshot,
  createProxmoxVncProxy,
  createVncWsToken,
  deleteProxmoxBackup,
  deleteProxmoxSnapshot,
  getProxmoxVmConfig,
  getProxmoxVmRrdData,
  getProxmoxVmStatus,
  listProxmoxBackups,
  listProxmoxSnapshots,
  listProxmoxTasks,
  proxmoxConfigured,
  restoreProxmoxBackup,
  rollbackProxmoxSnapshot,
  runProxmoxPowerAction,
} from '../../../../../server/proxmox';
import {
  DOCKER_UPLOAD_CAP_BYTES,
  DockerEngineError,
  diskCapExceeded,
  dockerPathUsageBytes,
  chmodDockerPath,
  deleteDockerPath,
  execDockerContainerCommand,
  inspectDockerContainer,
  getDockerContainerLogs,
  listDockerFiles,
  mkdirDockerPath,
  readDockerFile,
  renameDockerPath,
  sendDockerConsoleCommand,
  writeDockerFile,
  writeDockerFileBytes,
} from '../../../../../server/docker';
import {
  chmodAgentPath,
  deleteAgentPath,
  getAgentLogs,
  inspectContainerCore,
  listAgentFiles,
  mkdirAgentPath,
  readAgentFile,
  renameAgentPath,
  runContainerCorePower,
  sendAgentConsoleCommand,
  writeAgentFile,
  writeAgentFileBytes,
} from '../../../../../server/mica-agent';
import { BodyTooLargeError, readTextBody, withBodyCap } from '../../../../../server/http-body';
import { uploadNameFoldKey, validateUploadFileName } from '../../../../../server/upload-name';
import { parseSpecMb } from '../../../../../server/pricing';
import { codeEgressPowerHold } from '../../../../../server/code-abuse';
import { RateLimiter } from '../../../../../server/rate-limit';
import { panelAuditDetail, panelAuditNote, shouldAuditPanelAction } from '../../../../../server/panel-audit';
import type { InfraNode } from '../../../../../server/shop';
import { resolveLang } from '../../../../lib/i18n';
import { errorsVi } from '../../../../lib/locales/errors-vi';
import { errorsEn } from '../../../../lib/locales/errors-en';
import {
  BackupError, createServiceBackup, deleteServiceBackup, fileReadableStream,
  getBackupStatus, resolveBackupDownload, restoreServiceBackup,
} from '../../../../../server/service-backups';
import {
  InstallerError, checkAddonUpdates, checkModpackUpdate, getInstalledModpack,
  getInstallerContext, getServiceInstallLockState, installAddon, installModpack,
  isServiceInstallBusy, listAddonVersions,
  listInstalledAddonViews, removeAddon, removeModpack, searchAddons,
} from '../../../../../server/modpack-installer';
import { modrinthImageProxyUrl } from '../../../../../server/modrinth-images';
import { getOpOutcome, getOpProgress } from '../../../../../server/op-progress';
import {
  SnapError, cancelPendingSnapshotImport, discardSnapshotUpload,
  exportSnapshot, getSnapshotStatus, kickPendingSnapshotImports,
  previewSnapshotImport, receiveSnapshotUpload, streamSnapshotFile,
  submitSnapshotImport,
} from '../../../../../server/micasnap';
import { isRestoreInProgress, withServicePowerLock } from '../../../../../server/service-locks';
import {
  WorldImportError, assertWorldImportEligible, discardWorldUpload,
  getWorldImportStatus, importWorldZip, previewWorldImport, receiveWorldUpload,
} from '../../../../../server/world-import';

export const prerender = false;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });

// Panel messages live in locales/errors-*.ts under `panel.*` codes;
// `error` stays localized by lang (existing clients display it directly)
// and `code` lets newer clients map to their own locale.
const apiMsg = (isEn: boolean) => {
  const dict = isEn ? errorsEn : errorsVi;
  const out: Record<string, string> = {};
  for (const [code, text] of Object.entries(dict)) {
    if (code.startsWith('panel.')) out[code.slice('panel.'.length)] = text;
  }
  return out as {
    [K in Extract<keyof typeof errorsVi, `panel.${string}`> as K extends `panel.${infer Rest}` ? Rest : never]: string;
  };
};

type ApiMessages = ReturnType<typeof apiMsg>;

const errJson = (m: ApiMessages, key: keyof ApiMessages, status: number, extra: Record<string, unknown> = {}) =>
  json({ error: m[key], message: m[key], code: `panel.${key}`, ...extra }, status);

/* Round8 editor stale-overwrite guard: reads return a content
   version, saves present it back. Parse the precondition strictly —
   a malformed version is a client bug, never silently dropped. */
function fileWritePrecondition(body: Record<string, unknown> | null):
  { expectedVersion?: string; createOnly?: boolean } | null {
  const expected = body?.expectedVersion;
  if (expected !== undefined
    && (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected))) {
    return null;
  }
  return {
    ...(typeof expected === 'string' ? { expectedVersion: expected } : {}),
    ...(body?.createOnly === true ? { createOnly: true } : {}),
  };
}

/** Map node-side stale/exists refusals to localized panel errors. */
function fileConflictResponse(error: unknown, m: ApiMessages): Response | null {
  if (!(error instanceof DockerEngineError) || error.status !== 409) return null;
  if (/has changed since it was opened|đã thay đổi kể từ lúc mở/.test(error.message)) {
    return errJson(m, 'fileChanged', 409);
  }
  if (/already exists|đã tồn tại/.test(error.message)) {
    return errJson(m, 'fileExists', 409);
  }
  return null;
}

function readableError(error: unknown, m: ApiMessages) {
  /* Intentional client errors (4xx from our own validation) keep their
     message; infrastructure failures (Docker/Proxmox/agent 5xx) can leak
     node names, endpoints, VMIDs and internal paths, so they are logged
     server-side and replaced with a generic message. */
  if (error instanceof DockerEngineError && error.status < 500) {
    // L9: Docker 4xx messages can carry host paths/node IPs — only pass
    // short messages without path/IP-shaped content.
    const safe = error.message.length <= 200
      && !/(\/|\\|\b\d{1,3}(\.\d{1,3}){3}\b)/.test(error.message);
    if (safe) return { status: error.status, message: error.message };
  }
  console.error('panel api error:', error instanceof Error ? error.message : error);
  return { status: 502, message: m.infraConnFailed };
}

/* Per-account+service+action rate limits: power/backup/snapshot/exec are
   expensive on the node, file/log reads are cheaper but still bounded. */
const panelLimiter = new RateLimiter();
const PANEL_RATE_LIMITS: Record<string, { limit: number; windowMs: number }> = {
  power: { limit: 10, windowMs: 60_000 },
  command: { limit: 60, windowMs: 60_000 },
  exec: { limit: 30, windowMs: 60_000 },
  vnc: { limit: 10, windowMs: 60_000 },
  'snapshot-create': { limit: 5, windowMs: 10 * 60_000 },
  'snapshot-rollback': { limit: 5, windowMs: 10 * 60_000 },
  'snapshot-delete': { limit: 10, windowMs: 10 * 60_000 },
  'backup-create': { limit: 3, windowMs: 30 * 60_000 },
  'backup-restore': { limit: 3, windowMs: 30 * 60_000 },
  'backup-delete': { limit: 10, windowMs: 10 * 60_000 },
  'game-backup-create': { limit: 3, windowMs: 30 * 60_000 },
  'game-backup-restore': { limit: 3, windowMs: 30 * 60_000 },
  'game-backup-delete': { limit: 10, windowMs: 10 * 60_000 },
  'game-backup-download': { limit: 20, windowMs: 10 * 60_000 },
  'snap-export': { limit: 5, windowMs: 30 * 60_000 },
  'snap-import': { limit: 3, windowMs: 30 * 60_000 },
  'snap-preview': { limit: 6, windowMs: 30 * 60_000 },
  'world-import': { limit: 3, windowMs: 30 * 60_000 },
  'world-preview': { limit: 6, windowMs: 30 * 60_000 },
  'file-upload': { limit: 30, windowMs: 10 * 60_000 },
  /* Handshake GET is cheap and precedes every batch/retry; sharing
     the POST bucket made a 30-file batch 429 its own tail (L3). */
  'file-upload-handshake': { limit: 60, windowMs: 10 * 60_000 },
  'sleep-toggle': { limit: 10, windowMs: 60_000 },
  'sleep-convert': { limit: 3, windowMs: 30 * 60_000 },
  'sleep-wake': { limit: 10, windowMs: 60_000 },
  'sleep-now': { limit: 10, windowMs: 60_000 },
  'sleep-link-rotate': { limit: 5, windowMs: 60_000 },
  'sleep-link-revoke': { limit: 5, windowMs: 60_000 },
  'subdomain-check': { limit: 60, windowMs: 60_000 },
  'subdomain-claim': { limit: 10, windowMs: 10 * 60_000 },
  'subdomain-rename': { limit: 10, windowMs: 10 * 60_000 },
  'subdomain-release': { limit: 5, windowMs: 10 * 60_000 },
  'addons-search': { limit: 60, windowMs: 60_000 },
  'addons-versions': { limit: 60, windowMs: 60_000 },
  'addons-install': { limit: 10, windowMs: 10 * 60_000 },
  'addons-remove': { limit: 20, windowMs: 10 * 60_000 },
  'addons-update-check': { limit: 6, windowMs: 10 * 60_000 },
  'addons-modpack-install': { limit: 3, windowMs: 10 * 60_000 },
  'addons-modpack-remove': { limit: 6, windowMs: 10 * 60_000 },
};
const PANEL_DEFAULT_RATE = { limit: 240, windowMs: 60_000 };

function panelRateLimited(
  accountId: number, serviceId: string, action: string, method = 'POST',
): boolean {
  const bucket = action === 'file-upload' && method === 'GET'
    ? 'file-upload-handshake' : action;
  const rule = PANEL_RATE_LIMITS[bucket] ?? PANEL_DEFAULT_RATE;
  return !panelLimiter.allow(
    `panel:${accountId}:${serviceId}:${bucket}`,
    rule.limit,
    rule.windowMs,
  );
}

/* api-authz: power on a sleep-enabled service spends/finalizes the
   OWNER wallet (start = wake + metering, stop/kill = settle the
   session) — the same reason sleep-wake/sleep-now are owner/full
   only. Limited staff must not route around that lock via power. */
function staffPowerOnSleepingService(service: ShopService, actorId: number): boolean {
  if (actorId === service.account_id || isFullAdmin(actorId)) return false;
  return Boolean(getSleepStatus(service.id)?.enabled);
}

async function serviceForRequest(context: Parameters<APIRoute>[0], m: ApiMessages) {
  const account = context.locals.account;
  if (!account) return { response: errJson(m, 'loginRequired', 401) };
  const service = getCustomerService(String(context.params.id ?? ''), account.id, (account.role === 'admin' && hasStaffPermission(account.id, 2)));
  if (!service) return { response: errJson(m, 'serverNotFound', 404) };
  const action = String(context.params.action ?? '');
  // Sleep actions carry their own guards (suspended/expired/wallet/cap) and
  // pay-by-play services have no monthly expiry, so they skip this gate.
  const sleepAction = action === 'sleep' || action.startsWith('sleep-')
    || action.startsWith('game-backup')
    || action.startsWith('snap-')
    /* Subdomain status/check/release stay available while suspended;
       claim/rename keep the active-service gate below. */
    || action === 'subdomain' || action === 'subdomain-check'
    || action === 'subdomain-release'
    /* Addon reads (installed list/search/versions) stay available while
       suspended; install/remove keep the active gate + module guard. */
    || action === 'addons' || action === 'addons-search'
    || action === 'addons-versions';
  // H4: pay-by-play has no monthly clock; active + pay-by-play is operable
  // regardless of the stale expires_at.
  const expired = service.expires_at <= Date.now() && !isPayByPlayService(service.id);
  if (!sleepAction && account.role !== 'admin' && (service.status !== 'active' || expired)) {
    return { response: errJson(m, 'serviceInactive', 423) };
  }
  // M6 (bughunt13): limited staff (bit 2) keep read/support access, but
  // mutations on suspended/expired services are owner-or-full-admin —
  // starting an abuse-suspended server must not defeat the suspension.
  const isOwner = account.id === service.account_id;
  if (!isOwner && !isFullAdmin(account.id)
    && context.request.method === 'POST'
    && (service.status !== 'active' || expired)) {
    return { response: errJson(m, 'serviceInactive', 423) };
  }
  return { service, account };
}

/* JSON bodies are capped before parsing (editor file writes are the
   largest legitimate payload at 1MB of content). */
const PANEL_JSON_CAP_BYTES = 2 * 1024 * 1024;

async function payload(request: Request) {
  try {
    const raw = await readTextBody(request, PANEL_JSON_CAP_BYTES);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch (error) {
    if (error instanceof BodyTooLargeError) throw error;
    return null;
  }
}

/*
 * Game panel adapter for Docker-core game servers.
 * The Micahost game panel speaks one action vocabulary; translate those
 * actions onto the Docker engine or, for mica-agent nodes, the
 * Mica Agent API here.
 */
const gameRoot = '/app';
/* Game file ops are confined to /app with symlink components refused. */
const gameFileOpts = { confineRoot: gameRoot };
const toContainerPath = (raw: string) => {
  const clean = `/${String(raw || '/').replace(/\\/g, '/').split('/').filter((part) => part && part !== '.' && part !== '..').join('/')}`;
  return clean === '/' ? gameRoot : `${gameRoot}${clean}`;
};

const isAgentNode = (node: InfraNode) => node.driver === 'mica-agent';

/* Bughunt52: docker-direct panel writes refuse past the plan disk cap,
   matching the agent quota and the published disk-cap copy. Usage is
   measured in the container; when it cannot be measured the write
   proceeds and StorageOpt (when the node supports it) still applies. */
async function dockerDiskCapRefused(
  service: ShopService,
  node: InfraNode,
  rootPath: string,
  replacedPaths: string[],
  incomingBytes: number,
): Promise<boolean> {
  const capBytes = parseSpecMb(service.disk, 0) * 1024 * 1024;
  if (capBytes <= 0 || incomingBytes <= 0) return false;
  const usage = await dockerPathUsageBytes(
    node, service.docker_container_id!, rootPath, replacedPaths);
  return diskCapExceeded(usage, incomingBytes, capBytes);
}
/* Game panel paths are relative to the server root; the agent file API
   takes paths relative to the server directory. */
const toAgentGameRel = (raw: string) => {
  const clean = String(raw || '/').replace(/\\/g, '/').split('/')
    .filter((part) => part && part !== '.' && part !== '..').join('/');
  return clean || '.';
};
/* Generic panel paths are container-absolute (/app, /root, ...); on an
   agent node only the bind-mounted server directory is reachable, so map
   the workspace roots onto it and treat the rest as server-relative. */
const toAgentRel = (service: ShopService, raw: string) => {
  const clean = `/${String(raw || '/').replace(/\\/g, '/').split('/').filter((part) => part && part !== '.' && part !== '..').join('/')}`;
  for (const root of [service.workspace_root, '/home/container', '/app', '/root']) {
    if (!root) continue;
    if (clean === root) return '.';
    if (clean.startsWith(`${root}/`)) return clean.slice(root.length + 1);
  }
  return clean === '/' ? '.' : clean.slice(1);
};

/* Bughunt46: Docker-direct file ops exec into the container, so a
   stopped/sleeping server cannot list or mutate files (agent nodes
   read the bind mount and work stopped). Fail plain with the remedy
   instead of a generic infra 502. */
const FILE_ACTIONS = new Set(['files', 'file', 'file-upload', 'file-folder', 'file-rename', 'file-delete', 'file-chmod']);
async function filesNeedRunning(node: InfraNode, containerId: string, action: string | undefined): Promise<boolean> {
  if (!action || !FILE_ACTIONS.has(action) || isAgentNode(node)) return false;
  const status = await inspectDockerContainer(node, containerId).catch(() => null);
  return status !== null && status.state !== 'running';
}

async function handleGameDockerGet(service: ShopService, action: string | undefined, url: URL, m: ApiMessages) {
  const node = getInfraNodeWithToken(service.infra_node_id!);
  if (!node) return errJson(m, 'dockerNodeMissing', 404);
  const containerId = service.docker_container_id!;
  if (await filesNeedRunning(node, containerId, action)) return errJson(m, 'filesNeedRunning', 409);
  if (action === 'status') return json({ installing: false, failed: false, ready: true });
  if (action === 'resources') {
    const status = await inspectContainerCore(node, containerId, { publishedHostPort: service.published_host_port, primaryContainerPort: primaryContainerPortForService(service.id) });
    return json({
      attributes: {
        current_state: status.state === 'running' ? 'running' : 'offline',
        resources: {
          // Hunt72: a failed stats read is unknown (null), never a
          // charted 0; disk usage is not measured on this path at all,
          // so it is null instead of a confident "0 B" (the panel
          // shows the plan cap with an unknown used value).
          cpu_absolute: status.statsAvailable === false ? null : status.cpuPercent,
          memory_bytes: status.statsAvailable === false ? null : status.memoryUsedBytes,
          memory_limit_bytes: status.memoryLimitBytes,
          disk_bytes: null,
          network_rx_bytes: status.statsAvailable === false ? null : status.netRxBytes,
          network_tx_bytes: status.statsAvailable === false ? null : status.netTxBytes,
          uptime: status.startedAt ? Math.max(0, Date.now() - Date.parse(status.startedAt)) : 0,
        },
      },
    });
  }
  if (action === 'console') return json({ mode: 'agent' });
  if (action === 'logs') {
    const logs = isAgentNode(node)
      ? await getAgentLogs(node, containerId, 300)
      : await getDockerContainerLogs(node, containerId, 300);
    return json({ lines: logs.split(/\r?\n/).filter(Boolean) });
  }
  if (action === 'files') {
    const directory = url.searchParams.get('directory') ?? '/';
    if (isAgentNode(node)) {
      const { entries } = await listAgentFiles(node, containerId, toAgentGameRel(directory));
      return json({
        data: entries.map((entry) => ({
          attributes: {
            name: entry.name,
            is_file: entry.type !== 'dir',
            size: entry.size,
            mode: entry.type === 'dir' ? 'drwxr-xr-x' : entry.type === 'symlink' ? 'lrwxrwxrwx' : '-rw-r--r--',
            mimetype: entry.type === 'dir' ? 'inode/directory' : 'application/octet-stream',
            modified_at: entry.modifiedAt ? new Date(entry.modifiedAt).toISOString() : null,
          },
        })),
      });
    }
    const { entries } = await listDockerFiles(node, containerId, toContainerPath(directory), gameFileOpts);
    return json({
      data: entries.map((entry) => ({
        attributes: {
          name: entry.name,
          is_file: !entry.isDir,
          size: Number.parseInt(entry.size, 10) || 0,
          mode: entry.perms,
          mimetype: entry.isDir ? 'inode/directory' : 'application/octet-stream',
          modified_at: entry.modified ?? null,
        },
      })),
    });
  }
  if (action === 'file-upload') {
    /* Upload handshake: the client POSTs multipart form data (field
       "files") to this same endpoint with ?directory=<dir>. */
    return json({
      url: `/api/panel/${encodeURIComponent(service.id)}/file-upload`,
      maxBytes: DOCKER_UPLOAD_CAP_BYTES,
    });
  }
  if (action === 'file') {
    const file = url.searchParams.get('file') ?? '';
    const { content, version } = isAgentNode(node)
      ? await readAgentFile(node, containerId, toAgentGameRel(file))
      : await readDockerFile(node, containerId, toContainerPath(file), gameFileOpts);
    return json({ contents: content, version });
  }
  return errJson(m, 'dockerUnsupported', 409);
}

const uploadByteWindows = new Map<string, { start: number; bytes: number }>();
function uploadBytesAllowed(accountId: number, serviceId: string, bytes: number): boolean {
  const key = `${accountId}:${serviceId}`;
  const now = Date.now();
  // L6: expired windows are pruned so the map cannot grow per service forever.
  if (uploadByteWindows.size > 1000) {
    for (const [k, w] of uploadByteWindows) {
      if (now - w.start >= 10 * 60_000) uploadByteWindows.delete(k);
    }
  }
  const window = uploadByteWindows.get(key);
  if (!window || now - window.start >= 10 * 60_000) {
    uploadByteWindows.set(key, { start: now, bytes });
    return bytes <= 256 * 1024 * 1024;
  }
  if (window.bytes + bytes > 256 * 1024 * 1024) return false;
  window.bytes += bytes;
  return true;
}

/** Give quota back when an upload is abandoned before any write. */
function uploadBytesRelease(accountId: number, serviceId: string, bytes: number): void {
  const window = uploadByteWindows.get(`${accountId}:${serviceId}`);
  if (window) window.bytes = Math.max(0, window.bytes - bytes);
}

async function handleGameDockerPost(service: ShopService, action: string | undefined, request: Request, m: ApiMessages, actorId: number) {
  const node = getInfraNodeWithToken(service.infra_node_id!);
  if (!node) return errJson(m, 'dockerNodeMissing', 404);
  const containerId = service.docker_container_id!;
  if (await filesNeedRunning(node, containerId, action)) return errJson(m, 'filesNeedRunning', 409);
  if (action === 'file-upload') {
    const url = new URL(request.url);
    const directory = url.searchParams.get('directory') ?? '/';
    const declared = Number(request.headers.get('content-length') ?? 0);
    if (declared > DOCKER_UPLOAD_CAP_BYTES + 1024 * 1024) {
      return errJson(m, 'uploadTooLarge', 413);
    }
    let form: FormData;
    try {
      // H11: streaming cap also for chunked uploads (no Content-Length).
      form = await withBodyCap(request, DOCKER_UPLOAD_CAP_BYTES + 1024 * 1024).formData();
    } catch {
      return errJson(m, 'uploadTooLarge', 413);
    }
    const uploaded = form.getAll('files').filter((entry): entry is File => entry instanceof File);
    if (!uploaded.length || uploaded.length > 20) return errJson(m, 'uploadInvalid', 400);
    // H11: validate EVERY file (name, per-file and TOTAL size) before
    // writing any, so a bad later file leaves no partial upload behind.
    const planned: Array<{ file: File; name: string }> = [];
    const seenNames = new Set<string>();
    let totalBytes = 0;
    for (const file of uploaded) {
      const rawName = file.name.split(/[\\/]/).pop() ?? '';
      // L3 + round8: control/bidi/reserved/trailing-dot names are
      // refused (server/upload-name.ts); duplicate names in one
      // multi-upload — including unicode-fold twins — would
      // silently overwrite each other.
      const name = validateUploadFileName(rawName);
      if (!name || seenNames.has(uploadNameFoldKey(name))) {
        return errJson(m, 'uploadInvalid', 400);
      }
      seenNames.add(uploadNameFoldKey(name));
      if (file.size > DOCKER_UPLOAD_CAP_BYTES) return errJson(m, 'uploadTooLarge', 413);
      totalBytes += file.size;
      if (totalBytes > DOCKER_UPLOAD_CAP_BYTES) return errJson(m, 'uploadTooLarge', 413);
      planned.push({ file, name });
    }
    // Byte quota per account+service: 256MB per 10 minutes.
    if (!uploadBytesAllowed(actorId, service.id, totalBytes)) {
      return errJson(m, 'uploadRateLimited', 429);
    }
    /* Client cancelled while the body was in flight: do not write
       to the node at all, and refund the byte quota (bughunt12 L2).
       A cancel after this point may still land — the tray copy says
       so instead of claiming the file was not written. */
    if (request.signal.aborted) {
      uploadBytesRelease(actorId, service.id, totalBytes);
      return json({ cancelled: true }, 499);
    }
    if (!isAgentNode(node) && await dockerDiskCapRefused(
      service, node, gameRoot,
      planned.map(({ name }) => toContainerPath(`${directory}/${name}`)),
      totalBytes,
    )) {
      uploadBytesRelease(actorId, service.id, totalBytes);
      return errJson(m, 'diskQuota', 413);
    }
    const saved: string[] = [];
    for (const { file, name } of planned) {
      if (request.signal.aborted) break;
      /* Đợt 23: the restore-conflict check at the top of POST is a
         TOCTOU snapshot — multipart parsing can take long enough
         for a restore to start meanwhile. Re-check immediately
         before each write; files already saved stay saved. */
      if (isRestoreInProgress(service.id)) {
        return errJson(m, 'restoreInProgress', 409);
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (isRestoreInProgress(service.id)) {
        return errJson(m, 'restoreInProgress', 409);
      }
      if (isAgentNode(node)) {
        await writeAgentFileBytes(node, containerId, toAgentGameRel(`${directory}/${name}`), bytes);
      } else {
        await writeDockerFileBytes(
          node, containerId, toContainerPath(`${directory}/${name}`), bytes,
          { ...gameFileOpts, maxBytes: DOCKER_UPLOAD_CAP_BYTES },
        );
      }
      saved.push(name);
    }
    return json({ uploaded: saved });
  }
  const body = await payload(request);
  if (action === 'power') {
    const signal = body?.signal;
    if (signal !== 'start' && signal !== 'stop' && signal !== 'restart' && signal !== 'kill') return errJson(m, 'powerInvalid', 400);
    // Round7: serialize power per service, guards rechecked inside
    // the lock — concurrent tabs' start/stop/restart interleaved
    // node calls in arbitrary order, and a queued start could land
    // after a restore took its lock or an egress hold landed.
    return withServicePowerLock(service.id, async () => {
      if (staffPowerOnSleepingService(service, actorId)) return errJson(m, 'sleepOwnerOnly', 403);
      const guard = panelPowerGuard(service.id, signal);
      if (!guard.allowed) return json({ error: m.guardBlocked, message: m.guardBlocked, code: 'panel.guardBlocked', detail: guard.reason }, 409);
      /* Bughunt8: quota-exceeded code services stay stopped until the
         next egress period / upgrade (full admin may override). */
      if ((signal === 'start' || signal === 'restart') && !isFullAdmin(actorId)) {
        const hold = codeEgressPowerHold(service.id);
        if (hold) return json({ error: hold, message: hold, code: 'panel.egressQuotaHold', detail: hold }, 409);
      }
      await runContainerCorePower(node, containerId, signal);
      noteExternalPower(service.id, signal);
      return json({ accepted: true });
    });
  }
  if (action === 'command') {
    const command = typeof body?.command === 'string' ? body.command.trim() : '';
    if (!command || command.length > 500 || /[\u0000-\u0008\u000a-\u001f\u007f\u0085\u2028\u2029]/.test(command)) {
      return errJson(m, 'cmdLength', 400);
    }
    /* Game commands go to the server process stdin via Docker attach
       (directly, or through the Mica Agent) — never shell exec (that was
       root shell for every customer). Output arrives via the log stream. */
    if (isAgentNode(node)) await sendAgentConsoleCommand(node, containerId, command);
    else await sendDockerConsoleCommand(node, containerId, command);
    return json({ accepted: true });
  }
  if (action === 'file') {
    const file = typeof body?.file === 'string' ? body.file : '';
    const contents = typeof body?.contents === 'string' ? body.contents : null;
    if (!file || contents === null || new TextEncoder().encode(contents).byteLength > 1_000_000) return errJson(m, 'fileLimit', 413);
    const precondition = fileWritePrecondition(body);
    if (!precondition) return errJson(m, 'fileLimit', 400);
    // Đợt 23: re-check right before the write (see upload loop).
    if (isRestoreInProgress(service.id)) return errJson(m, 'restoreInProgress', 409);
    try {
      const written = isAgentNode(node)
        ? await writeAgentFile(node, containerId, toAgentGameRel(file), contents, precondition)
        : await (async () => {
          if (await dockerDiskCapRefused(
            service, node, gameRoot, [toContainerPath(file)],
            new TextEncoder().encode(contents).byteLength,
          )) return null;
          return writeDockerFile(node, containerId, toContainerPath(file), contents, {
            ...gameFileOpts,
            expectedSha256: precondition.expectedVersion,
            createOnly: precondition.createOnly,
          });
        })();
      if (!written) return errJson(m, 'diskQuota', 413);
      return json({ saved: true, version: written.version });
    } catch (error) {
      const conflict = fileConflictResponse(error, m);
      if (conflict) return conflict;
      throw error;
    }
  }
  if (action === 'file-folder') {
    const directory = typeof body?.directory === 'string' ? body.directory : '';
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!directory || !name) return errJson(m, 'folderParams', 400);
    if (isAgentNode(node)) await mkdirAgentPath(node, containerId, toAgentGameRel(`${directory}/${name}`));
    else await mkdirDockerPath(node, containerId, toContainerPath(`${directory}/${name}`), gameFileOpts);
    return json({ created: true });
  }
  if (action === 'file-rename') {
    const directory = typeof body?.directory === 'string' ? body.directory : '';
    const from = typeof body?.from === 'string' ? body.from.trim() : '';
    const to = typeof body?.to === 'string' ? body.to.trim() : '';
    if (!directory || !from || !to) return errJson(m, 'renameParams', 400);
    if (isAgentNode(node)) {
      await renameAgentPath(node, containerId, toAgentGameRel(`${directory}/${from}`), toAgentGameRel(`${directory}/${to}`));
    } else {
      const src = toContainerPath(`${directory}/${from}`);
      const dst = toContainerPath(`${directory}/${to}`);
      await renameDockerPath(node, containerId, src, dst, gameFileOpts);
    }
    return json({ renamed: true });
  }
  if (action === 'file-delete') {
    const directory = typeof body?.directory === 'string' ? body.directory : '';
    const files = Array.isArray(body?.files) ? body.files : [];
    if (!directory || !files.length || files.length > 100 || files.some((file) => typeof file !== 'string')) {
      return errJson(m, 'deleteSelect', 400);
    }
    // L3: report partial failure with what actually completed instead
    // of a generic 502 after some entries are already gone.
    const completed: string[] = [];
    const failed: string[] = [];
    for (const file of files as string[]) {
      try {
        if (isAgentNode(node)) await deleteAgentPath(node, containerId, toAgentGameRel(`${directory}/${file}`));
        else await deleteDockerPath(node, containerId, toContainerPath(`${directory}/${file}`), gameFileOpts);
        completed.push(file);
      } catch {
        failed.push(file);
      }
    }
    if (failed.length) return errJson(m, 'infraConnFailed', 502, { completed, failed });
    return json({ deleted: true, completed });
  }
  if (action === 'file-chmod') {
    const directory = typeof body?.directory === 'string' ? body.directory : '';
    const files = Array.isArray(body?.files) ? body.files : [];
    if (!directory || !files.length || files.length > 100) {
      return errJson(m, 'chmodInvalid', 400);
    }
    // L3: validate every entry before applying any, then report partials.
    const plannedChmod: Array<{ file: string; mode: string }> = [];
    for (const entry of files) {
      const record = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
      const file = typeof record.file === 'string' ? record.file.trim() : '';
      const mode = typeof record.mode === 'string' ? record.mode.trim() : '';
      if (!file || !/^[0-7]{3,4}$/.test(mode)) return errJson(m, 'chmodInvalid', 400);
      /* Bughunt8: strip setuid/setgid/sticky — a customer chmod 4755
         on a root-owned workspace file planted a setuid-root binary. */
      plannedChmod.push({ file, mode: (Number.parseInt(mode, 8) & 0o777).toString(8).padStart(3, '0') });
    }
    const completed: string[] = [];
    const failed: string[] = [];
    for (const { file, mode } of plannedChmod) {
      try {
        if (isAgentNode(node)) {
          await chmodAgentPath(node, containerId, toAgentGameRel(`${directory}/${file}`), mode);
        } else {
          await chmodDockerPath(node, containerId, toContainerPath(`${directory}/${file}`), mode, gameFileOpts);
        }
        completed.push(file);
      } catch {
        failed.push(file);
      }
    }
    if (failed.length) return errJson(m, 'infraConnFailed', 502, { completed, failed });
    return json({ chmodded: true, completed });
  }
  return errJson(m, 'dockerUnsupported', 409);
}

async function handleVpsGet(service: ShopService, action: string | undefined, url: URL, m: ApiMessages) {
  if (!proxmoxConfigured()) return errJson(m, 'pveNotConfigured', 503);
  if (!service.proxmox_node || !service.proxmox_vmid) {
    return errJson(m, 'pveUnlinked', 409);
  }
  const node = service.proxmox_node;
  const vmid = service.proxmox_vmid;
  if (action === 'status' || action === 'resources') return json(await getProxmoxVmStatus(node, vmid));
  if (action === 'config') return json(await getProxmoxVmConfig(node, vmid));
  if (action === 'rrd') {
    const tf = url.searchParams.get('timeframe');
    const timeframe = tf === 'day' || tf === 'week' ? tf : 'hour';
    return json({ points: await getProxmoxVmRrdData(node, vmid, timeframe) });
  }
  if (action === 'snapshots') return json({ snapshots: await listProxmoxSnapshots(node, vmid) });
  if (action === 'backups') return json({ backups: await listProxmoxBackups(node, vmid) });
  if (action === 'tasks') return json({ tasks: await listProxmoxTasks(node, vmid, 25) });
  return errJson(m, 'vpsActionNotFound', 404);
}

async function handleVpsPost(service: ShopService, action: string | undefined, request: Request, m: ApiMessages, actorId: number) {
  if (!proxmoxConfigured()) return errJson(m, 'pveNotConfigured', 503);
  if (!service.proxmox_node || !service.proxmox_vmid) {
    return errJson(m, 'pveUnlinked', 409);
  }
  const node = service.proxmox_node;
  const vmid = service.proxmox_vmid;
  const body = await payload(request);

  if (action === 'power') {
    const signal = String(body?.signal ?? '').trim();
    const mapped = signal === 'restart' ? 'reboot' : signal;
    if (!['start', 'shutdown', 'reboot', 'stop'].includes(mapped)) {
      return errJson(m, 'powerInvalid', 400);
    }
    // Round7: same per-service power serialization as game/code.
    return withServicePowerLock(service.id, async () =>
      json(await runProxmoxPowerAction(node, vmid, mapped as 'start' | 'shutdown' | 'reboot' | 'stop')));
  }
  if (action === 'vnc') {
    const vnc = await createProxmoxVncProxy(node, vmid);
    const token = createVncWsToken({
      serviceId: service.id,
      accountId: actorId,
      node,
      vmid: Number(vmid),
      port: vnc.port,
      ticket: vnc.ticket,
    });
    return json({
      ok: true,
      token,
      // M11: the raw VNC ticket/password never leaves the server.
      wsPath: '/ws/vnc',
      devWsPort: Number(process.env.MICAHOST_API_PORT ?? 3001),
      wsUrlOverride: process.env.MICAHOST_VNC_WS_URL ?? '',
    });
  }
  if (action === 'snapshot-create') {
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const description = typeof body?.description === 'string' ? body.description.trim() : '';
    if (!name) return errJson(m, 'snapshotNameReq', 400);
    return json(await createProxmoxSnapshot(node, vmid, name, description));
  }
  if (action === 'snapshot-rollback') {
    if (body?.confirm !== true) return errJson(m, 'powerInvalid', 400);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    return json(await rollbackProxmoxSnapshot(node, vmid, name));
  }
  if (action === 'snapshot-delete') {
    if (body?.confirm !== true) return errJson(m, 'powerInvalid', 400);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    return json(await deleteProxmoxSnapshot(node, vmid, name));
  }
  if (action === 'backup-create') {
    const storage = typeof body?.storage === 'string' ? body.storage : undefined;
    const notes = typeof body?.notes === 'string' ? body.notes : undefined;
    /* A client-supplied scheduled-backup marker would make this
       manual backup a retention-pruning candidate; template braces
       are Proxmox notes-template syntax, not user text. */
    if (notes && (/^\s*micahost-auto-/i.test(notes) || notes.includes('{{') || notes.includes('}}'))) {
      return errJson(m, 'powerInvalid', 400);
    }
    return json(await createProxmoxBackup(node, vmid, storage, notes));
  }
  if (action === 'backup-restore') {
    if (body?.confirm !== true) return errJson(m, 'powerInvalid', 400);
    const volid = typeof body?.volid === 'string' ? body.volid : '';
    return json(await restoreProxmoxBackup(node, vmid, volid));
  }
  if (action === 'backup-delete') {
    if (body?.confirm !== true) return errJson(m, 'powerInvalid', 400);
    const storage = typeof body?.storage === 'string' ? body.storage : '';
    const volid = typeof body?.volid === 'string' ? body.volid : '';
    await deleteProxmoxBackup(node, vmid, storage, volid);
    return json({ deleted: true });
  }
  return errJson(m, 'vpsActionNotFound', 404);
}

async function handleDockerGet(service: ShopService, action: string | undefined, url: URL, m: ApiMessages) {
  const node = getInfraNodeWithToken(service.infra_node_id!);
  if (!node) return errJson(m, 'dockerNodeMissing', 404);
  if (action === 'status' || action === 'resources') {
    return json(await inspectContainerCore(node, service.docker_container_id!, { publishedHostPort: service.published_host_port, primaryContainerPort: primaryContainerPortForService(service.id) }));
  }
  if (action === 'logs') {
    const tail = Number(url.searchParams.get('tail') ?? 120);
    const safeTail = Number.isFinite(tail) ? tail : 120;
    return json({
      logs: isAgentNode(node)
        ? await getAgentLogs(node, service.docker_container_id!, safeTail)
        : await getDockerContainerLogs(node, service.docker_container_id!, safeTail),
    });
  }
  if (action === 'files-list') {
    const dir = url.searchParams.get('path') || (service.panel_type === 'vps' ? '/root' : '/app');
    if (isAgentNode(node)) {
      const { entries } = await listAgentFiles(node, service.docker_container_id!, toAgentRel(service, dir));
      return json({
        path: dir,
        entries: entries.map((entry) => ({
          name: entry.name,
          isDir: entry.type === 'dir',
          size: String(entry.size),
          perms: entry.type === 'dir' ? 'drwxr-xr-x' : entry.type === 'symlink' ? 'lrwxrwxrwx' : '-rw-r--r--',
          modified: entry.modifiedAt ? new Date(entry.modifiedAt).toISOString() : undefined,
        })),
      });
    }
    return json(await listDockerFiles(node, service.docker_container_id!, dir));
  }
  if (action === 'files-read') {
    const file = url.searchParams.get('path') || '';
    if (isAgentNode(node)) {
      const { content, version } = await readAgentFile(node, service.docker_container_id!, toAgentRel(service, file));
      return json({ path: file, content, version });
    }
    return json(await readDockerFile(node, service.docker_container_id!, file));
  }
  return errJson(m, 'containerActionNotFound', 404);
}

async function handleDockerPost(service: ShopService, action: string | undefined, request: Request, m: ApiMessages, actorId: number) {
  const node = getInfraNodeWithToken(service.infra_node_id!);
  if (!node) return errJson(m, 'dockerNodeMissing', 404);
  const body = await payload(request);
  if (action === 'power') {
    const signal = String(body?.signal ?? '').trim();
    const mapped = signal === 'shutdown' ? 'stop' : signal === 'reboot' ? 'restart' : signal;
    if (!['start', 'stop', 'restart', 'kill'].includes(mapped)) {
      return errJson(m, 'powerInvalid', 400);
    }
    return withServicePowerLock(service.id, async () => {
      if (staffPowerOnSleepingService(service, actorId)) return errJson(m, 'sleepOwnerOnly', 403);
      const guard = panelPowerGuard(service.id, mapped as 'start' | 'stop' | 'restart' | 'kill');
      if (!guard.allowed) return json({ error: m.guardBlocked, message: m.guardBlocked, code: 'panel.guardBlocked', detail: guard.reason }, 409);
      await runContainerCorePower(node, service.docker_container_id!, mapped as 'start' | 'stop' | 'restart' | 'kill');
      noteExternalPower(service.id, mapped as 'start' | 'stop' | 'restart' | 'kill');
      return json({ accepted: true });
    });
  }
  if (action === 'exec') {
    /* Mica Agent deliberately has no shell exec endpoint; the console
       command path (stdin) and file API cover game/web operation. */
    if (isAgentNode(node)) return errJson(m, 'dockerUnsupported', 409);
    const command = typeof body?.command === 'string' ? body.command.trim() : '';
    if (!command || command.length > 500) {
      return errJson(m, 'cmdLength', 400);
    }
    return json(await execDockerContainerCommand(node, service.docker_container_id!, command));
  }
  if (action === 'files-write') {
    const filePath = typeof body?.path === 'string' ? body.path.trim() : '';
    const content = typeof body?.content === 'string' ? body.content : null;
    /* Empty path fell back to /root in cleanContainerPath and a
       non-string content silently truncated the file to empty. */
    if (!filePath || content === null) return errJson(m, 'fileLimit', 400);
    if (new TextEncoder().encode(content).byteLength > 1_048_576) {
      return errJson(m, 'fileLimit', 400);
    }
    const precondition = fileWritePrecondition(body);
    if (!precondition) return errJson(m, 'fileLimit', 400);
    // Đợt 23: re-check right before the write (see upload loop).
    if (isRestoreInProgress(service.id)) return errJson(m, 'restoreInProgress', 409);
    try {
      if (isAgentNode(node)) {
        const written = await writeAgentFile(
          node, service.docker_container_id!, toAgentRel(service, filePath), content, precondition);
        return json({ path: filePath, version: written.version });
      }
      if (await dockerDiskCapRefused(
        service, node, service.workspace_root || '/app', [filePath],
        new TextEncoder().encode(content).byteLength,
      )) return errJson(m, 'diskQuota', 413);
      return json(await writeDockerFile(node, service.docker_container_id!, filePath, content, {
        expectedSha256: precondition.expectedVersion,
        createOnly: precondition.createOnly,
      }));
    } catch (error) {
      const conflict = fileConflictResponse(error, m);
      if (conflict) return conflict;
      throw error;
    }
  }
  if (action === 'files-mkdir') {
    const dirPath = typeof body?.path === 'string' ? body.path.trim() : '';
    if (!dirPath) return errJson(m, 'fileLimit', 400);
    if (isAgentNode(node)) {
      await mkdirAgentPath(node, service.docker_container_id!, toAgentRel(service, dirPath));
      return json({ path: dirPath });
    }
    return json(await mkdirDockerPath(node, service.docker_container_id!, dirPath));
  }
  if (action === 'files-delete') {
    const targetPath = typeof body?.path === 'string' ? body.path.trim() : '';
    if (!targetPath) return errJson(m, 'fileLimit', 400);
    if (isAgentNode(node)) {
      await deleteAgentPath(node, service.docker_container_id!, toAgentRel(service, targetPath));
      return json({ deleted: true });
    }
    return json(await deleteDockerPath(node, service.docker_container_id!, targetPath));
  }
  return errJson(m, 'containerActionNotFound', 404);
}

async function handleWebGet(service: ShopService, action: string | undefined, url: URL, m: ApiMessages) {
  if (service.docker_container_id && service.infra_node_id) {
    return handleDockerGet(service, action, url, m);
  }
  if (action === 'status' || action === 'resources') {
    return json({
      mode: service.hosting_username ? 'directadmin' : 'manual',
      status: service.status,
      hostname: customerDisplayHost(service.hostname),
      managementUrl: customerPanelUrl(service.management_url) || null,
    });
  }
  return errJson(m, 'dockerUnsupported', 409);
}

async function handleWebPost(service: ShopService, action: string | undefined, request: Request, m: ApiMessages, actorId: number) {
  if (!service.docker_container_id || !service.infra_node_id) {
    return errJson(m, 'dockerUnlinked', 409);
  }
  return handleDockerPost(service, action, request, m, actorId);
}

async function handleSleepGet(service: ShopService, actorId: number, m: ApiMessages) {
  // M6 (bughunt13): the signed wake link is a bearer credential for the
  // owner's wallet — only owner/full-admin receive it (and balance/cap).
  const privileged = actorId === service.account_id || isFullAdmin(actorId);
  const status = getSleepStatus(service.id, Date.now(), { includeWakeLink: privileged });
  if (!status) return errJson(m, 'serverNotFound', 404);
  if (!privileged) {
    return json({ sleep: {
      ...status,
      wakeLinkPath: null,
      wakeLinkConfigured: false,
      wakeLinkExpiresAt: null,
      balanceVnd: 0,
      spendingCapVnd: 0,
      spendingCapSetting: null,
      capRemainingVnd: null,
      conversionCreditVnd: 0,
      usage30dCostVnd: 0,
      usage30dSeconds: 0,
      wakeBlockedReason: null,
      capReached: false,
      capIsDefault: false,
      canWake: false,
      monthlyPriceVnd: 0,
      diskFeeMonthlyVnd: 0,
      diskDailyVnd: 0,
      disk30dCostVnd: 0,
      totalCostVnd: 0,
      sessionCostVnd: 0,
    } });
  }
  return json({ sleep: status });
}

async function handleSleepPost(service: ShopService, accountId: number, action: string | undefined, request: Request, actorId: number, m: ApiMessages) {
  // H10: sleep actions spend/credit the OWNER wallet and convert is an
  // irreversible plan change — limited staff (perm bit 2) must not run
  // them on customer services. Owner or full admin only, audit-logged.
  if (actorId !== service.account_id && !isFullAdmin(actorId)) {
    return errJson(m, 'sleepOwnerOnly', 403);
  }
  const body = await payload(request);
  // Bughunt42: every sleep POST response carries the wake-link state;
  // rotate used to return a status without the new link, so the row
  // vanished until the next poll (and forever after revoke/expiry).
  const withWakeLink = () => getSleepStatus(service.id, Date.now(), { includeWakeLink: true });
  try {
    if (actorId !== service.account_id) {
      recordPanelOperation(service.id, actorId, `Thao tác ${action} bởi quản trị #${actorId} trên dịch vụ của khách #${service.account_id}`);
    }
    if (action === 'sleep-toggle') {
      const enabled = body?.enabled === true;
      const idleMinutes = typeof body?.idleMinutes === 'number' ? body.idleMinutes : undefined;
      const spendingCapVnd = body?.spendingCapVnd === null || typeof body?.spendingCapVnd === 'number'
        ? body.spendingCapVnd as number | null : undefined;
      const meteringMinutes = typeof body?.meteringMinutes === 'number' ? body.meteringMinutes : undefined;
      await setSleepSettings(service.id, accountId, { enabled, idleMinutes, spendingCapVnd, meteringMinutes });
      return json({ sleep: withWakeLink() });
    }
    if (action === 'sleep-convert') {
      if (body?.confirm !== true) return errJson(m, 'powerInvalid', 400);
      const result = await convertToPayByPlay(service.id, accountId);
      return json({ sleep: withWakeLink() ?? result.status, creditVnd: result.creditVnd });
    }
    if (action === 'sleep-wake') { await wakeService(service.id, accountId); return json({ sleep: withWakeLink() }); }
    if (action === 'sleep-link-rotate') {
      // No dormant links: minting while auto-sleep is off would make a
      // link go live unseen when the owner later enables auto-sleep.
      if (!getSleepStatus(service.id)?.enabled) return errJson(m, 'wakeLinkDisabled', 409);
      const path = rotateWakeLink(service.id, process.env, Date.now(), database());
      if (!path) return errJson(m, 'wakeLinkDisabled', 409);
      return json({ sleep: withWakeLink() });
    }
    if (action === 'sleep-link-revoke') {
      revokeWakeLinks(service.id, Date.now(), database());
      return json({ sleep: withWakeLink() });
    }
    if (action === 'sleep-now') { await sleepServiceNow(service.id, accountId); return json({ sleep: withWakeLink() }); }
  } catch (error) {
    // L9: sleep errors are whitelisted; internal messages never leak raw.
    const raw = error instanceof Error ? error.message : '';
    const known = [
      'Chưa bật chế độ tự ngủ', 'Số dư ví', 'Dịch vụ đã hết hạn',
      'Dịch vụ đang bị tạm ngưng', 'chưa được gắn máy chủ',
      'không đủ số dư', 'đã đạt giới hạn', 'Chỉ chủ dịch vụ',
      'Link đánh thức chưa được bật',
    ];
    console.error('[panel sleep]', raw);
    const knownMsg = known.some((part) => raw.includes(part)) ? raw : null;
    return json({
      // `error` localized by lang; raw VI detail kept in `message` only.
      error: m.sleepFailed === errorsVi['panel.sleepFailed'] ? (knownMsg ?? m.sleepFailed) : m.sleepFailed,
      message: m.sleepFailed === errorsVi['panel.sleepFailed'] ? (knownMsg ?? m.sleepFailed) : m.sleepFailed,
      code: 'panel.sleepFailed',
    }, 409);
  }
  return errJson(m, 'actionNotFound', 404);
}


/* Free game subdomain (server/shop/subdomain.ts). Claim/rename/release
   change the server's public identity, so like sleep actions they are
   owner-or-full-admin only; limited staff may view the current address.
   DNS sync runs immediately after a mutation so the panel shows the
   real sync state; the minute scheduler reconciles retries. */
function subdomainErrorResponse(error: unknown, m: ApiMessages, isEn: boolean) {
  if (error instanceof SubdomainError) {
    const dict = isEn ? errorsEn : errorsVi;
    const code = `subdomain.${error.code}`;
    const localized = (dict as Record<string, string>)[code];
    /* VI module messages carry the specifics (fqdn, cooldown hours);
       EN clients get the dictionary text for the stable code. */
    const text = isEn ? (localized ?? m.subdomainFailed) : error.message;
    return json({ error: text, message: text, code }, error.status);
  }
  console.error('panel subdomain api error:', error instanceof Error ? error.message : error);
  return errJson(m, 'subdomainFailed', 502);
}

async function handleSubdomainGet(service: ShopService, action: string, url: URL, actorId: number, m: ApiMessages, isEn: boolean) {
  try {
    if (action === 'subdomain') {
      return json({ subdomain: customerGameSubdomainView(getGameSubdomain(service.id)) });
    }
    if (action === 'subdomain-check') {
      if (actorId !== service.account_id && !isFullAdmin(actorId)) {
        return errJson(m, 'subdomainOwnerOnly', 403);
      }
      return json({
        check: checkSubdomainAvailability({
          accountId: service.account_id,
          serviceId: service.id,
          name: url.searchParams.get('name') ?? '',
        }),
      });
    }
  } catch (error) {
    return subdomainErrorResponse(error, m, isEn);
  }
  return errJson(m, 'actionNotFound', 404);
}

async function handleSubdomainPost(service: ShopService, action: string, request: Request, actorId: number, m: ApiMessages, isEn: boolean) {
  if (actorId !== service.account_id && !isFullAdmin(actorId)) {
    return errJson(m, 'subdomainOwnerOnly', 403);
  }
  try {
    const body = await payload(request);
    const name = typeof body?.name === 'string' ? body.name : '';
    if (action === 'subdomain-claim') {
      claimGameSubdomain(
        { serviceId: service.id, accountId: service.account_id, name },
        { actorId },
      );
    } else if (action === 'subdomain-rename') {
      renameGameSubdomain(
        { serviceId: service.id, accountId: service.account_id, name },
        { actorId },
      );
    } else if (action === 'subdomain-release') {
      if (body?.confirm !== true) return errJson(m, 'subdomainReleaseConfirm', 400);
      releaseGameSubdomain(
        { serviceId: service.id, accountId: service.account_id, reason: 'released' },
        { actorId },
      );
    } else {
      return errJson(m, 'actionNotFound', 404);
    }
    return json({ subdomain: customerGameSubdomainView(await syncGameSubdomainForService(service.id)) });
  } catch (error) {
    return subdomainErrorResponse(error, m, isEn);
  }
}

/* Game/code file backups (server/service-backups.ts). Destructive or
   data-bearing actions (create/restore/delete/download) are
   owner-or-full-admin only, like sleep actions (L12: limited staff
   creating manual backups burns the owner's slots/cooldown); limited
   staff may view status. */
const BACKUP_ACTIONS = new Set([
  'game-backups', 'game-backup-create', 'game-backup-restore',
  'game-backup-delete', 'game-backup-download',
]);

function backupErrorResponse(error: unknown, m: ApiMessages, isEn: boolean) {
  if (error instanceof BackupError) {
    // Module messages are Vietnamese; map the stable codes via locale dict.
    const dict = isEn ? errorsEn : errorsVi;
    const code = `backup.${error.code}`;
    const text = (dict as Record<string, string>)[code] ?? (isEn ? m.backupFailed : error.message);
    return json({ error: text, message: text, code }, error.status);
  }
  console.error('panel backup api error:', error instanceof Error ? error.message : error);
  return errJson(m, 'backupFailed', 502);
}

async function handleBackupGet(service: ShopService, action: string, url: URL, actorId: number, m: ApiMessages, isEn: boolean) {
  try {
    if (action === 'game-backups') {
      const status = getBackupStatus(service.id);
      if (!status) return errJson(m, 'serverNotFound', 404);
      const snapshot = getSnapshotStatus(service.id);
      /* The panel polls this action (not snap-status): a queued
         re-rent import whose service just became ready starts now
         instead of waiting for the scheduler tick. */
      if (snapshot?.pendingImport?.status === 'queued') {
        kickPendingSnapshotImports();
      }
      return json({ backups: status, snapshot, worldImport: getWorldImportStatus(service.id) });
    }
    if (action === 'game-backup-download') {
      if (actorId !== service.account_id && !isFullAdmin(actorId)) {
        return errJson(m, 'backupOwnerOnly', 403);
      }
      const backupId = url.searchParams.get('backupId') ?? '';
      const { backup, filePath, fileName, sizeBytes } = resolveBackupDownload(service.id, backupId, service.account_id);
      if (actorId !== service.account_id) {
        recordPanelOperation(service.id, actorId, `Tải bản sao lưu ${backup.id.slice(0, 8)} bởi quản trị #${actorId}`);
      }
      // M5: pull-based stream — slow clients cannot balloon panel RAM.
      const stream = fileReadableStream(filePath);
      return new Response(stream, {
        headers: {
          'Content-Type': 'application/gzip',
          'Content-Length': String(sizeBytes),
          'Content-Disposition': `attachment; filename="${fileName}"`,
          'Cache-Control': 'no-store',
          ...(backup.sha256 ? { 'x-mica-backup-sha256': backup.sha256 } : {}),
        },
      });
    }
  } catch (error) {
    return backupErrorResponse(error, m, isEn);
  }
  return errJson(m, 'actionNotFound', 404);
}

async function handleBackupPost(service: ShopService, action: string, request: Request, actorId: number, m: ApiMessages, isEn: boolean) {
  const ownerOrFullAdmin = actorId === service.account_id || isFullAdmin(actorId);
  try {
    const body = await payload(request);
    if (action === 'game-backup-create' && !ownerOrFullAdmin) {
      return errJson(m, 'backupManageOwnerOnly', 403);
    }
    if (action === 'game-backup-create') {
      const backup = await createServiceBackup(service.id, 'manual', { accountId: service.account_id });
      if (actorId !== service.account_id) {
        recordPanelOperation(service.id, actorId, `Tạo bản sao lưu thủ công bởi nhân sự #${actorId}`);
      }
      return json({ backup, backups: getBackupStatus(service.id) });
    }
    if (!ownerOrFullAdmin) {
      return errJson(m, 'backupManageOwnerOnly', 403);
    }
    const backupId = typeof body?.backupId === 'string' ? body.backupId : '';
    if (action === 'game-backup-delete') {
      deleteServiceBackup(service.id, backupId, service.account_id);
      if (actorId !== service.account_id) {
        recordPanelOperation(service.id, actorId, `Xóa bản sao lưu ${backupId.slice(0, 8)} bởi quản trị #${actorId}`);
      }
      return json({ deleted: true, backups: getBackupStatus(service.id) });
    }
    if (action === 'game-backup-restore') {
      if (body?.confirm !== true) {
        return errJson(m, 'restoreConfirmRequired', 400);
      }
      const result = await restoreServiceBackup(service.id, backupId, { accountId: service.account_id });
      if (actorId !== service.account_id) {
        recordPanelOperation(service.id, actorId, `Khôi phục bản sao lưu ${backupId.slice(0, 8)} bởi quản trị #${actorId} trên dịch vụ của khách #${service.account_id}`);
      }
      return json({
        restored: true,
        files: result.files,
        wasRunning: result.wasRunning,
        preRestoreBackupId: result.preRestoreBackupId,
        backups: getBackupStatus(service.id),
      });
    }
  } catch (error) {
    return backupErrorResponse(error, m, isEn);
  }
  return errJson(m, 'actionNotFound', 404);
}

/* .micasnap portable snapshot (server/micasnap.ts, docs/micasnap.md).
   Export stays available while suspended/expired inside the 7-day
   download window; import requires an active service (module guard).
   Owner-or-full-admin only, like backup download/restore. */
const SNAP_ACTIONS = new Set(['snap-status', 'snap-export', 'snap-import', 'snap-preview', 'snap-pending-cancel']);

function snapErrorResponse(error: unknown, m: ApiMessages, isEn: boolean) {
  if (error instanceof SnapError) {
    const dict = isEn ? errorsEn : errorsVi;
    const code = `snap.${error.code}`;
    /* VI keeps the detailed module message (file names, safety id);
       EN maps by stable code like backups. */
    const text = isEn
      ? ((dict as Record<string, string>)[code] ?? m.snapFailed)
      : error.message;
    return json({ error: text, message: text, code }, error.status);
  }
  console.error('panel snap api error:', error instanceof Error ? error.message : error);
  return errJson(m, 'snapFailed', 502);
}

async function handleSnapGet(service: ShopService, action: string, actorId: number, m: ApiMessages, isEn: boolean) {
  try {
    if (action === 'snap-status') {
      const status = getSnapshotStatus(service.id);
      if (!status) return errJson(m, 'serverNotFound', 404);
      /* Panel is watching: a queued re-rent import whose service just
         became ready starts now instead of on the scheduler tick. */
      if (status.pendingImport?.status === 'queued') {
        kickPendingSnapshotImports();
      }
      return json({ snapshot: status });
    }
    if (action === 'snap-export') {
      if (actorId !== service.account_id && !isFullAdmin(actorId)) {
        return errJson(m, 'snapOwnerOnly', 403);
      }
      const result = await exportSnapshot(service.id, { accountId: service.account_id });
      if (actorId !== service.account_id) {
        recordPanelOperation(service.id, actorId, `Xuất bản chụp .micasnap bởi quản trị #${actorId}`);
      }
      return new Response(streamSnapshotFile(result.filePath), {
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(result.sizeBytes),
          'Content-Disposition': `attachment; filename="${result.fileName}"`,
          'Cache-Control': 'no-store',
          'x-mica-snap-sha256': result.sha256,
        },
      });
    }
  } catch (error) {
    return snapErrorResponse(error, m, isEn);
  }
  return errJson(m, 'actionNotFound', 404);
}

async function handleSnapPost(service: ShopService, action: string, request: Request, url: URL, actorId: number, m: ApiMessages, isEn: boolean) {
  if (actorId !== service.account_id && !isFullAdmin(actorId)) {
    return errJson(m, 'snapOwnerOnly', 403);
  }
  if (action === 'snap-pending-cancel') {
    try {
      const pending = cancelPendingSnapshotImport(service.id, {
        accountId: service.account_id,
      });
      if (actorId !== service.account_id) {
        recordPanelOperation(service.id, actorId, `Hủy bản chụp .micasnap chờ nhập bởi quản trị #${actorId}`);
      }
      return json({ cancelled: true, pending, snapshot: getSnapshotStatus(service.id) });
    } catch (error) {
      return snapErrorResponse(error, m, isEn);
    }
  }
  if (action !== 'snap-import' && action !== 'snap-preview') {
    return errJson(m, 'actionNotFound', 404);
  }
  if (action === 'snap-import' && url.searchParams.get('confirm') !== '1') {
    return errJson(m, 'snapImportConfirm', 400);
  }
  let uploadPath: string | null = null;
  let consumed = false;
  try {
    /* Raw body streams to a capped temp file (no multipart RAM copy);
       the module validates the whole file before touching the server.
       Preview is the manifest pre-check behind the confirm dialog;
       import either runs now or queues until provisioning finishes. */
    uploadPath = await receiveSnapshotUpload(request.body, undefined, { contentLength: Number(request.headers.get('content-length')) || null });
    if (action === 'snap-preview') {
      const preview = await previewSnapshotImport(service.id, uploadPath, {
        accountId: service.account_id,
      });
      return json({ preview, snapshot: getSnapshotStatus(service.id) });
    }
    const submitted = await submitSnapshotImport(service.id, uploadPath, {
      accountId: service.account_id, actorId,
      fileName: url.searchParams.get('name') ?? undefined,
    });
    consumed = submitted.consumedFile;
    if (actorId !== service.account_id) {
      recordPanelOperation(service.id, actorId, `Nhập bản chụp .micasnap bởi quản trị #${actorId} trên dịch vụ của khách #${service.account_id}`);
    }
    if (submitted.state === 'queued') {
      return json({
        queued: true,
        pending: submitted.pending,
        snapshot: getSnapshotStatus(service.id),
      });
    }
    const result = submitted.result;
    return json({
      imported: true,
      files: result.files,
      artifactsInstalled: result.artifactsInstalled,
      modpackInstalled: result.modpackInstalled,
      variablesApplied: result.variablesApplied,
      preImportBackupId: result.preImportBackupId,
      wasRunning: result.wasRunning,
      backups: getBackupStatus(service.id),
      snapshot: getSnapshotStatus(service.id),
    });
  } catch (error) {
    return snapErrorResponse(error, m, isEn);
  } finally {
    if (uploadPath && !consumed) discardSnapshotUpload(uploadPath);
  }
}

/* Minecraft world .zip import (server/world-import.ts,
   docs/world-import.md). Owner-or-full-admin only, like snap import;
   preview validates + summarizes, import needs confirm=1 and either
   replaces the world (safety backup first) or fails untouched. */
const WORLD_ACTIONS = new Set(['world-preview', 'world-import']);

function worldErrorResponse(error: unknown, m: ApiMessages, isEn: boolean) {
  if (error instanceof WorldImportError) {
    const dict = isEn ? errorsEn : errorsVi;
    const code = `world.${error.code}`;
    /* VI keeps the detailed module message (file names, safety id);
       EN maps by stable code like backups/snap. */
    const text = isEn
      ? ((dict as Record<string, string>)[code] ?? m.worldFailed)
      : error.message;
    return json({ error: text, message: text, code }, error.status);
  }
  console.error('panel world api error:', error instanceof Error ? error.message : error);
  return errJson(m, 'worldFailed', 502);
}

async function handleWorldPost(service: ShopService, action: string, request: Request, url: URL, actorId: number, m: ApiMessages, isEn: boolean) {
  if (actorId !== service.account_id && !isFullAdmin(actorId)) {
    return errJson(m, 'worldOwnerOnly', 403);
  }
  if (action === 'world-import' && url.searchParams.get('confirm') !== '1') {
    return errJson(m, 'worldImportConfirm', 400);
  }
  /* Security round5: eligibility before receiving the body. An owner
     of an ineligible/expired/Bedrock/non-Minecraft service could
     repeatedly stream uploads up to the cap only to be rejected
     after the transfer; module checks still run for races. */
  try {
    assertWorldImportEligible(service.id);
  } catch (error) {
    return worldErrorResponse(error, m, isEn);
  }
  let uploadPath: string | null = null;
  try {
    /* Raw body streams to a capped temp file (no multipart RAM copy);
       the module validates the whole zip before touching the server. */
    uploadPath = await receiveWorldUpload(request.body, undefined, { contentLength: Number(request.headers.get('content-length')) || null });
    if (action === 'world-preview') {
      const preview = await previewWorldImport(service.id, uploadPath, {
        accountId: service.account_id,
      });
      return json({ preview, worldImport: getWorldImportStatus(service.id) });
    }
    const result = await importWorldZip(service.id, uploadPath, {
      accountId: service.account_id, actorId,
      fileName: url.searchParams.get('name') ?? undefined,
    });
    if (actorId !== service.account_id) {
      recordPanelOperation(service.id, actorId, `Nhập world .zip bởi quản trị #${actorId} trên dịch vụ của khách #${service.account_id}`);
    }
    return json({
      imported: true,
      files: result.files,
      bytes: result.bytes,
      targetPaths: result.targetPaths,
      preImportBackupId: result.preImportBackupId,
      wasRunning: result.wasRunning,
      summary: result.summary,
      backups: getBackupStatus(service.id),
      worldImport: getWorldImportStatus(service.id),
    });
  } catch (error) {
    return worldErrorResponse(error, m, isEn);
  } finally {
    if (uploadPath) discardWorldUpload(uploadPath);
  }
}

/* One-click plugin/mod installer (server/modpack-installer.ts).
   Reads (installed/search/versions) are open to anyone with panel
   access to the service; install/remove/update-check are
   owner-or-full-admin only (update-check is bulk upstream work, M4).
   Suspended/expired guards live in the module (all actors). */
const ADDON_ACTIONS = new Set([
  'addons', 'addons-search', 'addons-versions',
  'addons-install', 'addons-remove', 'addons-update-check',
  'addons-modpack-install', 'addons-modpack-remove',
]);

function addonErrorResponse(error: unknown, m: ApiMessages, isEn: boolean) {
  if (error instanceof InstallerError) {
    const dict = isEn ? errorsEn : errorsVi;
    const code = `addons.${error.code}`;
    const text = isEn || !/[^\x00-\x7F]/.test(error.message)
      ? ((dict as Record<string, string>)[code] ?? m.addonsFailed)
      : error.message;
    /* L3: exact server-resolved file name for the overwrite confirm.
       L9 (bughunt9): path detail rides along so EN users get the same
       file/path specificity VI users get from the message. */
    return json({
      error: text, message: text, code,
      ...(error.detail?.fileName ? { fileName: error.detail.fileName } : {}),
      ...(error.detail?.path ? { path: error.detail.path } : {}),
    }, error.status);
  }
  console.error('panel addons api error:', error instanceof Error ? error.message : error);
  return errJson(m, 'addonsFailed', 502);
}

function addonContext(service: ShopService) {
  const ctx = getInstallerContext(service.id);
  if (!ctx) throw new InstallerError('not-found', 'service not found', 404);
  return ctx;
}

async function addonState(service: ShopService) {
  const ctx = addonContext(service);
  const pack = ctx.profile?.modpack ? getInstalledModpack(service.id) : null;
  return {
    supported: Boolean(ctx.profile),
    reason: ctx.reason,
    operable: ctx.operable,
    profile: ctx.profile,
    /* L6 (bughunt9): an install running in another tab/request is
       visible after reload instead of looking idle. */
    installBusy: getServiceInstallLockState(service.id).busy,
    /* Live install phase/counts for the task tray; polled at 2s,
       well inside the 240/min panel default rate limit. */
    opProgress: getOpProgress(service.id),
    /* Terminal outcome of the last finished op (10 min), so a watcher
       tab closes its tray task with the real result (bughunt12 M1). */
    opOutcome: getOpOutcome(service.id),
    /* L4: installed rows re-verified against disk (presence/size).
       Raw CDN icon_url stays server-side; browser gets proxy URL. */
    installed: ctx.profile
      ? (await listInstalledAddonViews(ctx)).map(({ icon_url, artwork_checked_at, ...row }) => row)
      : [],
    /* L6: never ship the full pack row (prev_snapshot_files JSON,
       installed_by) to staff viewers — only what the UI renders. */
    modpack: pack ? {
      id: pack.id,
      project_id: pack.project_id,
      project_slug: pack.project_slug,
      project_name: pack.project_name,
      version_id: pack.version_id,
      version_name: pack.version_name,
      mc_version: pack.mc_version,
      loader: pack.loader,
      loader_version: pack.loader_version,
      file_count: pack.file_count,
      total_bytes: pack.total_bytes,
      prev_snapshot_path: pack.prev_snapshot_path,
      iconUrl: modrinthImageProxyUrl(pack.icon_url),
      color: pack.color,
    } : null,
  };
}

async function handleAddonGet(service: ShopService, action: string, url: URL, m: ApiMessages, isEn: boolean) {
  try {
    const ctx = addonContext(service);
    if (action === 'addons') {
      /* Tray poll (?poll=1) needs only busy/progress/outcome; the
         full state re-lists installed addons from disk per target
         dir, which at 2s cadence is the expensive part (L10). */
      if (url.searchParams.get('poll') === '1') {
        const ctx2 = addonContext(service);
        return json({ addons: {
          supported: Boolean(ctx2.profile),
          operable: ctx2.operable,
          installBusy: getServiceInstallLockState(service.id).busy,
          opProgress: getOpProgress(service.id),
          opOutcome: getOpOutcome(service.id),
        } });
      }
      return json({ addons: await addonState(service) });
    }
    if (action === 'addons-search') {
      const result = await searchAddons(ctx, {
        source: url.searchParams.get('source') ?? 'modrinth',
        kind: url.searchParams.get('kind') ?? 'plugin',
        query: url.searchParams.get('q') ?? '',
        offset: Number(url.searchParams.get('offset') ?? 0),
      });
      return json(result);
    }
    if (action === 'addons-versions') {
      const versions = await listAddonVersions(ctx, {
        source: url.searchParams.get('source') ?? 'modrinth',
        kind: url.searchParams.get('kind') ?? 'plugin',
        projectId: url.searchParams.get('projectId') ?? '',
      });
      return json({ versions });
    }
  } catch (error) {
    return addonErrorResponse(error, m, isEn);
  }
  return errJson(m, 'actionNotFound', 404);
}

async function handleAddonPost(service: ShopService, action: string, request: Request, actorId: number, m: ApiMessages, isEn: boolean) {
  const ownerOrFullAdmin = actorId === service.account_id || isFullAdmin(actorId);
  try {
    const ctx = addonContext(service);
    /* M4 (bughunt8): update-check triggers up to 50 upstream fetches;
       gate it like install/remove (owner-or-full-admin), not open to
       any staff viewer. Operable is enforced in the module. */
    if (!ownerOrFullAdmin) return errJson(m, 'addonsOwnerOnly', 403);
    if (action === 'addons-update-check') {
      const [result, modpackUpdate] = await Promise.all([
        checkAddonUpdates(ctx),
        checkModpackUpdate(ctx),
      ]);
      return json({
        updates: result.updates, modpackUpdate,
        total: result.total, checked: result.checked, truncated: result.truncated,
      });
    }
    const body = await payload(request);
    if (action === 'addons-install') {
      const result = await installAddon(ctx, {
        source: typeof body?.source === 'string' ? body.source : '',
        kind: typeof body?.kind === 'string' ? body.kind : '',
        projectId: typeof body?.projectId === 'string' ? body.projectId : '',
        versionId: typeof body?.versionId === 'string' ? body.versionId : '',
        projectName: typeof body?.projectName === 'string' ? body.projectName : undefined,
        projectSlug: typeof body?.projectSlug === 'string' ? body.projectSlug : undefined,
        overwrite: body?.overwrite === true,
        actorId,
      });
      try {
        recordPanelOperation(service.id, actorId, `${result.updated ? 'Cập nhật' : 'Cài'} ${result.addon.kind} ${result.addon.project_name} ${result.addon.version_name} từ ${result.addon.source} vào ${result.addon.target_dir}/${result.addon.file_name} bởi #${actorId}`);
      } catch { /* audit best-effort */ }
      const { icon_url, artwork_checked_at, ...addon } = result.addon;
      return json({
        ...result, addon: { ...addon, iconUrl: modrinthImageProxyUrl(icon_url) },
        addons: await addonState(service),
      });
    }
    if (action === 'addons-modpack-install') {
      if (body?.confirm !== true) return errJson(m, 'addonsModpackConfirm', 400);
      const result = await installModpack(ctx, {
        projectId: typeof body?.projectId === 'string' ? body.projectId : '',
        versionId: typeof body?.versionId === 'string' ? body.versionId : '',
        projectName: typeof body?.projectName === 'string' ? body.projectName : undefined,
        projectSlug: typeof body?.projectSlug === 'string' ? body.projectSlug : undefined,
        actorId,
      });
      try {
        recordPanelOperation(service.id, actorId, `${result.updated ? 'Cập nhật' : 'Cài'} modpack ${result.modpack.project_name} ${result.modpack.version_name} từ Modrinth (${result.modpack.file_count} file, snapshot cũ: ${result.prevSnapshotPath ?? 'không có'}) bởi #${actorId}`);
      } catch { /* audit best-effort */ }
      const { icon_url: _packIconUrl, artwork_checked_at: _packChecked, ...modpack } = result.modpack;
      return json({
        ...result,
        modpack: { ...modpack, iconUrl: modrinthImageProxyUrl(result.modpack.icon_url) },
        addons: await addonState(service),
      });
    }
    if (action === 'addons-modpack-remove') {
      if (body?.confirm !== true) return errJson(m, 'addonsRemoveConfirm', 400);
      /* M3 (bughunt9): the pack identity the user confirmed; a queued
         remove must not delete a different pack installed meanwhile. */
      const result = await removeModpack(ctx, {
        expectedPackId: typeof body?.packId === 'string' ? body.packId : undefined,
        expectedVersionId: typeof body?.versionId === 'string' ? body.versionId : undefined,
      });
      try {
        recordPanelOperation(service.id, actorId, `Gỡ modpack ${result.removed.project_name} ${result.removed.version_name} (${result.deletedFiles} file, khôi phục ${result.restoredFiles} file cũ, giữ ${result.keptModifiedFiles.length} file đã sửa) bởi #${actorId}`);
      } catch { /* audit best-effort */ }
      return json({
        removed: true, deletedFiles: result.deletedFiles,
        missingFiles: result.missingFiles,
        keptModifiedFiles: result.keptModifiedFiles,
        restoredFiles: result.restoredFiles,
        unrestoredSnapshotFiles: result.unrestoredSnapshotFiles,
        prevSnapshotPath: result.prevSnapshotPath,
        warning: result.warning,
        addons: await addonState(service),
      });
    }
    if (action === 'addons-remove') {
      if (body?.confirm !== true) return errJson(m, 'addonsRemoveConfirm', 400);
      const result = await removeAddon(ctx, {
        installId: typeof body?.installId === 'string' ? body.installId : '',
      });
      try {
        recordPanelOperation(service.id, actorId, `Gỡ ${result.removed.kind} ${result.removed.project_name} ${result.removed.version_name} (${result.removed.target_dir}/${result.removed.file_name}) bởi #${actorId}`);
      } catch { /* audit best-effort */ }
      return json({ removed: true, fileMissing: result.fileMissing, fileKeptForOtherRow: result.fileKeptForOtherRow, addons: await addonState(service) });
    }
  } catch (error) {
    return addonErrorResponse(error, m, isEn);
  }
  return errJson(m, 'actionNotFound', 404);
}

export const GET: APIRoute = async (context) => {
  const url = new URL(context.request.url);
  const m = apiMsg(resolveLang(context.cookies, url) === 'en');
  const result = await serviceForRequest(context, m);
  if (result.response) return result.response;
  const { service, account } = result;
  const action = context.params.action;
  /* Sec round4: download/export GETs have side effects (forced file
     download, snap pack generation + export quota, admin audit row)
     and SameSite=Lax still sends the cookie on cross-site top-level
     navigation — refuse those like the admin CSV export does.
     Same-origin panel clicks and direct typing ('none') pass. */
  const DOWNLOAD_ACTIONS = new Set(['game-backup-download', 'snap-export']);
  if (DOWNLOAD_ACTIONS.has(String(action ?? ''))) {
    const secFetchSite = context.request.headers.get('sec-fetch-site');
    if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
      return errJson(m, 'invalidOrigin', 403);
    }
  }
  if (panelRateLimited(account.id, service.id, String(action ?? ''), 'GET')) {
    return errJson(m, 'rateLimited', 429);
  }
  // M1: staff reading customer files/logs leaves an audit trail.
  if (shouldAuditPanelAction('GET', String(action ?? ''), account.id, service.account_id)) {
    try {
      recordPanelOperation(service.id, account.id, panelAuditNote(
        String(action), account.id, service.account_id,
        panelAuditDetail(String(action), null, url),
      ));
    } catch (error) { console.error('panel audit failed:', error); }
  }
  try {
    if (action === 'sleep') return await handleSleepGet(service, account.id, m);
    if (action === 'subdomain' || action === 'subdomain-check') {
      return await handleSubdomainGet(service, String(action), url, account.id, m, resolveLang(context.cookies, url) === 'en');
    }
    if (BACKUP_ACTIONS.has(String(action))) {
      return await handleBackupGet(service, String(action), url, account.id, m, resolveLang(context.cookies, url) === 'en');
    }
    if (SNAP_ACTIONS.has(String(action))) {
      return await handleSnapGet(service, String(action), account.id, m, resolveLang(context.cookies, url) === 'en');
    }
    if (ADDON_ACTIONS.has(String(action))) {
      return await handleAddonGet(service, String(action), url, m, resolveLang(context.cookies, url) === 'en');
    }
    if ((service.panel_type === 'game' || service.panel_type === 'code') && service.docker_container_id && service.infra_node_id) return await handleGameDockerGet(service, action, url, m);
    if (service.docker_container_id && service.infra_node_id) return await handleDockerGet(service, action, url, m);
    if ((service.panel_type === 'game' || service.panel_type === 'code') && ['active', 'suspended'].includes(service.status)) return errJson(m, 'legacyCore', 409);
    if ((service.panel_type === 'game' || service.panel_type === 'code')) return errJson(m, 'dockerUnlinked', 409);
    if (service.panel_type === 'vps') return await handleVpsGet(service, action, url, m);
    return await handleWebGet(service, action, url, m);
  } catch (error) {
    if (error instanceof BodyTooLargeError) return errJson(m, 'fileLimit', 413);
    const err = readableError(error, m);
    return json({ error: err.message, message: err.message, code: 'panel.infraConnFailed' }, err.status);
  }
};

export const POST: APIRoute = async (context) => {
  const url = new URL(context.request.url);
  const m = apiMsg(resolveLang(context.cookies, url) === 'en');
  const origin = context.request.headers.get('origin');
  const secFetchSite = context.request.headers.get('sec-fetch-site');
  const localDevOrigin = import.meta.env.DEV && ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname);
  const isTryCloudflareDev = import.meta.env.DEV &&
    typeof origin === 'string' &&
    /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/i.test(origin) &&
    (url.hostname === origin.slice(8) || ['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname));
  const sameSiteNull = origin === 'null' && (localDevOrigin || secFetchSite === 'same-origin');
  const loopbackHosts = ['localhost', '127.0.0.1', '[::1]', '::1'];
  let sameLoopbackOrigin = false;
  if (!process.env.MICAHOST_ORIGIN && origin) {
    try {
      const req = new URL(origin);
      sameLoopbackOrigin = loopbackHosts.includes(req.hostname)
        && loopbackHosts.includes(url.hostname)
        && req.port === url.port
        && req.protocol === url.protocol;
    } catch {}
  }
  if (!origin || (origin !== url.origin && origin !== process.env.MICAHOST_ORIGIN && !sameLoopbackOrigin && !isTryCloudflareDev && !sameSiteNull)) return errJson(m, 'invalidOrigin', 403);
  const result = await serviceForRequest(context, m);
  if (result.response) return result.response;
  const { service, account } = result;
  const action = context.params.action;
  if (panelRateLimited(account.id, service.id, String(action ?? ''))) {
    return errJson(m, action === 'file-upload' ? 'uploadRateLimited' : 'rateLimited', 429);
  }
  // M1: audit every non-owner POST action BEFORE it runs (a partial
  // failure still leaves a trail). Sleep actions audit inside their
  // handler; multipart uploads audit the target directory only.
  if (shouldAuditPanelAction('POST', String(action ?? ''), account.id, service.account_id)) {
    let auditBody: Record<string, unknown> | null = null;
    if ((context.request.headers.get('content-type') ?? '').includes('application/json')) {
      auditBody = await payload(context.request.clone()).catch(() => null);
    }
    try {
      recordPanelOperation(service.id, account.id, panelAuditNote(
        String(action), account.id, service.account_id,
        panelAuditDetail(String(action), auditBody, url),
      ));
    } catch (error) { console.error('panel audit failed:', error); }
  }
  /* L5 (bughunt9): while a plugin/mod(pack) install or removal holds
     the per-service lock, file/power/backup mutations fail fast
     instead of interleaving with staging/journal moves or booting a
     half-committed mod set. Reads stay available. */
  const INSTALL_CONFLICT_ACTIONS = new Set([
    'power', 'command', 'exec', 'file', 'file-upload', 'file-folder',
    'file-rename', 'file-delete', 'file-chmod',
    'files-write', 'files-mkdir', 'files-delete',
    'game-backup-create', 'game-backup-restore', 'game-backup-delete',
    'snap-export', 'snap-import', 'world-import',
    'backup-restore', 'snapshot-rollback',
    'sleep-now', 'sleep-wake', 'sleep-toggle', 'sleep-convert',
  ]);
  if (INSTALL_CONFLICT_ACTIONS.has(String(action ?? ''))
    && isServiceInstallBusy(service.id)) {
    return errJson(m, 'addonsInstallBusy', 409);
  }
  // L9 (bughunt13): file mutations and sleep conversion must not run
  // while a backup restore is extracting into the same tree.
  const RESTORE_CONFLICT_ACTIONS = new Set([
    'file', 'file-upload', 'file-folder', 'file-rename', 'file-delete',
    'file-chmod', 'files-write', 'files-mkdir', 'files-delete',
    'command', 'exec', 'sleep-toggle', 'sleep-convert',
    'addons-install', 'addons-remove', 'addons-modpack-install',
    'addons-modpack-remove', 'snap-export', 'snap-import', 'world-import',
  ]);
  if (RESTORE_CONFLICT_ACTIONS.has(String(action ?? ''))
    && isRestoreInProgress(service.id)) {
    return errJson(m, 'restoreInProgress', 409);
  }
  try {
    if (action === 'sleep-toggle' || action === 'sleep-wake' || action === 'sleep-now' || action === 'sleep-convert' || action === 'sleep-link-rotate' || action === 'sleep-link-revoke') {
      return await handleSleepPost(service, service.account_id, action, context.request, account.id, m);
    }
    if (action === 'subdomain-claim' || action === 'subdomain-rename' || action === 'subdomain-release') {
      return await handleSubdomainPost(service, String(action), context.request, account.id, m, resolveLang(context.cookies, url) === 'en');
    }
    if (BACKUP_ACTIONS.has(String(action))) {
      return await handleBackupPost(service, String(action), context.request, account.id, m, resolveLang(context.cookies, url) === 'en');
    }
    if (SNAP_ACTIONS.has(String(action))) {
      return await handleSnapPost(service, String(action), context.request, url, account.id, m, resolveLang(context.cookies, url) === 'en');
    }
    if (WORLD_ACTIONS.has(String(action))) {
      return await handleWorldPost(service, String(action), context.request, url, account.id, m, resolveLang(context.cookies, url) === 'en');
    }
    if (ADDON_ACTIONS.has(String(action))) {
      return await handleAddonPost(service, String(action), context.request, account.id, m, resolveLang(context.cookies, url) === 'en');
    }
    if ((service.panel_type === 'game' || service.panel_type === 'code') && service.docker_container_id && service.infra_node_id) return await handleGameDockerPost(service, action, context.request, m, account.id);
    if (service.docker_container_id && service.infra_node_id) return await handleDockerPost(service, action, context.request, m, account.id);
    if ((service.panel_type === 'game' || service.panel_type === 'code') && ['active', 'suspended'].includes(service.status)) return errJson(m, 'legacyCore', 409);
    if ((service.panel_type === 'game' || service.panel_type === 'code')) return errJson(m, 'dockerUnlinked', 409);
    if (service.panel_type === 'vps') return await handleVpsPost(service, action, context.request, m, account.id);
    return await handleWebPost(service, action, context.request, m, account.id);
  } catch (error) {
    if (error instanceof BodyTooLargeError) return errJson(m, 'fileLimit', 413);
    const err = readableError(error, m);
    return json({ error: err.message, message: err.message, code: 'panel.infraConnFailed' }, err.status);
  }
};
