import type { InfraNode } from './shop';

export class DockerEngineError extends Error {
  constructor(message: string, readonly status = 502) {
    super(message);
    this.name = 'DockerEngineError';
  }
}

export interface DockerContainerStatus {
  id: string;
  name: string;
  state: 'running' | 'exited' | 'paused' | 'restarting' | 'created' | 'dead' | 'unknown';
  statusText: string;
  startedAt: string;
  image: string;
  ipAddress: string;
  cpuPercent: number;
  memoryUsedBytes: number;
  memoryLimitBytes: number;
  netRxBytes: number;
  netTxBytes: number;
  hostPort?: number;
  containerPort?: number;
}

async function dockerFetch(node: InfraNode, path: string, init: RequestInit = {}, timeoutMs = 15_000): Promise<Response> {
  const endpoint = node.endpoint.trim().replace(/\/+$/, '');
  const headers = new Headers(init.headers);
  if (node.auth_token) {
    headers.set('Authorization', `Bearer ${node.auth_token}`);
  }
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let url: string;
  const fetchOpts: RequestInit & { unix?: string } = {
    ...init,
    headers,
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
  };

  if (endpoint.startsWith('unix://')) {
    fetchOpts.unix = endpoint.slice('unix://'.length);
    url = `http://localhost${path}`;
  } else if (endpoint.startsWith('npipe://')) {
    fetchOpts.unix = endpoint.slice('npipe://'.length);
    url = `http://localhost${path}`;
  } else if (/^https?:\/\//i.test(endpoint)) {
    url = `${endpoint}${path}`;
  } else {
    throw new DockerEngineError('Endpoint Docker node không hợp lệ.', 500);
  }

  try {
    return await fetch(url, fetchOpts);
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    throw new DockerEngineError(
      timedOut ? 'Hết thời gian chờ kết nối tới Docker daemon.' : `Không kết nối được Docker daemon (${node.name}).`,
      502,
    );
  }
}

async function dockerJson<T>(node: InfraNode, path: string, init: RequestInit = {}, timeoutMs = 15_000): Promise<T> {
  const response = await dockerFetch(node, path, init, timeoutMs);
  if (response.status === 204) return null as T;
  const raw = await response.text();
  if (!response.ok) {
    let detail = `Docker API trả về mã ${response.status}.`;
    try {
      const parsed = JSON.parse(raw) as { message?: string };
      if (parsed?.message) detail = parsed.message;
    } catch {}
    throw new DockerEngineError(detail, response.status >= 500 ? 502 : response.status);
  }
  if (!raw) return null as T;
  return JSON.parse(raw) as T;
}

export async function provisionDockerContainer(
  node: InfraNode,
  input: {
    name: string;
    image: string;
    memoryMb: number;
    nanoCpus: number;
    port?: number;
    env?: string[];
    cmd?: string[];
  },
): Promise<{ containerId: string; ipAddress: string; hostPort?: number }> {
  const image = input.image.trim();
  if (!image) throw new DockerEngineError('Thiếu tên Docker image.', 400);

  /* Kéo image trước khi tạo container để tránh lỗi 404 No such image trên daemon mới. */
  const pullRes = await dockerFetch(
    node,
    `/images/create?fromImage=${encodeURIComponent(image)}`,
    { method: 'POST' },
    45_000,
  );
  if (!pullRes.ok) {
    const errText = await pullRes.text();
    throw new DockerEngineError(`Không pull được image ${image}: ${errText.slice(0, 140)}`, 502);
  }
  await pullRes.text();

  const defaultCmd = input.cmd ?? (
    /^(ubuntu|debian|alpine|almalinux|rockylinux|python|node|oven\/bun)/i.test(image)
      ? ['/bin/sh', '-c', 'while true; do sleep 3600; done']
      : undefined
  );
  const exposedPorts = input.port ? { [`${input.port}/tcp`]: {} } : undefined;
  const portBindings = input.port ? { [`${input.port}/tcp`]: [{ HostPort: '' }] } : undefined;
  const created = await dockerJson<{ Id: string }>(node, `/containers/create?name=${encodeURIComponent(input.name)}`, {
    method: 'POST',
    body: JSON.stringify({
      Image: image,
      Cmd: defaultCmd,
      Env: input.env ?? [],
      ExposedPorts: exposedPorts,
      HostConfig: {
        Memory: Math.max(128, input.memoryMb) * 1024 * 1024,
        NanoCpus: Math.max(250_000_000, input.nanoCpus),
        PortBindings: portBindings,
        RestartPolicy: { Name: 'unless-stopped' },
      },
    }),
  });

  if (!created?.Id) throw new DockerEngineError('Docker daemon không trả về container ID.', 502);

  await dockerJson(node, `/containers/${encodeURIComponent(created.Id)}/start`, { method: 'POST' });
  const rawInfo = await dockerJson<Record<string, any>>(node, `/containers/${encodeURIComponent(created.Id)}/json`);
  const inspect = await inspectDockerContainer(node, created.Id);
  let hostPort: number | undefined;
  if (input.port) {
    const portKey = `${input.port}/tcp`;
    const mapped = rawInfo?.NetworkSettings?.Ports?.[portKey]?.[0]?.HostPort;
    if (mapped && /^\d+$/.test(String(mapped))) hostPort = Number(mapped);
  }
  return { containerId: created.Id, ipAddress: inspect.ipAddress, hostPort };
}

export async function inspectDockerContainer(node: InfraNode, containerId: string): Promise<DockerContainerStatus> {
  const info = await dockerJson<Record<string, any>>(node, `/containers/${encodeURIComponent(containerId)}/json`);
  const stateObj = info?.State ?? {};
  const netSettings = info?.NetworkSettings ?? {};
  const networks = netSettings.Networks && typeof netSettings.Networks === 'object'
    ? Object.values(netSettings.Networks as Record<string, { IPAddress?: string }>)
    : [];
  const ipAddress = String(netSettings.IPAddress || networks.find((n) => n?.IPAddress)?.IPAddress || '');

  let cpuPercent = 0;
  let memoryUsedBytes = 0;
  let memoryLimitBytes = Number(info?.HostConfig?.Memory ?? 0);
  let netRxBytes = 0;
  let netTxBytes = 0;

  if (stateObj.Running) {
    try {
      const stats = await dockerJson<Record<string, any>>(
        node,
        `/containers/${encodeURIComponent(containerId)}/stats?stream=false`,
        {},
        8_000,
      );
      const cpuDelta = Number(stats?.cpu_stats?.cpu_usage?.total_usage ?? 0) - Number(stats?.precpu_stats?.cpu_usage?.total_usage ?? 0);
      const sysDelta = Number(stats?.cpu_stats?.system_cpu_usage ?? 0) - Number(stats?.precpu_stats?.system_cpu_usage ?? 0);
      const cpus = Number(stats?.cpu_stats?.online_cpus || stats?.cpu_stats?.cpu_usage?.percpu_usage?.length || 1);
      if (cpuDelta > 0 && sysDelta > 0) {
        cpuPercent = Math.round(((cpuDelta / sysDelta) * cpus * 100) * 100) / 100;
      }
      memoryUsedBytes = Number(stats?.memory_stats?.usage ?? 0);
      if (stats?.networks && typeof stats.networks === 'object') {
        for (const iface of Object.values(stats.networks as Record<string, { rx_bytes?: number; tx_bytes?: number }>)) {
          netRxBytes += Number(iface?.rx_bytes ?? 0);
          netTxBytes += Number(iface?.tx_bytes ?? 0);
        }
      }
    } catch {}
  }

  let hostPort: number | undefined;
  let containerPort: number | undefined;
  const portMap = netSettings.Ports && typeof netSettings.Ports === 'object' ? netSettings.Ports : {};
  for (const [key, bindings] of Object.entries(portMap as Record<string, Array<{ HostPort?: string }> | null>)) {
    const mapped = bindings?.[0]?.HostPort;
    if (mapped && /^\d+$/.test(String(mapped))) {
      hostPort = Number(mapped);
      containerPort = Number.parseInt(key, 10) || undefined;
      break;
    }
  }

  return {
    hostPort,
    containerPort,
    id: String(info?.Id ?? containerId),
    name: String(info?.Name ?? '').replace(/^\/+/, ''),
    state: (stateObj.Status as DockerContainerStatus['state']) || 'unknown',
    statusText: String(stateObj.Status ?? 'unknown'),
    startedAt: String(stateObj.StartedAt ?? ''),
    image: String(info?.Config?.Image ?? ''),
    ipAddress,
    cpuPercent,
    memoryUsedBytes,
    memoryLimitBytes,
    netRxBytes,
    netTxBytes,
  };
}

export async function runDockerContainerPower(
  node: InfraNode,
  containerId: string,
  action: 'start' | 'stop' | 'restart' | 'kill',
): Promise<void> {
  await dockerJson(node, `/containers/${encodeURIComponent(containerId)}/${action}`, { method: 'POST' });
}

function decodeDockerStream(buffer: Uint8Array): string {
  const chunks: string[] = [];
  const decoder = new TextDecoder();
  let offset = 0;
  let stripped = false;
  while (offset + 8 <= buffer.length) {
    const streamType = buffer[offset];
    if (streamType > 2 || buffer[offset + 1] !== 0 || buffer[offset + 2] !== 0 || buffer[offset + 3] !== 0) break;
    const len = (buffer[offset + 4] << 24) | (buffer[offset + 5] << 16) | (buffer[offset + 6] << 8) | buffer[offset + 7];
    if (len < 0 || offset + 8 + len > buffer.length) break;
    chunks.push(decoder.decode(buffer.subarray(offset + 8, offset + 8 + len)));
    offset += 8 + len;
    stripped = true;
  }
  return stripped ? chunks.join('') : decoder.decode(buffer);
}

export async function getDockerContainerLogs(node: InfraNode, containerId: string, tail = 120): Promise<string> {
  const safeTail = Math.max(10, Math.min(500, Math.floor(tail)));
  const response = await dockerFetch(
    node,
    `/containers/${encodeURIComponent(containerId)}/logs?stdout=true&stderr=true&tail=${safeTail}&timestamps=true`,
  );
  if (!response.ok) {
    throw new DockerEngineError(`Không đọc được logs container (${response.status}).`, 502);
  }
  return decodeDockerStream(new Uint8Array(await response.arrayBuffer()));
}

export async function execDockerContainerCommand(
  node: InfraNode,
  containerId: string,
  command: string,
): Promise<{ output: string }> {
  const clean = command.trim();
  if (!clean || clean.length > 500) {
    throw new DockerEngineError('Lệnh cần từ 1 đến 500 ký tự.', 400);
  }
  const exec = await dockerJson<{ Id: string }>(
    node,
    `/containers/${encodeURIComponent(containerId)}/exec`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        AttachStdout: true,
        AttachStderr: true,
        Cmd: ['/bin/sh', '-c', clean],
      }),
    },
    10_000,
  );
  const res = await dockerFetch(
    node,
    `/exec/${encodeURIComponent(exec.Id)}/start`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ Detach: false, Tty: false }),
    },
    15_000,
  );
  if (!res.ok) {
    throw new DockerEngineError(`Không thực thi được lệnh trong container (${res.status}).`, 502);
  }
  return { output: decodeDockerStream(new Uint8Array(await res.arrayBuffer())) };
}

export function cleanContainerPath(rawPath: string, fallback = '/root'): string {
  const trimmed = (rawPath || '').trim().replace(/\\/g, '/');
  if (!trimmed || trimmed === '/') return trimmed || fallback;
  const parts = trimmed.split('/').filter((p) => p && p !== '.' && p !== '..');
  return '/' + parts.join('/');
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface DockerFileEntry {
  name: string;
  isDir: boolean;
  size: string;
  perms: string;
  modified?: string;
}

export async function listDockerFiles(
  node: InfraNode,
  containerId: string,
  dirPath: string,
): Promise<{ path: string; entries: DockerFileEntry[] }> {
  const cleanDir = cleanContainerPath(dirPath, '/root');
  const q = shellQuote(cleanDir);
  const { output } = await execDockerContainerCommand(
    node,
    containerId,
    `if [ -d ${q} ]; then ls -la --time-style=full-iso ${q} 2>/dev/null || ls -la ${q}; else echo "__NOT_DIR__"; fi`,
  );
  if (output.includes('__NOT_DIR__')) {
    throw new DockerEngineError('Thư mục không tồn tại.', 404);
  }
  const entries: DockerFileEntry[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('total ')) continue;
    const match = line.match(/^([dlrwxstST-]{10,})\s+\d+\s+\S+\s+\S+\s+(\S+)\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})(?:\.\d+)?\s+\S+\s+(.+)$/)
      ?? line.match(/^([dlrwxstST-]{10,})\s+\d+\s+\S+\s+\S+\s+(\S+)\s+\S+\s+\S+\s+\S+\s+(.+)$/);
    if (!match) continue;
    const perms = match[1]; const size = match[2];
    const modified = match.length > 5 ? `${match[3]}T${match[4]}` : undefined;
    const rawName = match[match.length - 1];
    const name = rawName.split(' -> ')[0].trim();
    if (name === '.' || name === '..') continue;
    entries.push({
      name,
      isDir: perms.startsWith('d'),
      size,
      perms,
      modified,
    });
  }
  entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
  return { path: cleanDir, entries };
}

export async function readDockerFile(node: InfraNode, containerId: string, filePath: string): Promise<{ path: string; content: string }> {
  const clean = cleanContainerPath(filePath);
  const q = shellQuote(clean);
  const { output } = await execDockerContainerCommand(
    node,
    containerId,
    `if [ -f ${q} ]; then head -c 262144 ${q}; else echo "__NOT_FILE__"; fi`,
  );
  if (output.trim() === '__NOT_FILE__') {
    throw new DockerEngineError('Tệp không tồn tại.', 404);
  }
  return { path: clean, content: output };
}

export async function writeDockerFile(node: InfraNode, containerId: string, filePath: string, content: string): Promise<{ path: string }> {
  const clean = cleanContainerPath(filePath);
  if (clean === '/') throw new DockerEngineError('Đường dẫn tệp không hợp lệ.', 400);
  const parent = clean.slice(0, clean.lastIndexOf('/')) || '/';
  const b64 = Buffer.from(content, 'utf8').toString('base64');
  await execDockerContainerCommand(
    node,
    containerId,
    `mkdir -p ${shellQuote(parent)} && echo ${shellQuote(b64)} | base64 -d > ${shellQuote(clean)}`,
  );
  return { path: clean };
}

export async function mkdirDockerPath(node: InfraNode, containerId: string, dirPath: string): Promise<{ path: string }> {
  const clean = cleanContainerPath(dirPath);
  if (clean === '/') throw new DockerEngineError('Đường dẫn thư mục không hợp lệ.', 400);
  await execDockerContainerCommand(node, containerId, `mkdir -p ${shellQuote(clean)}`);
  return { path: clean };
}

export async function deleteDockerPath(node: InfraNode, containerId: string, targetPath: string): Promise<{ deleted: true }> {
  const clean = cleanContainerPath(targetPath);
  if (clean === '/' || clean === '/root' || clean === '/app' || clean.split('/').filter(Boolean).length < 1) {
    throw new DockerEngineError('Không thể xóa thư mục gốc hệ thống.', 400);
  }
  await execDockerContainerCommand(node, containerId, `rm -rf ${shellQuote(clean)}`);
  return { deleted: true };
}
