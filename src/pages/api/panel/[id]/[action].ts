import { hasStaffPermission } from '../../../../../server/accounts';
import type { APIRoute } from 'astro';
import { getCustomerService, getInfraNode, type ShopService } from '../../../../../server/shop';
import {
  getPterodactylConsoleAccess,
  getPterodactylServer,
  getPterodactylResources,
  getPterodactylStartup,
  createPterodactylAllocation,
  createPterodactylBackup,
  createPterodactylDatabase,
  createPterodactylBackupSchedule,
  createPterodactylSubuser,
  deletePterodactylAllocation,
  deletePterodactylSchedule,
  deletePterodactylSubuser,
  deletePterodactylBackup,
  getPterodactylBackupDownloadUrl,
  restorePterodactylBackup,
  deletePterodactylDatabase,
  listPterodactylActivity,
  listPterodactylAllocations,
  listPterodactylBackups,
  listPterodactylDatabases,
  listPterodactylFiles,
  getPterodactylFileDownloadUrl,
  getPterodactylFileUploadUrl,
  createPterodactylFolder,
  reinstallPterodactylServer,
  renamePterodactylServer,
  renamePterodactylFile,
  deletePterodactylFiles,
  copyPterodactylFile,
  compressPterodactylFiles,
  decompressPterodactylFile,
  chmodPterodactylFiles,
  pullPterodactylFile,
  executePterodactylSchedule,
  createPterodactylScheduleTask,
  deletePterodactylScheduleTask,
  updatePterodactylSubuser,
  listPterodactylPermissions,
  listPterodactylSchedules,
  listPterodactylSubusers,
  readPterodactylFile,
  rotatePterodactylDatabasePassword,
  sendPterodactylCommand,
  sendPterodactylPowerAction,
  setPterodactylAllocationNote,
  setPterodactylPrimaryAllocation,
  togglePterodactylBackupLock,
  updatePterodactylDockerImage,
  updatePterodactylSchedule,
  updatePterodactylStartupVariable,
  writePterodactylFile,
  PterodactylError,
} from '../../../../../server/pterodactyl';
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
  DockerEngineError,
  deleteDockerPath,
  execDockerContainerCommand,
  getDockerContainerLogs,
  inspectDockerContainer,
  listDockerFiles,
  mkdirDockerPath,
  readDockerFile,
  runDockerContainerPower,
  writeDockerFile,
} from '../../../../../server/docker';
import { resolveLang } from '../../../../lib/i18n';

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
  eggInstalling: 'Pterodactyl is installing the Egg. Wait for installation to finish and try again.',
  eggFailed: 'Egg installation failed. Submit a support ticket to inspect logs before continuing.',
  pteroUnlinked: 'Service is not linked to Pterodactyl yet.',
  pteroConsoleMissing: 'Pterodactyl did not return console details.',
  pteroConsoleInvalid: 'Invalid Pterodactyl console address.',
  actionNotFound: 'Action not found.',
  powerInvalid: 'Invalid power signal.',
  startOnlyOffline: 'Server can only be started when offline.',
  stopOnlyRunning: 'Server can only be stopped or restarted when running.',
  cmdLength: 'Command must be between 1 and 500 characters.',
  fileLimit: 'File exceeds the 1 MB limit.',
  folderParams: 'Select a directory and enter a new folder name.',
  renameParams: 'Invalid file or folder name.',
  deleteSelect: 'Select at least one file or folder to delete.',
  copySelect: 'Select a file to copy.',
  compressSelect: 'Select at least one file or folder to compress.',
  decompressSelect: 'Select an archive to extract.',
  backupNameInvalid: 'Invalid backup name.',
  dbNameLength: 'Database name must be between 3 and 48 characters.',
  startupVarInvalid: 'Invalid startup variable or value.',
  scheduleInvalid: 'Invalid schedule details.',
  scheduleUpdateErr: 'Could not update schedule with this data.',
  subuserInvalid: 'Invalid email or permissions list.',
  pveNotConfigured: 'Infrastructure host is not ready yet.',
  pveUnlinked: 'VPS is still initializing or not ready for console access.',
  vpsActionNotFound: 'VPS action not found.',
  snapshotNameReq: 'Snapshot name cannot be empty.',
  dockerNodeMissing: 'Infrastructure node no longer exists.',
  containerActionNotFound: 'Container action not found.',
  dockerUnsupported: 'This service does not support this action yet.',
  dockerUnlinked: 'This service is still initializing and not ready yet.',
  invalidOrigin: 'Invalid request.',
} : {
  infraConnFailed: 'Không thể kết nối tới máy chủ hạ tầng. Kiểm tra cấu hình và thử lại.',
  loginRequired: 'Vui lòng đăng nhập lại.',
  serverNotFound: 'Không tìm thấy máy chủ.',
  serviceInactive: 'Dịch vụ chưa hoạt động hoặc đã hết hạn.',
  eggInstalling: 'Pterodactyl đang cài Egg. Chờ quá trình cài đặt xong rồi thử lại.',
  eggFailed: 'Egg cài đặt thất bại. Gửi yêu cầu hỗ trợ để kiểm tra log trước khi thao tác tiếp.',
  pteroUnlinked: 'Dịch vụ chưa được liên kết với Pterodactyl.',
  pteroConsoleMissing: 'Pterodactyl chưa trả thông tin console.',
  pteroConsoleInvalid: 'Địa chỉ console Pterodactyl không hợp lệ.',
  actionNotFound: 'Không tìm thấy thao tác.',
  powerInvalid: 'Lệnh nguồn không hợp lệ.',
  startOnlyOffline: 'Chỉ khởi động được máy chủ đang dừng.',
  stopOnlyRunning: 'Chỉ dừng hoặc khởi động lại máy chủ đang chạy.',
  cmdLength: 'Lệnh cần từ 1 đến 500 ký tự.',
  fileLimit: 'Tệp vượt quá giới hạn 1 MB.',
  folderParams: 'Chọn thư mục và nhập tên thư mục mới.',
  renameParams: 'Tên tệp hoặc thư mục chưa hợp lệ.',
  deleteSelect: 'Chọn ít nhất một tệp hoặc thư mục để xóa.',
  copySelect: 'Chọn tệp cần sao chép.',
  compressSelect: 'Chọn ít nhất một tệp hoặc thư mục để nén.',
  decompressSelect: 'Chọn tệp nén cần giải nén.',
  backupNameInvalid: 'Tên bản sao lưu không hợp lệ.',
  dbNameLength: 'Tên cơ sở dữ liệu cần từ 3 đến 48 ký tự.',
  startupVarInvalid: 'Biến khởi động hoặc giá trị không hợp lệ.',
  scheduleInvalid: 'Thông tin lịch chạy chưa hợp lệ.',
  scheduleUpdateErr: 'Không thể cập nhật lịch chạy với dữ liệu này.',
  subuserInvalid: 'Email hoặc danh sách quyền không hợp lệ.',
  pveNotConfigured: 'Máy chủ hạ tầng đang bảo trì hoặc chưa sẵn sàng.',
  pveUnlinked: 'VPS đang được khởi tạo hoặc chưa sẵn sàng kết nối console.',
  vpsActionNotFound: 'Không tìm thấy thao tác VPS.',
  snapshotNameReq: 'Tên snapshot không được để trống.',
  dockerNodeMissing: 'Node hạ tầng không còn tồn tại.',
  containerActionNotFound: 'Không tìm thấy thao tác.',
  dockerUnsupported: 'Gói dịch vụ này chưa hỗ trợ thao tác này.',
  dockerUnlinked: 'Dịch vụ đang khởi tạo hoặc chưa sẵn sàng.',
  invalidOrigin: 'Yêu cầu không hợp lệ.',
};

type ApiMessages = ReturnType<typeof apiMsg>;

function readableError(error: unknown, m: ApiMessages) {
  if (error instanceof PterodactylError) return { status: error.status, message: error.message };
  if (error instanceof DockerEngineError) return { status: error.status, message: error.message };
  if (error instanceof Error) return { status: 502, message: error.message };
  return { status: 502, message: m.infraConnFailed };
}

async function serviceForRequest(context: Parameters<APIRoute>[0], m: ApiMessages) {
  const account = context.locals.account;
  if (!account) return { response: json({ error: m.loginRequired }, 401) };
  const service = getCustomerService(String(context.params.id ?? ''), account.id, (account.role === 'admin' && hasStaffPermission(account.id, 2)));
  if (!service) return { response: json({ error: m.serverNotFound }, 404) };
  if (account.role !== 'admin' && (service.status !== 'active' || service.expires_at <= Date.now())) {
    return { response: json({ error: m.serviceInactive }, 423) };
  }
  return { service };
}

async function payload(request: Request) {
  try {
    return (await request.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function pterodactylInstallState(id: string) {
  const rawServer = (await getPterodactylServer(id)) as {
    attributes?: Record<string, unknown>;
    data?: { attributes?: Record<string, unknown> };
  };
  const server = rawServer.data?.attributes ?? rawServer.attributes ?? {};
  return {
    installing: server.is_installing === true || server.status === 'installing',
    failed: server.status === 'install_failed',
  };
}

async function serverWriteLock(id: string, m: ApiMessages) {
  const state = await pterodactylInstallState(id);
  if (state.installing) return json({ error: m.eggInstalling }, 423);
  if (state.failed) return json({ error: m.eggFailed }, 423);
  return null;
}


/*
 * Game panel adapter for Docker-core game servers.
 * The Micahost game panel speaks one action vocabulary (the Pterodactyl
 * client shape); when the core underneath is a Docker container instead of
 * Pterodactyl, translate those actions onto the Docker engine here so the
 * panel UI stays identical regardless of core.
 */
const gameRoot = '/app';
const toContainerPath = (raw: string) => {
  const clean = `/${String(raw || '/').replace(/\\/g, '/').split('/').filter((part) => part && part !== '.' && part !== '..').join('/')}`;
  return clean === '/' ? gameRoot : `${gameRoot}${clean}`;
};

async function handleGameDockerGet(service: ShopService, action: string | undefined, url: URL, m: ApiMessages) {
  const node = getInfraNode(service.infra_node_id!);
  if (!node) return json({ error: m.dockerNodeMissing }, 404);
  const containerId = service.docker_container_id!;
  if (action === 'status') return json({ installing: false, failed: false, ready: true });
  if (action === 'resources') {
    const status = await inspectDockerContainer(node, containerId);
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
    const logs = await getDockerContainerLogs(node, containerId, 300);
    return json({ lines: logs.split(/\r?\n/).filter(Boolean) });
  }
  if (action === 'files') {
    const directory = url.searchParams.get('directory') ?? '/';
    const { entries } = await listDockerFiles(node, containerId, toContainerPath(directory));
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
  if (action === 'file') {
    const file = url.searchParams.get('file') ?? '';
    const { content } = await readDockerFile(node, containerId, toContainerPath(file));
    return json({ contents: content });
  }
  return json({ error: m.dockerUnsupported }, 409);
}

async function handleGameDockerPost(service: ShopService, action: string | undefined, request: Request, m: ApiMessages) {
  const node = getInfraNode(service.infra_node_id!);
  if (!node) return json({ error: m.dockerNodeMissing }, 404);
  const containerId = service.docker_container_id!;
  const body = await payload(request);
  if (action === 'power') {
    const signal = body?.signal;
    if (signal !== 'start' && signal !== 'stop' && signal !== 'restart' && signal !== 'kill') return json({ error: m.powerInvalid }, 400);
    await runDockerContainerPower(node, containerId, signal);
    return json({ accepted: true });
  }
  if (action === 'command') {
    const command = typeof body?.command === 'string' ? body.command.trim() : '';
    if (!command || command.length > 500) return json({ error: m.cmdLength }, 400);
    const { output } = await execDockerContainerCommand(node, containerId, command);
    return json({ accepted: true, output });
  }
  if (action === 'file') {
    const file = typeof body?.file === 'string' ? body.file : '';
    const contents = typeof body?.contents === 'string' ? body.contents : null;
    if (!file || contents === null || new TextEncoder().encode(contents).byteLength > 1_000_000) return json({ error: m.fileLimit }, 413);
    await writeDockerFile(node, containerId, toContainerPath(file), contents);
    return json({ saved: true });
  }
  if (action === 'file-folder') {
    const directory = typeof body?.directory === 'string' ? body.directory : '';
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!directory || !name) return json({ error: m.folderParams }, 400);
    await mkdirDockerPath(node, containerId, toContainerPath(`${directory}/${name}`));
    return json({ created: true });
  }
  if (action === 'file-rename') {
    const directory = typeof body?.directory === 'string' ? body.directory : '';
    const from = typeof body?.from === 'string' ? body.from.trim() : '';
    const to = typeof body?.to === 'string' ? body.to.trim() : '';
    if (!directory || !from || !to) return json({ error: m.renameParams }, 400);
    const src = toContainerPath(`${directory}/${from}`);
    const dst = toContainerPath(`${directory}/${to}`);
    await execDockerContainerCommand(node, containerId, `mv '${src.replace(/'/g, `'\\''`)}' '${dst.replace(/'/g, `'\\''`)}'`);
    return json({ renamed: true });
  }
  if (action === 'file-delete') {
    const directory = typeof body?.directory === 'string' ? body.directory : '';
    const files = Array.isArray(body?.files) ? body.files : [];
    if (!directory || !files.length || files.length > 100 || files.some((file) => typeof file !== 'string')) {
      return json({ error: m.deleteSelect }, 400);
    }
    for (const file of files as string[]) {
      await deleteDockerPath(node, containerId, toContainerPath(`${directory}/${file}`));
    }
    return json({ deleted: true });
  }
  return json({ error: m.dockerUnsupported }, 409);
}

async function handleGameGet(service: ShopService, action: string | undefined, url: URL, m: ApiMessages) {
  const id = service.pterodactyl_identifier;
  if (!id) return json({ error: m.pteroUnlinked }, 409);
  if (action === 'status') return json(await pterodactylInstallState(id));
  if (action === 'resources') return json(await getPterodactylResources(id));
  if (action === 'console') {
    const access = await getPterodactylConsoleAccess(id);
    const data = access?.data;
    if (!data?.socket || !data.token) return json({ error: m.pteroConsoleMissing }, 502);
    const socket = new URL(data.socket);
    if (!['ws:', 'wss:'].includes(socket.protocol) || socket.username || socket.password) {
      return json({ error: m.pteroConsoleInvalid }, 502);
    }
    return json({ socket: socket.toString(), token: data.token });
  }
  if (action === 'files') return json(await listPterodactylFiles(id, url.searchParams.get('directory') ?? '/'));
  if (action === 'file') return json({ contents: await readPterodactylFile(id, url.searchParams.get('file') ?? '') });
  if (action === 'file-download') return json({ url: await getPterodactylFileDownloadUrl(id, url.searchParams.get('file') ?? '') });
  if (action === 'file-upload') {
    const blocked = await serverWriteLock(id, m);
    if (blocked) return blocked;
    return json({ url: await getPterodactylFileUploadUrl(id, url.searchParams.get('directory') ?? '/') });
  }
  if (action === 'databases') return json(await listPterodactylDatabases(id));
  if (action === 'backups') return json(await listPterodactylBackups(id));
  if (action === 'backup-download') return json({ url: await getPterodactylBackupDownloadUrl(id, url.searchParams.get('backup_id') ?? '') });
  if (action === 'schedules') return json(await listPterodactylSchedules(id));
  if (action === 'users') return json(await listPterodactylSubusers(id));
  if (action === 'permissions') return json(await listPterodactylPermissions());
  if (action === 'startup') return json(await getPterodactylStartup(id));
  if (action === 'network') return json(await listPterodactylAllocations(id));
  if (action === 'activity') return json(await listPterodactylActivity(id));
  return json({ error: m.actionNotFound }, 404);
}

async function handleGamePost(service: ShopService, action: string | undefined, request: Request, m: ApiMessages) {
  const id = service.pterodactyl_identifier;
  if (!id) return json({ error: m.pteroUnlinked }, 409);
  const blocked = await serverWriteLock(id, m);
  if (blocked) return blocked;

  if (action === 'power') {
    const body = await payload(request);
    const signal = body?.signal;
    if (signal !== 'start' && signal !== 'stop' && signal !== 'restart' && signal !== 'kill') return json({ error: m.powerInvalid }, 400);
    const current = (await getPterodactylResources(id)) as any;
    const state = current?.data?.attributes?.current_state ?? current?.attributes?.current_state;
    if (signal === 'start' && state !== 'offline') return json({ error: m.startOnlyOffline }, 409);
    if (signal !== 'start' && signal !== 'kill' && state !== 'running') return json({ error: m.stopOnlyRunning }, 409);
    await sendPterodactylPowerAction(id, signal);
    return json({ accepted: true });
  }
  if (action === 'command') {
    const body = await payload(request);
    const command = typeof body?.command === 'string' ? body.command.trim() : '';
    if (!command || command.length > 500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(command)) {
      return json({ error: m.cmdLength }, 400);
    }
    await sendPterodactylCommand(id, command);
    return json({ accepted: true });
  }
  if (action === 'file') {
    const body = await payload(request);
    const file = typeof body?.file === 'string' ? body.file : '';
    const contents = typeof body?.contents === 'string' ? body.contents : null;
    if (contents === null || new TextEncoder().encode(contents).byteLength > 1_000_000) return json({ error: m.fileLimit }, 413);
    await writePterodactylFile(id, file, contents);
    return json({ saved: true });
  }
  if (action === 'file-folder') {
    const body = await payload(request);
    const directory = typeof body?.directory === 'string' ? body.directory : '';
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!directory || !name) return json({ error: m.folderParams }, 400);
    await createPterodactylFolder(id, directory, name);
    return json({ created: true });
  }
  if (action === 'file-rename') {
    const body = await payload(request);
    const directory = typeof body?.directory === 'string' ? body.directory : '';
    const from = typeof body?.from === 'string' ? body.from.trim() : '';
    const to = typeof body?.to === 'string' ? body.to.trim() : '';
    if (!directory || !from || !to) return json({ error: m.renameParams }, 400);
    await renamePterodactylFile(id, directory, from, to);
    return json({ renamed: true });
  }
  if (action === 'file-delete') {
    const body = await payload(request);
    const directory = typeof body?.directory === 'string' ? body.directory : '';
    const files = Array.isArray(body?.files) ? body.files : [];
    if (!directory || !files.length || files.length > 100 || files.some((file) => typeof file !== 'string')) {
      return json({ error: m.deleteSelect }, 400);
    }
    await deletePterodactylFiles(id, directory, files as string[]);
    return json({ deleted: true });
  }
  if (action === 'file-copy') {
    const body = await payload(request);
    const file = typeof body?.file === 'string' ? body.file : '';
    if (!file) return json({ error: m.copySelect }, 400);
    await copyPterodactylFile(id, file);
    return json({ accepted: true });
  }
  if (action === 'file-compress') {
    const body = await payload(request);
    const directory = typeof body?.directory === 'string' ? body.directory : '';
    const files = Array.isArray(body?.files) ? body.files : [];
    if (!directory || !files.length || files.length > 100 || files.some((file) => typeof file !== 'string')) {
      return json({ error: m.compressSelect }, 400);
    }
    return json(await compressPterodactylFiles(id, directory, files as string[]));
  }
  if (action === 'file-decompress') {
    const body = await payload(request);
    const directory = typeof body?.directory === 'string' ? body.directory : '';
    const file = typeof body?.file === 'string' ? body.file : '';
    if (!directory || !file) return json({ error: m.decompressSelect }, 400);
    await decompressPterodactylFile(id, directory, file);
    return json({ accepted: true });
  }
  if (action === 'file-chmod') {
    const body = await payload(request);
    const directory = typeof body?.directory === 'string' ? body.directory : '';
    const files = Array.isArray(body?.files) ? body.files : [];
    if (!directory || !files.length || files.length > 100) {
      return json({ error: m.renameParams }, 400);
    }
    const normalized = files
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .map((item) => ({ file: typeof item.file === 'string' ? item.file : '', mode: typeof item.mode === 'string' ? item.mode : '' }));
    if (normalized.length !== files.length) return json({ error: m.renameParams }, 400);
    await chmodPterodactylFiles(id, directory, normalized);
    return json({ updated: true });
  }
  if (action === 'file-pull') {
    const body = await payload(request);
    const url = typeof body?.url === 'string' ? body.url.trim() : '';
    const directory = typeof body?.directory === 'string' ? body.directory : '/';
    const filename = typeof body?.filename === 'string' ? body.filename.trim() : '';
    if (!url || url.length > 2048) return json({ error: m.renameParams }, 400);
    await pullPterodactylFile(id, url, directory, filename);
    return json({ accepted: true });
  }
  if (action === 'backup') {
    const body = await payload(request);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (name.length > 191 || /[\u0000-\u001f]/.test(name)) return json({ error: m.backupNameInvalid }, 400);
    await createPterodactylBackup(id, name);
    return json({ accepted: true });
  }
  if (action === 'backup-lock') {
    const body = await payload(request);
    return json(await togglePterodactylBackupLock(id, typeof body?.backup_id === 'string' ? body.backup_id : ''));
  }
  if (action === 'backup-delete') {
    const body = await payload(request);
    await deletePterodactylBackup(id, typeof body?.backup_id === 'string' ? body.backup_id : '');
    return json({ deleted: true });
  }
  if (action === 'backup-restore') {
    const body = await payload(request);
    await restorePterodactylBackup(id, typeof body?.backup_id === 'string' ? body.backup_id : '');
    return json({ accepted: true });
  }
  if (action === 'database-create') {
    const body = await payload(request);
    const database = typeof body?.database === 'string' ? body.database.trim() : '';
    if (!/^[A-Za-z0-9_-]{3,48}$/.test(database)) return json({ error: m.dbNameLength }, 400);
    return json(await createPterodactylDatabase(id, database));
  }
  if (action === 'database-password') {
    const body = await payload(request);
    return json(await rotatePterodactylDatabasePassword(id, typeof body?.database_id === 'string' ? body.database_id : ''));
  }
  if (action === 'database-delete') {
    const body = await payload(request);
    await deletePterodactylDatabase(id, typeof body?.database_id === 'string' ? body.database_id : '');
    return json({ deleted: true });
  }
  if (action === 'startup-variable') {
    const body = await payload(request);
    const key = typeof body?.key === 'string' ? body.key.trim() : '';
    const value = typeof body?.value === 'string' ? body.value : null;
    if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(key) || value === null || new TextEncoder().encode(value).byteLength > 4096) {
      return json({ error: m.startupVarInvalid }, 400);
    }
    await updatePterodactylStartupVariable(id, key, value);
    return json({ saved: true });
  }
  if (action === 'schedule-create') {
    const body = await payload(request);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const frequency = body?.frequency;
    const hour = Number(body?.hour);
    const minute = Number(body?.minute);
    const weekday = Number(body?.weekday);
    if (name.length < 2 || name.length > 191 || /[\u0000-\u001f]/.test(name) || !['daily', 'weekly'].includes(String(frequency)) || !Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59 || (frequency === 'weekly' && (!Number.isInteger(weekday) || weekday < 0 || weekday > 6))) {
      return json({ error: m.scheduleInvalid }, 400);
    }
    return json(await createPterodactylBackupSchedule(id, {
      name,
      hour: String(hour),
      minute: String(minute),
      dayOfWeek: frequency === 'weekly' ? String(weekday) : '*',
    }));
  }
  if (action === 'schedule-toggle') {
    const body = await payload(request);
    const scheduleId = typeof body?.schedule_id === 'string' ? body.schedule_id : '';
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const cron = body?.cron && typeof body.cron === 'object' ? (body.cron as Record<string, unknown>) : {};
    const fields = ['minute', 'hour', 'day_of_month', 'month', 'day_of_week'] as const;
    if (!/^\d{1,10}$/.test(scheduleId) || Number(scheduleId) < 1 || !name || name.length > 191 || /[\u0000-\u001f]/.test(name) || fields.some((field) => typeof cron[field] !== 'string' || !(cron[field] as string).length || (cron[field] as string).length > 64 || !/^[0-9*/,-]+$/.test(cron[field] as string)) || typeof body?.is_active !== 'boolean' || typeof body?.only_when_online !== 'boolean') {
      return json({ error: m.scheduleUpdateErr }, 400);
    }
    return json(await updatePterodactylSchedule(id, scheduleId, {
      name,
      minute: cron.minute,
      hour: cron.hour,
      day_of_month: cron.day_of_month,
      month: cron.month,
      day_of_week: cron.day_of_week,
      is_active: body.is_active,
      only_when_online: body.only_when_online,
    }));
  }
  if (action === 'schedule-delete') {
    const body = await payload(request);
    await deletePterodactylSchedule(id, typeof body?.schedule_id === 'string' ? body.schedule_id : '');
    return json({ deleted: true });
  }
  if (action === 'schedule-execute') {
    const body = await payload(request);
    await executePterodactylSchedule(id, typeof body?.schedule_id === 'string' ? body.schedule_id : '');
    return json({ accepted: true });
  }
  if (action === 'schedule-task-create') {
    const body = await payload(request);
    const scheduleId = typeof body?.schedule_id === 'string' ? body.schedule_id : '';
    const taskAction = String(body?.action ?? '');
    const taskPayload = typeof body?.payload === 'string' ? body.payload.trim() : '';
    const timeOffset = Number(body?.time_offset ?? 0);
    if (!['command', 'power', 'backup'].includes(taskAction)) {
      return json({ error: m.scheduleUpdateErr }, 400);
    }
    if (taskAction === 'power' && !['start', 'stop', 'restart', 'kill'].includes(taskPayload)) {
      return json({ error: m.powerInvalid }, 400);
    }
    if (taskAction === 'command' && (!taskPayload || taskPayload.length > 500)) {
      return json({ error: m.cmdLength }, 400);
    }
    return json(await createPterodactylScheduleTask(id, scheduleId, {
      action: taskAction as 'command' | 'power' | 'backup',
      payload: taskAction === 'backup' ? '' : taskPayload,
      time_offset: Number.isInteger(timeOffset) ? timeOffset : 0,
      continue_on_failure: Boolean(body?.continue_on_failure),
    }));
  }
  if (action === 'schedule-task-delete') {
    const body = await payload(request);
    const scheduleId = typeof body?.schedule_id === 'string' ? body.schedule_id : '';
    const taskId = typeof body?.task_id === 'string' ? body.task_id : '';
    await deletePterodactylScheduleTask(id, scheduleId, taskId);
    return json({ deleted: true });
  }
  if (action === 'user-create') {
    const body = await payload(request);
    const email = typeof body?.email === 'string' ? body.email.trim() : '';
    const rawPermissions = Array.isArray(body?.permissions) ? body.permissions : [];
    if (email.length > 191 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || rawPermissions.length < 1 || rawPermissions.length > 80 || rawPermissions.some((permission) => typeof permission !== 'string' || !/^[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*$/.test(permission))) {
      return json({ error: m.subuserInvalid }, 400);
    }
    return json(await createPterodactylSubuser(id, email, [...new Set(rawPermissions as string[])]));
  }
  if (action === 'user-update') {
    const body = await payload(request);
    const userIdentifier = typeof body?.user_identifier === 'string' ? body.user_identifier : '';
    const rawPermissions = Array.isArray(body?.permissions) ? body.permissions : [];
    if (!userIdentifier || rawPermissions.length < 1 || rawPermissions.length > 80 || rawPermissions.some((permission) => typeof permission !== 'string' || !/^[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*$/.test(permission))) {
      return json({ error: m.subuserInvalid }, 400);
    }
    return json(await updatePterodactylSubuser(id, userIdentifier, [...new Set(rawPermissions as string[])]));
  }
  if (action === 'user-delete') {
    const body = await payload(request);
    await deletePterodactylSubuser(id, typeof body?.user_identifier === 'string' ? body.user_identifier : '');
    return json({ deleted: true });
  }
  if (action === 'network-create') {
    return json(await createPterodactylAllocation(id));
  }
  if (action === 'network-note') {
    const body = await payload(request);
    const allocationId = Number(body?.allocation_id);
    const notes = typeof body?.notes === 'string' ? body.notes.slice(0, 255) : '';
    return json(await setPterodactylAllocationNote(id, allocationId, notes));
  }
  if (action === 'network-primary') {
    const body = await payload(request);
    const allocationId = Number(body?.allocation_id);
    return json(await setPterodactylPrimaryAllocation(id, allocationId));
  }
  if (action === 'network-delete') {
    const body = await payload(request);
    const allocationId = Number(body?.allocation_id);
    await deletePterodactylAllocation(id, allocationId);
    return json({ deleted: true });
  }
  if (action === 'settings-rename') {
    const body = await payload(request);
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const description = typeof body?.description === 'string' ? body.description.trim().slice(0, 1000) : '';
    if (name.length < 2 || name.length > 191) return json({ error: 'Tên server cần từ 2 đến 191 ký tự.' }, 400);
    await renamePterodactylServer(id, name, description);
    return json({ saved: true });
  }
  if (action === 'settings-reinstall') {
    await reinstallPterodactylServer(id);
    return json({ accepted: true });
  }
  if (action === 'startup-image') {
    const body = await payload(request);
    const dockerImage = typeof body?.docker_image === 'string' ? body.docker_image.trim() : '';
    if (!dockerImage || dockerImage.length > 191 || /\s/.test(dockerImage)) {
      return json({ error: 'Docker image không hợp lệ.' }, 400);
    }
    await updatePterodactylDockerImage(id, dockerImage);
    return json({ saved: true });
  }
  return json({ error: m.actionNotFound }, 404);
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

async function handleVpsPost(service: ShopService, action: string | undefined, request: Request, m: ApiMessages) {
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
      node,
      vmid: Number(vmid),
      port: vnc.port,
      ticket: vnc.ticket,
    });
    return json({
      ok: true,
      token,
      vncTicket: vnc.ticket,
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
    return json(await inspectDockerContainer(node, service.docker_container_id!));
  }
  if (action === 'logs') {
    const tail = Number(url.searchParams.get('tail') ?? 120);
    return json({ logs: await getDockerContainerLogs(node, service.docker_container_id!, Number.isFinite(tail) ? tail : 120) });
  }
  if (action === 'files-list') {
    const dir = url.searchParams.get('path') || (service.panel_type === 'vps' ? '/root' : '/app');
    return json(await listDockerFiles(node, service.docker_container_id!, dir));
  }
  if (action === 'files-read') {
    const file = url.searchParams.get('path') || '';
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
    await runDockerContainerPower(node, service.docker_container_id!, mapped as 'start' | 'stop' | 'restart' | 'kill');
    return json({ accepted: true });
  }
  if (action === 'exec') {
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
    return json(await writeDockerFile(node, service.docker_container_id!, filePath, content));
  }
  if (action === 'files-mkdir') {
    const dirPath = typeof body?.path === 'string' ? body.path : '';
    return json(await mkdirDockerPath(node, service.docker_container_id!, dirPath));
  }
  if (action === 'files-delete') {
    const targetPath = typeof body?.path === 'string' ? body.path : '';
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

async function handleWebPost(service: ShopService, action: string | undefined, request: Request, m: ApiMessages) {
  if (!service.docker_container_id || !service.infra_node_id) {
    return json({ error: m.dockerUnlinked }, 409);
  }
  return handleDockerPost(service, action, request, m);
}

export const GET: APIRoute = async (context) => {
  const url = new URL(context.request.url);
  const m = apiMsg(resolveLang(context.cookies, url) === 'en');
  const result = await serviceForRequest(context, m);
  if (result.response) return result.response;
  const { service } = result;
  const action = context.params.action;
  try {
    if (service.panel_type === 'game' && service.docker_container_id && service.infra_node_id) return await handleGameDockerGet(service, action, url, m);
    if (service.docker_container_id && service.infra_node_id) return await handleDockerGet(service, action, url, m);
    if (service.pterodactyl_identifier || service.panel_type === 'game') return await handleGameGet(service, action, url, m);
    if (service.panel_type === 'vps') return await handleVpsGet(service, action, url, m);
    return await handleWebGet(service, action, url, m);
  } catch (error) {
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
  const { service } = result;
  const action = context.params.action;
  try {
    if (service.panel_type === 'game' && service.docker_container_id && service.infra_node_id) return await handleGameDockerPost(service, action, context.request, m);
    if (service.docker_container_id && service.infra_node_id) return await handleDockerPost(service, action, context.request, m);
    if (service.pterodactyl_identifier || service.panel_type === 'game') return await handleGamePost(service, action, context.request, m);
    if (service.panel_type === 'vps') return await handleVpsPost(service, action, context.request, m);
    return await handleWebPost(service, action, context.request, m);
  } catch (error) {
    const err = readableError(error, m);
    return json({ error: err.message }, err.status);
  }
};
