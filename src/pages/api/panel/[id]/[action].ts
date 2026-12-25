import { database, hasStaffPermission, isFullAdmin } from '../../../../../server/accounts';
import type { APIRoute } from 'astro';
import { convertToPayByPlay, getCustomerService, revokeWakeLinks, rotateWakeLink, getInfraNode, getSleepStatus, isPayByPlayService, noteExternalPower, panelPowerGuard, recordPanelOperation, setSleepSettings, sleepServiceNow, wakeService, type ShopService } from '../../../../../server/shop';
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
  chmodDockerPath,
  deleteDockerPath,
  execDockerContainerCommand,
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
import { RateLimiter } from '../../../../../server/rate-limit';
import { panelAuditDetail, panelAuditNote, shouldAuditPanelAction } from '../../../../../server/panel-audit';
import type { InfraNode } from '../../../../../server/shop';
import { resolveLang } from '../../../../lib/i18n';
import {
  BackupError, createServiceBackup, deleteServiceBackup, getBackupStatus,
  resolveBackupDownload, restoreServiceBackup,
} from '../../../../../server/service-backups';
import { createReadStream } from 'node:fs';

export const prerender = false;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });

const apiMsg = (isEn: boolean) => isEn ? {
  infraConnFailed: 'Unable to connect to the infrastructure server. Check your configuration and try again.',
  loginRequired: 'Please sign in again.',
  serverNotFound: 'Server not found.',
  serviceInactive: 'Service is not active or has expired.',
  legacyCore: 'This service runs on a legacy core that is no longer supported. Contact support to migrate it to the current core.',
  powerInvalid: 'Invalid power signal.',
  cmdLength: 'Command must be between 1 and 500 characters.',
  fileLimit: 'File exceeds the 1 MB limit.',
  folderParams: 'Select a directory and enter a new folder name.',
  renameParams: 'Invalid file or folder name.',
  deleteSelect: 'Select at least one file or folder to delete.',
  pveNotConfigured: 'Infrastructure host is not ready yet.',
  pveUnlinked: 'VPS is still initializing or not ready for console access.',
  vpsActionNotFound: 'VPS action not found.',
  snapshotNameReq: 'Snapshot name cannot be empty.',
  dockerNodeMissing: 'Infrastructure node no longer exists.',
  containerActionNotFound: 'Container action not found.',
  dockerUnsupported: 'This service does not support this action yet.',
  dockerUnlinked: 'This service is still initializing and not ready yet.',
  invalidOrigin: 'Invalid request.',
  rateLimited: 'Too many requests. Please wait a moment and try again.',
  uploadTooLarge: 'File exceeds the 64 MB upload limit.',
  uploadInvalid: 'Invalid upload file name.',
  chmodInvalid: 'Permissions must be octal, e.g. 644 or 755.',
} : {
  infraConnFailed: 'Không thể kết nối tới máy chủ hạ tầng. Kiểm tra cấu hình và thử lại.',
  loginRequired: 'Vui lòng đăng nhập lại.',
  serverNotFound: 'Không tìm thấy máy chủ.',
  serviceInactive: 'Dịch vụ chưa hoạt động hoặc đã hết hạn.',
  legacyCore: 'Dịch vụ này chạy trên core cũ không còn được hỗ trợ. Liên hệ hỗ trợ để chuyển sang core hiện tại.',
  powerInvalid: 'Lệnh nguồn không hợp lệ.',
  cmdLength: 'Lệnh cần từ 1 đến 500 ký tự.',
  fileLimit: 'Tệp vượt quá giới hạn 1 MB.',
  folderParams: 'Chọn thư mục và nhập tên thư mục mới.',
  renameParams: 'Tên tệp hoặc thư mục chưa hợp lệ.',
  deleteSelect: 'Chọn ít nhất một tệp hoặc thư mục để xóa.',
  pveNotConfigured: 'Máy chủ hạ tầng đang bảo trì hoặc chưa sẵn sàng.',
  pveUnlinked: 'VPS đang được khởi tạo hoặc chưa sẵn sàng kết nối console.',
  vpsActionNotFound: 'Không tìm thấy thao tác VPS.',
  snapshotNameReq: 'Tên snapshot không được để trống.',
  dockerNodeMissing: 'Node hạ tầng không còn tồn tại.',
  containerActionNotFound: 'Không tìm thấy thao tác.',
  dockerUnsupported: 'Gói dịch vụ này chưa hỗ trợ thao tác này.',
  dockerUnlinked: 'Dịch vụ đang khởi tạo hoặc chưa sẵn sàng.',
  invalidOrigin: 'Yêu cầu không hợp lệ.',
  rateLimited: 'Thao tác quá nhanh. Vui lòng chờ một chút rồi thử lại.',
  uploadTooLarge: 'Tệp vượt quá giới hạn tải lên 64 MB.',
  uploadInvalid: 'Tên tệp tải lên không hợp lệ.',
  chmodInvalid: 'Quyền tệp cần dạng bát phân như 644 hoặc 755.',
};

type ApiMessages = ReturnType<typeof apiMsg>;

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
  'file-upload': { limit: 30, windowMs: 10 * 60_000 },
  'sleep-wake': { limit: 10, windowMs: 60_000 },
  'sleep-now': { limit: 10, windowMs: 60_000 },
  'sleep-link-rotate': { limit: 5, windowMs: 60_000 },
  'sleep-link-revoke': { limit: 5, windowMs: 60_000 },
};
const PANEL_DEFAULT_RATE = { limit: 240, windowMs: 60_000 };

function panelRateLimited(accountId: number, serviceId: string, action: string): boolean {
  const rule = PANEL_RATE_LIMITS[action] ?? PANEL_DEFAULT_RATE;
  return !panelLimiter.allow(
    `panel:${accountId}:${serviceId}:${action}`,
    rule.limit,
    rule.windowMs,
  );
}

async function serviceForRequest(context: Parameters<APIRoute>[0], m: ApiMessages) {
  const account = context.locals.account;
  if (!account) return { response: json({ error: m.loginRequired }, 401) };
  const service = getCustomerService(String(context.params.id ?? ''), account.id, (account.role === 'admin' && hasStaffPermission(account.id, 2)));
  if (!service) return { response: json({ error: m.serverNotFound }, 404) };
  const action = String(context.params.action ?? '');
  // Sleep actions carry their own guards (suspended/expired/wallet/cap) and
  // pay-by-play services have no monthly expiry, so they skip this gate.
  const sleepAction = action === 'sleep' || action.startsWith('sleep-')
    || action.startsWith('game-backup');
  // H4: pay-by-play has no monthly clock; active + pay-by-play is operable
  // regardless of the stale expires_at.
  const expired = service.expires_at <= Date.now() && !isPayByPlayService(service.id);
  if (!sleepAction && account.role !== 'admin' && (service.status !== 'active' || expired)) {
    return { response: json({ error: m.serviceInactive }, 423) };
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

async function handleGameDockerGet(service: ShopService, action: string | undefined, url: URL, m: ApiMessages) {
  const node = getInfraNode(service.infra_node_id!);
  if (!node) return json({ error: m.dockerNodeMissing }, 404);
  const containerId = service.docker_container_id!;
  if (action === 'status') return json({ installing: false, failed: false, ready: true });
  if (action === 'resources') {
    const status = await inspectContainerCore(node, containerId);
    return json({
      attributes: {
        current_state: status.state === 'running' ? 'running' : 'offline',
        resources: {
          cpu_absolute: status.cpuPercent,
          memory_bytes: status.memoryUsedBytes,
          memory_limit_bytes: status.memoryLimitBytes,
          disk_bytes: 0,
          network_rx_bytes: status.netRxBytes,
          network_tx_bytes: status.netTxBytes,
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
    const { content } = isAgentNode(node)
      ? await readAgentFile(node, containerId, toAgentGameRel(file))
      : await readDockerFile(node, containerId, toContainerPath(file), gameFileOpts);
    return json({ contents: content });
  }
  return json({ error: m.dockerUnsupported }, 409);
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

async function handleGameDockerPost(service: ShopService, action: string | undefined, request: Request, m: ApiMessages, actorId: number) {
  const node = getInfraNode(service.infra_node_id!);
  if (!node) return json({ error: m.dockerNodeMissing }, 404);
  const containerId = service.docker_container_id!;
  if (action === 'file-upload') {
    const url = new URL(request.url);
    const directory = url.searchParams.get('directory') ?? '/';
    const declared = Number(request.headers.get('content-length') ?? 0);
    if (declared > DOCKER_UPLOAD_CAP_BYTES + 1024 * 1024) {
      return json({ error: m.uploadTooLarge }, 413);
    }
    let form: FormData;
    try {
      // H11: streaming cap also for chunked uploads (no Content-Length).
      form = await withBodyCap(request, DOCKER_UPLOAD_CAP_BYTES + 1024 * 1024).formData();
    } catch {
      return json({ error: m.uploadTooLarge }, 413);
    }
    const uploaded = form.getAll('files').filter((entry): entry is File => entry instanceof File);
    if (!uploaded.length || uploaded.length > 20) return json({ error: m.uploadInvalid }, 400);
    // H11: validate EVERY file (name, per-file and TOTAL size) before
    // writing any, so a bad later file leaves no partial upload behind.
    const planned: Array<{ file: File; name: string }> = [];
    const seenNames = new Set<string>();
    let totalBytes = 0;
    for (const file of uploaded) {
      const name = file.name.split(/[\\/]/).pop()?.trim() ?? '';
      // L3: control chars corrupt tar headers; duplicate names in one
      // multi-upload would silently overwrite each other.
      if (!name || name === '.' || name === '..' || name.length > 255
        || new TextEncoder().encode(name).byteLength > 255
        || /[\u0000-\u001f\u007f<>]/.test(name)
        || seenNames.has(name.toLowerCase())) {
        return json({ error: m.uploadInvalid }, 400);
      }
      seenNames.add(name.toLowerCase());
      if (file.size > DOCKER_UPLOAD_CAP_BYTES) return json({ error: m.uploadTooLarge }, 413);
      totalBytes += file.size;
      if (totalBytes > DOCKER_UPLOAD_CAP_BYTES) return json({ error: m.uploadTooLarge }, 413);
      planned.push({ file, name });
    }
    // Byte quota per account+service: 256MB per 10 minutes.
    if (!uploadBytesAllowed(actorId, service.id, totalBytes)) {
      return json({ error: m.rateLimited }, 429);
    }
    const saved: string[] = [];
    for (const { file, name } of planned) {
      const bytes = new Uint8Array(await file.arrayBuffer());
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
    if (signal !== 'start' && signal !== 'stop' && signal !== 'restart' && signal !== 'kill') return json({ error: m.powerInvalid }, 400);
    const guard = panelPowerGuard(service.id, signal);
    if (!guard.allowed) return json({ error: guard.reason }, 409);
    await runContainerCorePower(node, containerId, signal);
    noteExternalPower(service.id, signal);
    return json({ accepted: true });
  }
  if (action === 'command') {
    const command = typeof body?.command === 'string' ? body.command.trim() : '';
    if (!command || command.length > 500 || /[\u0000-\u0008\u000a-\u001f\u007f]/.test(command)) {
      return json({ error: m.cmdLength }, 400);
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
    if (!file || contents === null || new TextEncoder().encode(contents).byteLength > 1_000_000) return json({ error: m.fileLimit }, 413);
    if (isAgentNode(node)) await writeAgentFile(node, containerId, toAgentGameRel(file), contents);
    else await writeDockerFile(node, containerId, toContainerPath(file), contents, gameFileOpts);
    return json({ saved: true });
  }
  if (action === 'file-folder') {
    const directory = typeof body?.directory === 'string' ? body.directory : '';
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!directory || !name) return json({ error: m.folderParams }, 400);
    if (isAgentNode(node)) await mkdirAgentPath(node, containerId, toAgentGameRel(`${directory}/${name}`));
    else await mkdirDockerPath(node, containerId, toContainerPath(`${directory}/${name}`), gameFileOpts);
    return json({ created: true });
  }
  if (action === 'file-rename') {
    const directory = typeof body?.directory === 'string' ? body.directory : '';
    const from = typeof body?.from === 'string' ? body.from.trim() : '';
    const to = typeof body?.to === 'string' ? body.to.trim() : '';
    if (!directory || !from || !to) return json({ error: m.renameParams }, 400);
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
      return json({ error: m.deleteSelect }, 400);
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
    if (failed.length) return json({ error: m.infraConnFailed, completed, failed }, 502);
    return json({ deleted: true, completed });
  }
  if (action === 'file-chmod') {
    const directory = typeof body?.directory === 'string' ? body.directory : '';
    const files = Array.isArray(body?.files) ? body.files : [];
    if (!directory || !files.length || files.length > 100) {
      return json({ error: m.chmodInvalid }, 400);
    }
    // L3: validate every entry before applying any, then report partials.
    const plannedChmod: Array<{ file: string; mode: string }> = [];
    for (const entry of files) {
      const record = entry && typeof entry === 'object' ? entry as Record<string, unknown> : {};
      const file = typeof record.file === 'string' ? record.file.trim() : '';
      const mode = typeof record.mode === 'string' ? record.mode.trim() : '';
      if (!file || !/^[0-7]{3,4}$/.test(mode)) return json({ error: m.chmodInvalid }, 400);
      plannedChmod.push({ file, mode });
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
    if (failed.length) return json({ error: m.infraConnFailed, completed, failed }, 502);
    return json({ chmodded: true, completed });
  }
  return json({ error: m.dockerUnsupported }, 409);
}

async function handleVpsGet(service: ShopService, action: string | undefined, url: URL, m: ApiMessages) {
  if (!proxmoxConfigured()) return json({ error: m.pveNotConfigured }, 503);
  if (!service.proxmox_node || !service.proxmox_vmid) {
    return json({ error: m.pveUnlinked }, 409);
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
  return json({ error: m.vpsActionNotFound }, 404);
}

async function handleVpsPost(service: ShopService, action: string | undefined, request: Request, m: ApiMessages, actorId: number) {
  if (!proxmoxConfigured()) return json({ error: m.pveNotConfigured }, 503);
  if (!service.proxmox_node || !service.proxmox_vmid) {
    return json({ error: m.pveUnlinked }, 409);
  }
  const node = service.proxmox_node;
  const vmid = service.proxmox_vmid;
  const body = await payload(request);

  if (action === 'power') {
    const signal = String(body?.signal ?? '').trim();
    const mapped = signal === 'restart' ? 'reboot' : signal;
    if (!['start', 'shutdown', 'reboot', 'stop'].includes(mapped)) {
      return json({ error: m.powerInvalid }, 400);
    }
    return json(await runProxmoxPowerAction(node, vmid, mapped as 'start' | 'shutdown' | 'reboot' | 'stop'));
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
    if (!name) return json({ error: m.snapshotNameReq }, 400);
    return json(await createProxmoxSnapshot(node, vmid, name, description));
  }
  if (action === 'snapshot-rollback') {
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    return json(await rollbackProxmoxSnapshot(node, vmid, name));
  }
  if (action === 'snapshot-delete') {
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    return json(await deleteProxmoxSnapshot(node, vmid, name));
  }
  if (action === 'backup-create') {
    const storage = typeof body?.storage === 'string' ? body.storage : undefined;
    const notes = typeof body?.notes === 'string' ? body.notes : undefined;
    return json(await createProxmoxBackup(node, vmid, storage, notes));
  }
  if (action === 'backup-restore') {
    const volid = typeof body?.volid === 'string' ? body.volid : '';
    return json(await restoreProxmoxBackup(node, vmid, volid));
  }
  if (action === 'backup-delete') {
    const storage = typeof body?.storage === 'string' ? body.storage : '';
    const volid = typeof body?.volid === 'string' ? body.volid : '';
    await deleteProxmoxBackup(node, vmid, storage, volid);
    return json({ deleted: true });
  }
  return json({ error: m.vpsActionNotFound }, 404);
}

async function handleDockerGet(service: ShopService, action: string | undefined, url: URL, m: ApiMessages) {
  const node = getInfraNode(service.infra_node_id!);
  if (!node) return json({ error: m.dockerNodeMissing }, 404);
  if (action === 'status' || action === 'resources') {
    return json(await inspectContainerCore(node, service.docker_container_id!));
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
      const { content } = await readAgentFile(node, service.docker_container_id!, toAgentRel(service, file));
      return json({ path: file, content });
    }
    return json(await readDockerFile(node, service.docker_container_id!, file));
  }
  return json({ error: m.containerActionNotFound }, 404);
}

async function handleDockerPost(service: ShopService, action: string | undefined, request: Request, m: ApiMessages) {
  const node = getInfraNode(service.infra_node_id!);
  if (!node) return json({ error: m.dockerNodeMissing }, 404);
  const body = await payload(request);
  if (action === 'power') {
    const signal = String(body?.signal ?? '').trim();
    const mapped = signal === 'shutdown' ? 'stop' : signal === 'reboot' ? 'restart' : signal;
    if (!['start', 'stop', 'restart', 'kill'].includes(mapped)) {
      return json({ error: m.powerInvalid }, 400);
    }
    const guard = panelPowerGuard(service.id, mapped as 'start' | 'stop' | 'restart' | 'kill');
    if (!guard.allowed) return json({ error: guard.reason }, 409);
    await runContainerCorePower(node, service.docker_container_id!, mapped as 'start' | 'stop' | 'restart' | 'kill');
    noteExternalPower(service.id, mapped as 'start' | 'stop' | 'restart' | 'kill');
    return json({ accepted: true });
  }
  if (action === 'exec') {
    /* Mica Agent deliberately has no shell exec endpoint; the console
       command path (stdin) and file API cover game/web operation. */
    if (isAgentNode(node)) return json({ error: m.dockerUnsupported }, 409);
    const command = typeof body?.command === 'string' ? body.command.trim() : '';
    if (!command || command.length > 500) {
      return json({ error: m.cmdLength }, 400);
    }
    return json(await execDockerContainerCommand(node, service.docker_container_id!, command));
  }
  if (action === 'files-write') {
    const filePath = typeof body?.path === 'string' ? body.path : '';
    const content = typeof body?.content === 'string' ? body.content : '';
    if (new TextEncoder().encode(content).byteLength > 1_048_576) {
      return json({ error: m.fileLimit }, 400);
    }
    if (isAgentNode(node)) {
      await writeAgentFile(node, service.docker_container_id!, toAgentRel(service, filePath), content);
      return json({ path: filePath });
    }
    return json(await writeDockerFile(node, service.docker_container_id!, filePath, content));
  }
  if (action === 'files-mkdir') {
    const dirPath = typeof body?.path === 'string' ? body.path : '';
    if (isAgentNode(node)) {
      await mkdirAgentPath(node, service.docker_container_id!, toAgentRel(service, dirPath));
      return json({ path: dirPath });
    }
    return json(await mkdirDockerPath(node, service.docker_container_id!, dirPath));
  }
  if (action === 'files-delete') {
    const targetPath = typeof body?.path === 'string' ? body.path : '';
    if (isAgentNode(node)) {
      await deleteAgentPath(node, service.docker_container_id!, toAgentRel(service, targetPath));
      return json({ deleted: true });
    }
    return json(await deleteDockerPath(node, service.docker_container_id!, targetPath));
  }
  return json({ error: m.containerActionNotFound }, 404);
}

async function handleWebGet(service: ShopService, action: string | undefined, url: URL, m: ApiMessages) {
  if (service.docker_container_id && service.infra_node_id) {
    return handleDockerGet(service, action, url, m);
  }
  if (action === 'status' || action === 'resources') {
    return json({
      mode: service.hosting_username ? 'directadmin' : 'manual',
      status: service.status,
      hostname: service.hostname,
      managementUrl: service.management_url,
    });
  }
  return json({ error: m.dockerUnsupported }, 409);
}

async function handleWebPost(service: ShopService, action: string | undefined, request: Request, m: ApiMessages, actorId: number) {
  if (!service.docker_container_id || !service.infra_node_id) {
    return json({ error: m.dockerUnlinked }, 409);
  }
  return handleDockerPost(service, action, request, m);
}

async function handleSleepGet(service: ShopService) {
  const status = getSleepStatus(service.id);
  if (!status) return json({ error: 'Không tìm thấy máy chủ.' }, 404);
  return json({ sleep: status });
}

async function handleSleepPost(service: ShopService, accountId: number, action: string | undefined, request: Request, actorId: number) {
  // H10: sleep actions spend/credit the OWNER wallet and convert is an
  // irreversible plan change — limited staff (perm bit 2) must not run
  // them on customer services. Owner or full admin only, audit-logged.
  if (actorId !== service.account_id && !isFullAdmin(actorId)) {
    return json({ error: 'Chỉ chủ dịch vụ hoặc quản trị tối cao mới thao tác tự ngủ / trả theo giờ chơi.' }, 403);
  }
  const body = await payload(request);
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
      return json({ sleep: await setSleepSettings(service.id, accountId, { enabled, idleMinutes, spendingCapVnd, meteringMinutes }) });
    }
    if (action === 'sleep-convert') {
      const result = await convertToPayByPlay(service.id, accountId);
      return json({ sleep: result.status, creditVnd: result.creditVnd });
    }
    if (action === 'sleep-wake') return json({ sleep: await wakeService(service.id, accountId) });
    if (action === 'sleep-link-rotate') {
      const path = rotateWakeLink(service.id, process.env, Date.now(), database());
      if (!path) return json({ error: 'Link đánh thức chưa được bật trên hệ thống.' }, 409);
      return json({ sleep: getSleepStatus(service.id) });
    }
    if (action === 'sleep-link-revoke') {
      revokeWakeLinks(service.id, Date.now(), database());
      return json({ sleep: getSleepStatus(service.id) });
    }
    if (action === 'sleep-now') return json({ sleep: await sleepServiceNow(service.id, accountId) });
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
    return json({
      error: known.some((part) => raw.includes(part))
        ? raw
        : 'Thao tác tự ngủ thất bại. Hãy thử lại sau ít phút.',
    }, 409);
  }
  return json({ error: 'Không tìm thấy thao tác.' }, 404);
}


/* Game/code file backups (server/service-backups.ts). Destructive or
   data-bearing actions (restore/delete/download) are owner-or-full-admin
   only, like sleep actions; limited staff may view status and create. */
const BACKUP_ACTIONS = new Set([
  'game-backups', 'game-backup-create', 'game-backup-restore',
  'game-backup-delete', 'game-backup-download',
]);

function backupErrorResponse(error: unknown, isEn: boolean) {
  if (error instanceof BackupError) {
    // Module messages are Vietnamese; map the stable codes for EN.
    const en: Record<string, string> = {
      'not-found': 'Backup or service not found.',
      unsupported: 'File backups require a Mica Agent node with an egg that declares backup paths.',
      inactive: 'Service is suspended, inactive or expired.',
      quota: 'Backup quota for this plan is full. Delete an old backup first.',
      cooldown: 'Please wait a few minutes before creating another manual backup.',
      conflict: 'Another backup operation is already running for this server.',
      forbidden: 'This backup belongs to another account.',
      failed: 'Backup operation failed. Check the backup list for details.',
    };
    return json({ error: isEn ? (en[error.code] ?? error.message) : error.message }, error.status);
  }
  console.error('panel backup api error:', error instanceof Error ? error.message : error);
  return json({ error: isEn ? 'Backup operation failed.' : 'Thao tác sao lưu thất bại.' }, 502);
}

async function handleBackupGet(service: ShopService, action: string, url: URL, actorId: number, isEn: boolean) {
  try {
    if (action === 'game-backups') {
      const status = getBackupStatus(service.id);
      if (!status) return json({ error: isEn ? 'Server not found.' : 'Không tìm thấy máy chủ.' }, 404);
      return json({ backups: status });
    }
    if (action === 'game-backup-download') {
      if (actorId !== service.account_id && !isFullAdmin(actorId)) {
        return json({ error: isEn ? 'Only the service owner can download backups.' : 'Chỉ chủ dịch vụ mới tải được bản sao lưu.' }, 403);
      }
      const backupId = url.searchParams.get('backupId') ?? '';
      const { backup, filePath, fileName } = resolveBackupDownload(service.id, backupId, service.account_id);
      if (actorId !== service.account_id) {
        recordPanelOperation(service.id, actorId, `Tải bản sao lưu ${backup.id.slice(0, 8)} bởi quản trị #${actorId}`);
      }
      const nodeStream = createReadStream(filePath);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          nodeStream.on('data', (chunk) => controller.enqueue(new Uint8Array(chunk as Buffer)));
          nodeStream.on('end', () => controller.close());
          nodeStream.on('error', (error) => controller.error(error));
        },
        cancel() { nodeStream.destroy(); },
      });
      return new Response(stream, {
        headers: {
          'Content-Type': 'application/gzip',
          'Content-Length': String(backup.size_bytes),
          'Content-Disposition': `attachment; filename="${fileName}"`,
          'Cache-Control': 'no-store',
          ...(backup.sha256 ? { 'x-mica-backup-sha256': backup.sha256 } : {}),
        },
      });
    }
  } catch (error) {
    return backupErrorResponse(error, isEn);
  }
  return json({ error: isEn ? 'Action not found.' : 'Không tìm thấy thao tác.' }, 404);
}

async function handleBackupPost(service: ShopService, action: string, request: Request, actorId: number, isEn: boolean) {
  const ownerOrFullAdmin = actorId === service.account_id || isFullAdmin(actorId);
  try {
    const body = await payload(request);
    if (action === 'game-backup-create') {
      const backup = await createServiceBackup(service.id, 'manual', { accountId: service.account_id });
      if (actorId !== service.account_id) {
        recordPanelOperation(service.id, actorId, `Tạo bản sao lưu thủ công bởi nhân sự #${actorId}`);
      }
      return json({ backup, backups: getBackupStatus(service.id) });
    }
    if (!ownerOrFullAdmin) {
      return json({ error: isEn ? 'Only the service owner or a full admin can restore or delete backups.' : 'Chỉ chủ dịch vụ hoặc quản trị tối cao mới khôi phục/xóa bản sao lưu.' }, 403);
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
        return json({ error: isEn ? 'Restore requires explicit confirmation.' : 'Khôi phục cần xác nhận rõ ràng.' }, 400);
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
    return backupErrorResponse(error, isEn);
  }
  return json({ error: isEn ? 'Action not found.' : 'Không tìm thấy thao tác.' }, 404);
}

export const GET: APIRoute = async (context) => {
  const url = new URL(context.request.url);
  const m = apiMsg(resolveLang(context.cookies, url) === 'en');
  const result = await serviceForRequest(context, m);
  if (result.response) return result.response;
  const { service, account } = result;
  const action = context.params.action;
  if (panelRateLimited(account.id, service.id, String(action ?? ''))) {
    return json({ error: m.rateLimited }, 429);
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
    if (action === 'sleep') return await handleSleepGet(service);
    if (BACKUP_ACTIONS.has(String(action))) {
      return await handleBackupGet(service, String(action), url, account.id, resolveLang(context.cookies, url) === 'en');
    }
    if ((service.panel_type === 'game' || service.panel_type === 'code') && service.docker_container_id && service.infra_node_id) return await handleGameDockerGet(service, action, url, m);
    if (service.docker_container_id && service.infra_node_id) return await handleDockerGet(service, action, url, m);
    if ((service.panel_type === 'game' || service.panel_type === 'code') && ['active', 'suspended'].includes(service.status)) return json({ error: m.legacyCore }, 409);
    if ((service.panel_type === 'game' || service.panel_type === 'code')) return json({ error: m.dockerUnlinked }, 409);
    if (service.panel_type === 'vps') return await handleVpsGet(service, action, url, m);
    return await handleWebGet(service, action, url, m);
  } catch (error) {
    if (error instanceof BodyTooLargeError) return json({ error: m.fileLimit }, 413);
    const err = readableError(error, m);
    return json({ error: err.message }, err.status);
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
  if (!origin || (origin !== url.origin && origin !== process.env.MICAHOST_ORIGIN && !sameLoopbackOrigin && !isTryCloudflareDev && !sameSiteNull)) return json({ error: m.invalidOrigin }, 403);
  const result = await serviceForRequest(context, m);
  if (result.response) return result.response;
  const { service, account } = result;
  const action = context.params.action;
  if (panelRateLimited(account.id, service.id, String(action ?? ''))) {
    return json({ error: m.rateLimited }, 429);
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
  try {
    if (action === 'sleep-toggle' || action === 'sleep-wake' || action === 'sleep-now' || action === 'sleep-convert' || action === 'sleep-link-rotate' || action === 'sleep-link-revoke') {
      return await handleSleepPost(service, service.account_id, action, context.request, account.id);
    }
    if (BACKUP_ACTIONS.has(String(action))) {
      return await handleBackupPost(service, String(action), context.request, account.id, resolveLang(context.cookies, url) === 'en');
    }
    if ((service.panel_type === 'game' || service.panel_type === 'code') && service.docker_container_id && service.infra_node_id) return await handleGameDockerPost(service, action, context.request, m, account.id);
    if (service.docker_container_id && service.infra_node_id) return await handleDockerPost(service, action, context.request, m);
    if ((service.panel_type === 'game' || service.panel_type === 'code') && ['active', 'suspended'].includes(service.status)) return json({ error: m.legacyCore }, 409);
    if ((service.panel_type === 'game' || service.panel_type === 'code')) return json({ error: m.dockerUnlinked }, 409);
    if (service.panel_type === 'vps') return await handleVpsPost(service, action, context.request, m, account.id);
    return await handleWebPost(service, action, context.request, m, account.id);
  } catch (error) {
    if (error instanceof BodyTooLargeError) return json({ error: m.fileLimit }, 413);
    const err = readableError(error, m);
    return json({ error: err.message }, err.status);
  }
};
