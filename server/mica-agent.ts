import {
  DockerEngineError,
  inspectDockerContainer,
  removeDockerContainer,
  readResponseCapped,
  runDockerContainerPower,
  type DockerContainerStatus,
} from './docker';
import type { InfraNode } from './shop';
import type { AgentContainerLimits } from './code-hosting';
export type { AgentContainerLimits };

/**
 * Panel-side client for Mica Agent nodes (agent/agent.ts). The agent is
 * the only thing the panel talks to on such a node: Docker stays on the
 * node's unix socket, and file operations go through the agent's
 * fd-anchored, denylist-aware file API instead of Docker exec/archive.
 */

const AGENT_JSON_CAP_BYTES = 2 * 1024 * 1024;
const AGENT_FILE_CAP_BYTES = 1024 * 1024;
export const AGENT_UPLOAD_CAP_BYTES = 64 * 1024 * 1024;

export interface AgentServerStatus {
  id: string;
  name: string;
  egg: string;
  image: string;
  running: boolean;
  status: string;
  ports: Array<{ containerPort: number; hostPort?: number; protocol: 'tcp' | 'udp' }>;
  resources: { cpu: number; ramMb: number; diskMb: number } | null;
  restartCount?: number;
}

export interface AgentServerStats {
  running: boolean;
  cpuPercent: number;
  onlineCpus: number;
  memoryUsedBytes: number;
  memoryLimitBytes: number;
  memoryPercent: number;
  networkRxBytes: number;
  networkTxBytes: number;
  pids: number;
}

export interface AgentFileEntry {
  name: string;
  type: 'file' | 'dir' | 'symlink' | 'other';
  size: number;
  modifiedAt: number;
}

async function agentFetch(
  node: InfraNode,
  path: string,
  init: RequestInit = {},
  timeoutMs = 30_000,
): Promise<Response> {
  const endpoint = node.endpoint.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^/?#]+$/i.test(endpoint)) {
    throw new DockerEngineError('Endpoint Mica Agent không hợp lệ.', 500);
  }
  const headers = new Headers(init.headers);
  if (node.auth_token) headers.set('Authorization', `Bearer ${node.auth_token}`);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  try {
    return await fetch(`${endpoint}${path}`, {
      ...init,
      headers,
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    throw new DockerEngineError(
      timedOut
        ? 'Hết thời gian chờ kết nối tới Mica Agent.'
        : `Không kết nối được Mica Agent (${node.name}).`,
      502,
    );
  }
}

async function agentJson<T>(
  node: InfraNode,
  path: string,
  init: RequestInit = {},
  timeoutMs = 30_000,
): Promise<T> {
  const response = await agentFetch(node, path, init, timeoutMs);
  const { bytes, truncated } = await readResponseCapped(response, AGENT_JSON_CAP_BYTES);
  if (truncated) throw new DockerEngineError('Phản hồi Mica Agent vượt giới hạn kích thước.', 502);
  const raw = new TextDecoder().decode(bytes);
  let parsed: unknown = null;
  if (raw) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      if (response.ok) throw new DockerEngineError('Phản hồi Mica Agent không hợp lệ.', 502);
    }
  }
  if (!response.ok) {
    const detail = parsed && typeof parsed === 'object' && 'error' in parsed
      ? String((parsed as { error: unknown }).error)
      : `Mica Agent trả về mã ${response.status}.`;
    // A create that started the container but failed to start it returns
    // the container id alongside the error; surface it so provisioning can
    // attach (and later retry/delete) instead of orphaning the container.
    const containerId = parsed && typeof parsed === 'object' && 'id' in parsed
      ? String((parsed as { id: unknown }).id)
      : undefined;
    const error = new DockerEngineError(detail, response.status >= 500 ? 502 : response.status);
    if (containerId) (error as DockerEngineError & { containerId?: string }).containerId = containerId;
    throw error;
  }
  return parsed as T;
}

const serverPath = (containerId: string, rest = '') =>
  `/v1/servers/${encodeURIComponent(containerId)}${rest}`;

export async function provisionAgentServer(
  node: InfraNode,
  input: {
    name: string;
    egg: Record<string, unknown>;
    image?: string;
    env?: Record<string, string>;
    resources: { cpu: number; ramMb: number; diskMb: number };
    ports?: Array<{ containerPort: number; protocol?: 'tcp' | 'udp' }>;
    start?: boolean;
    /** Code/tool hard limits; required by shop for panel_type='code'. */
    limits?: AgentContainerLimits;
  },
): Promise<{ containerId: string; hostPort?: number; ports: AgentServerStatus['ports']; diskQuotaEnforced: boolean }> {
  // Image pull on a fresh node can take minutes; match the agent's own
  // pull timeout instead of failing provisioning early.
  const created = await agentJson<{
    id: string;
    ports?: AgentServerStatus['ports'];
    diskQuotaEnforced?: boolean;
  }>(node, '/v1/servers', {
    method: 'POST',
    body: JSON.stringify({
      name: input.name,
      egg: input.egg,
      ...(input.image ? { image: input.image } : {}),
      env: input.env ?? {},
      resources: input.resources,
      ports: input.ports ?? [],
      start: input.start !== false,
      ...(input.limits ? { limits: input.limits } : {}),
    }),
  }, 660_000);
  if (!created?.id) throw new DockerEngineError('Mica Agent không trả về container ID.', 502);
  const ports = created.ports ?? [];
  const hostPort = ports.find((p) => p.hostPort)?.hostPort;
  return { containerId: created.id, hostPort, ports, diskQuotaEnforced: created.diskQuotaEnforced === true };
}

export async function getAgentServerStatus(
  node: InfraNode,
  containerId: string,
): Promise<AgentServerStatus> {
  return agentJson<AgentServerStatus>(node, serverPath(containerId), {}, 15_000);
}

export async function getAgentServerStats(
  node: InfraNode,
  containerId: string,
): Promise<AgentServerStats> {
  return agentJson<AgentServerStats>(node, serverPath(containerId, '/stats'), {}, 15_000);
}

export async function runAgentPower(
  node: InfraNode,
  containerId: string,
  action: 'start' | 'stop' | 'restart' | 'kill',
): Promise<void> {
  await agentJson(node, serverPath(containerId, '/power'), {
    method: 'POST',
    body: JSON.stringify({ action }),
  }, 45_000);
}

export async function sendAgentConsoleCommand(
  node: InfraNode,
  containerId: string,
  command: string,
): Promise<void> {
  await agentJson(node, serverPath(containerId, '/command'), {
    method: 'POST',
    body: JSON.stringify({ command }),
  }, 15_000);
}

export async function getAgentLogs(
  node: InfraNode,
  containerId: string,
  tail = 300,
): Promise<string> {
  const safeTail = Math.max(10, Math.min(1000, Math.floor(tail) || 300));
  const response = await agentFetch(
    node,
    serverPath(containerId, `/logs?tail=${safeTail}`),
    {},
    15_000,
  );
  if (!response.ok) {
    await readResponseCapped(response, 8192).catch(() => {});
    throw new DockerEngineError(`Không đọc được logs qua Mica Agent (${response.status}).`, 502);
  }
  const { bytes } = await readResponseCapped(response, 256 * 1024);
  return new TextDecoder().decode(bytes);
}

export async function listAgentFiles(
  node: InfraNode,
  containerId: string,
  relPath: string,
): Promise<{ path: string; entries: AgentFileEntry[]; truncated: boolean }> {
  return agentJson(node, serverPath(containerId, `/files?path=${encodeURIComponent(relPath || '.')}`), {}, 15_000);
}

export async function readAgentFile(
  node: InfraNode,
  containerId: string,
  relPath: string,
): Promise<{ path: string; content: string }> {
  const response = await agentFetch(
    node,
    serverPath(containerId, `/files/content?path=${encodeURIComponent(relPath)}`),
    {},
    15_000,
  );
  if (!response.ok) {
    const { bytes } = await readResponseCapped(response, 8192).catch(() => ({ bytes: new Uint8Array() }));
    let detail = `Không đọc được tệp qua Mica Agent (${response.status}).`;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { error?: string };
      if (parsed.error) detail = parsed.error;
    } catch { /* keep default */ }
    throw new DockerEngineError(detail, response.status >= 500 ? 502 : response.status);
  }
  const { bytes, truncated } = await readResponseCapped(response, AGENT_FILE_CAP_BYTES);
  if (truncated) throw new DockerEngineError('Tệp vượt quá 1MB, không mở được trong editor.', 413);
  return { path: relPath, content: new TextDecoder().decode(bytes) };
}

export async function writeAgentFile(
  node: InfraNode,
  containerId: string,
  relPath: string,
  content: string,
): Promise<{ path: string }> {
  const bytes = new TextEncoder().encode(content);
  if (bytes.length > AGENT_FILE_CAP_BYTES) {
    throw new DockerEngineError('Tệp vượt quá 1MB.', 413);
  }
  const result = await agentJson<{ path: string }>(
    node,
    serverPath(containerId, `/files/content?path=${encodeURIComponent(relPath)}`),
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: bytes as BodyInit,
    },
    30_000,
  );
  return { path: result.path ?? relPath };
}

export async function writeAgentFileBytes(
  node: InfraNode,
  containerId: string,
  relPath: string,
  bytes: Uint8Array,
): Promise<{ path: string }> {
  if (bytes.length > AGENT_UPLOAD_CAP_BYTES) {
    throw new DockerEngineError('Tệp vượt quá giới hạn tải lên 64MB.', 413);
  }
  const result = await agentJson<{ path: string }>(
    node,
    serverPath(containerId, `/files/content?upload=1&path=${encodeURIComponent(relPath)}`),
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: bytes as BodyInit,
    },
    180_000,
  );
  return { path: result.path ?? relPath };
}

export async function chmodAgentPath(
  node: InfraNode,
  containerId: string,
  relPath: string,
  mode: string,
): Promise<{ path: string; mode: string }> {
  return agentJson(node, serverPath(containerId, '/files/chmod'), {
    method: 'POST',
    body: JSON.stringify({ path: relPath, mode }),
  }, 15_000);
}

export async function mkdirAgentPath(
  node: InfraNode,
  containerId: string,
  relPath: string,
): Promise<{ path: string }> {
  return agentJson(node, serverPath(containerId, '/files/mkdir'), {
    method: 'POST',
    body: JSON.stringify({ path: relPath }),
  }, 15_000);
}

export async function renameAgentPath(
  node: InfraNode,
  containerId: string,
  fromRel: string,
  toRel: string,
): Promise<{ renamed: true }> {
  await agentJson(node, serverPath(containerId, '/files/rename'), {
    method: 'POST',
    body: JSON.stringify({ from: fromRel, to: toRel }),
  }, 15_000);
  return { renamed: true };
}

export async function deleteAgentPath(
  node: InfraNode,
  containerId: string,
  relPath: string,
): Promise<{ deleted: true }> {
  await agentJson(node, serverPath(containerId, '/files/delete'), {
    method: 'POST',
    body: JSON.stringify({ path: relPath }),
  }, 30_000);
  return { deleted: true };
}

export async function updateAgentResources(
  node: InfraNode,
  containerId: string,
  resources: { cpu: number; ramMb: number; diskMb?: number },
): Promise<{ diskPending: boolean; requestedDiskMb?: number }> {
  const result = await agentJson<{ diskPending?: boolean; requestedDiskMb?: number }>(
    node,
    serverPath(containerId, '/resources'),
    { method: 'POST', body: JSON.stringify(resources) },
    30_000,
  );
  return {
    diskPending: result.diskPending === true,
    requestedDiskMb: result.requestedDiskMb,
  };
}

/* ------------------------------------------------------------------ */
/* Backup archives: the agent streams a tar.gz of the egg backup paths */
/* (POST /backup/archive) and extracts one back (POST /backup/restore, */
/* container must be stopped). The panel stores the artifact + metadata */
/* (server/service-backups.ts); transfers can be large, so timeouts are */
/* hours, not the 30s file-API default.                                 */
/* ------------------------------------------------------------------ */

const AGENT_BACKUP_TIMEOUT_MS = 2 * 60 * 60_000;

export interface AgentBackupArchive {
  stream: ReadableStream<Uint8Array>;
  included: string[];
  skipped: string[];
  entries: number;
  totalBytes: number;
}

const decodePathList = (header: string | null): string[] => {
  if (!header) return [];
  try {
    const parsed = JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) as unknown;
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === 'string') : [];
  } catch {
    return [];
  }
};

export async function createAgentBackupArchive(
  node: InfraNode,
  containerId: string,
  paths: string[],
): Promise<AgentBackupArchive> {
  const response = await agentFetch(node, serverPath(containerId, '/backup/archive'), {
    method: 'POST',
    body: JSON.stringify({ paths }),
  }, AGENT_BACKUP_TIMEOUT_MS);
  if (!response.ok || !response.body) {
    const { bytes } = await readResponseCapped(response, 8192).catch(() => ({ bytes: new Uint8Array() }));
    let detail = `Mica Agent không tạo được bản sao lưu (${response.status}).`;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { error?: string };
      if (parsed.error) detail = parsed.error;
    } catch { /* keep default */ }
    throw new DockerEngineError(detail, response.status >= 500 ? 502 : response.status);
  }
  return {
    stream: response.body as ReadableStream<Uint8Array>,
    included: decodePathList(response.headers.get('x-mica-backup-included')),
    skipped: decodePathList(response.headers.get('x-mica-backup-skipped')),
    entries: Number(response.headers.get('x-mica-backup-entries') ?? 0) || 0,
    totalBytes: Number(response.headers.get('x-mica-backup-bytes') ?? 0) || 0,
  };
}

export async function restoreAgentBackupArchive(
  node: InfraNode,
  containerId: string,
  paths: string[],
  archive: Uint8Array | ReadableStream<Uint8Array>,
): Promise<{ files: number; dirs: number; bytes: number }> {
  const result = await agentJson<{ files: number; dirs: number; bytes: number }>(
    node,
    serverPath(containerId, '/backup/restore'),
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/gzip',
        'x-mica-backup-paths': Buffer.from(JSON.stringify(paths), 'utf8').toString('base64url'),
      },
      body: archive as BodyInit,
      // Bun/undici need duplex for streaming request bodies.
      ...(archive instanceof ReadableStream ? { duplex: 'half' } : {}),
    } as RequestInit,
    AGENT_BACKUP_TIMEOUT_MS,
  );
  return { files: result.files ?? 0, dirs: result.dirs ?? 0, bytes: result.bytes ?? 0 };
}

export async function deleteAgentServer(
  node: InfraNode,
  containerId: string,
  keepFiles = false,
): Promise<void> {
  await agentJson(
    node,
    serverPath(containerId, keepFiles ? '?keepFiles=1' : ''),
    { method: 'DELETE' },
    45_000,
  );
}

export async function deleteContainerCore(node: InfraNode, containerId: string): Promise<void> {
  if (node.driver === 'mica-agent') return deleteAgentServer(node, containerId, false);
  return removeDockerContainer(node, containerId);
}

/** Driver-dispatching facade so panel/shop code routes by node driver
 *  instead of always speaking Docker Engine directly. */
export async function inspectContainerCore(
  node: InfraNode,
  containerId: string,
): Promise<DockerContainerStatus> {
  if (node.driver !== 'mica-agent') return inspectDockerContainer(node, containerId);
  const [status, stats] = await Promise.all([
    getAgentServerStatus(node, containerId),
    getAgentServerStats(node, containerId).catch(() => null),
  ]);
  const primaryPort = status.ports.find((p) => p.hostPort) ?? status.ports[0];
  return {
    id: status.id,
    name: status.name,
    state: status.running ? 'running' : 'exited',
    statusText: status.status || (status.running ? 'running' : 'exited'),
    startedAt: '',
    image: status.image,
    ipAddress: '',
    cpuPercent: stats?.cpuPercent ?? 0,
    memoryUsedBytes: stats?.memoryUsedBytes ?? 0,
    memoryLimitBytes: stats?.memoryLimitBytes
      || (status.resources ? status.resources.ramMb * 1024 * 1024 : 0),
    netRxBytes: stats?.networkRxBytes ?? 0,
    netTxBytes: stats?.networkTxBytes ?? 0,
    hostPort: primaryPort?.hostPort,
    containerPort: primaryPort?.containerPort,
    restartCount: status.restartCount ?? 0,
  };
}

export async function runContainerCorePower(
  node: InfraNode,
  containerId: string,
  action: 'start' | 'stop' | 'restart' | 'kill',
): Promise<void> {
  if (node.driver === 'mica-agent') return runAgentPower(node, containerId, action);
  return runDockerContainerPower(node, containerId, action);
}
