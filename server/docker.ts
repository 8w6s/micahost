import { connect as netConnect, type Socket } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { createHash } from 'node:crypto';
import type { InfraNode } from './shop';
import { isMetadataOrLinkLocalHost, isPlainHttpPrivateHost } from './ip-ranges';
import { validateInfraEndpoint } from './infra-endpoint';
import { assertProvisionImageAllowed } from './image-pinning';
import { isDangerousEnvKey } from './dangerous-env';

/** Hard caps so a hostile/buggy container can never OOM the panel (C2). */
export const DOCKER_OUTPUT_CAP_BYTES = 256 * 1024;
export const DOCKER_JSON_CAP_BYTES = 2 * 1024 * 1024;
export const DOCKER_FILE_CAP_BYTES = 1024 * 1024;
const TRUNCATED_MARKER = '\n[Mica: output truncated at 256KB]';

/** Read a response body storing at most maxBytes; cancels the stream past
 *  the cap instead of buffering unbounded output into panel RAM. */
export async function readResponseCapped(
  response: Response,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!response.body) return { bytes: new Uint8Array(), truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    if (total + value.length > maxBytes) {
      const keep = maxBytes - total;
      if (keep > 0) chunks.push(value.subarray(0, keep));
      total = maxBytes;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    total += value.length;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return { bytes, truncated };
}

/** Drain a response discarding bytes (image pull progress) without storing. */
async function drainResponse(response: Response): Promise<void> {
  if (!response.body) return;
  const reader = response.body.getReader();
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
  }
}

/** Scan a Docker pull progress stream for in-stream errors without
 *  buffering it (M5): the daemon reports pull failures with HTTP 200. */
export async function scanDockerPullStream(
  body: ReadableStream<Uint8Array> | null,
): Promise<string | null> {
  if (!body) return null;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  const checkLine = (line: string): string | null => {
    if (!line.includes('"error"') && !line.includes('"errorDetail"')) return null;
    try {
      const parsed = JSON.parse(line) as { error?: string; errorDetail?: { message?: string } };
      const message = parsed.error ?? parsed.errorDetail?.message;
      return message ? String(message).slice(0, 300) : null;
    } catch {
      return null;
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    pending += decoder.decode(value, { stream: true });
    let nl = pending.indexOf('\n');
    while (nl !== -1) {
      const found = checkLine(pending.slice(0, nl));
      if (found) {
        await reader.cancel().catch(() => {});
        return found;
      }
      pending = pending.slice(nl + 1);
      nl = pending.indexOf('\n');
    }
    if (pending.length > 1024 * 1024) pending = pending.slice(-4096);
  }
  pending += decoder.decode();
  return checkLine(pending);
}

/** Per-container bridge name (M5): long names get a hash suffix instead
 *  of plain truncation, so two services sharing a 59-char prefix cannot
 *  collide onto one bridge and lose network isolation. */
export function dockerNetworkName(containerName: string): string {
  const full = `mica-${containerName}`;
  if (full.length <= 64) return full;
  const hash = createHash('sha256').update(containerName).digest('hex').slice(0, 16);
  return `${full.slice(0, 47)}-${hash}`;
}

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
  /** Hunt72: false when the stats read failed on a running container —
   *  the zero fields are then unknown, not a real 0% / 0 B reading. */
  statsAvailable?: boolean;
  hostPort?: number;
  containerPort?: number;
  /** Every published mapping, primary first when the caller knows it. */
  ports?: Array<{ containerPort: number; protocol: 'tcp' | 'udp'; hostPort: number }>;
  restartCount?: number;
}

async function dockerFetch(node: InfraNode, path: string, init: RequestInit = {}, timeoutMs = 15_000): Promise<Response> {
  // Same endpoint law as saveInfraNode/agentFetch: a legacy/manual DB
  // row must not aim the bearer token at a metadata literal or a
  // plain-http public host. Redirects stay 'error' below.
  let endpoint: string;
  try {
    endpoint = validateInfraEndpoint('docker', node.endpoint);
  } catch (error) {
    throw new DockerEngineError(error instanceof Error ? error.message : 'Endpoint Docker node không hợp lệ.', 500);
  }
  const headers = new Headers(init.headers);
  if (node.auth_token) {
    if (/[\s\u0000-\u001f\u007f]/.test(node.auth_token)) throw new DockerEngineError('Token Docker node không hợp lệ.', 500);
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
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  };

  if (endpoint.startsWith('unix://')) {
    fetchOpts.unix = endpoint.slice('unix://'.length);
    url = `http://localhost${path}`;
  } else if (endpoint.startsWith('npipe://')) {
    fetchOpts.unix = endpoint.slice('npipe://'.length);
    url = `http://localhost${path}`;
  } else if (/^https?:\/\//i.test(endpoint)) {
    /* Re-validate at fetch time like agentFetch: saveInfraNode checks
       on write, but a legacy/manual DB row must not aim the node
       bearer token at a metadata host or a public plain-http host. */
    let parsed: URL;
    try { parsed = new URL(endpoint); } catch {
      throw new DockerEngineError('Endpoint Docker node không hợp lệ.', 500);
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (parsed.username || parsed.password || parsed.search || parsed.hash
      || (parsed.pathname !== '/' && parsed.pathname !== '')
      || isMetadataOrLinkLocalHost(host)
      || (parsed.protocol === 'http:' && !isPlainHttpPrivateHost(host))) {
      throw new DockerEngineError('Endpoint Docker node không hợp lệ.', 500);
    }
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
  const { bytes, truncated } = await readResponseCapped(response, DOCKER_JSON_CAP_BYTES);
  if (truncated) throw new DockerEngineError('Phản hồi Docker daemon vượt giới hạn kích thước.', 502);
  const raw = new TextDecoder().decode(bytes);
  if (!response.ok) {
    let detail = `Docker API trả về mã ${response.status}.`;
    try {
      const parsed = JSON.parse(raw) as { message?: string };
      if (parsed?.message) detail = String(parsed.message).replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 300);
    } catch {}
    throw new DockerEngineError(detail, response.status >= 500 ? 502 : response.status);
  }
  if (!raw) return null as T;
  return JSON.parse(raw) as T;
}

/** Drivers where Docker honours HostConfig.StorageOpt.size. overlay2 only
 *  works on an xfs backing filesystem mounted with pquota — /info exposes
 *  the backing fs but not the mount option, so creation still falls back
 *  to no-quota if the daemon rejects the option (see below). */
const STORAGE_OPT_DRIVERS = new Set(['overlay2', 'btrfs', 'zfs', 'devicemapper']);

export function dockerStorageOptSupported(info: unknown): { supported: boolean; reason: string } {
  if (!info || typeof info !== 'object') return { supported: false, reason: 'no /info' };
  const record = info as Record<string, unknown>;
  const driver = String(record.Driver ?? '').toLowerCase();
  if (!STORAGE_OPT_DRIVERS.has(driver)) return { supported: false, reason: `driver ${driver || 'unknown'}` };
  if (driver === 'overlay2') {
    const status = Array.isArray(record.DriverStatus) ? record.DriverStatus : [];
    const backing = status.find((row) => Array.isArray(row) && String(row[0]).toLowerCase().includes('backing filesystem'));
    const fs = backing ? String(backing[1]).toLowerCase() : '';
    if (fs && fs !== 'xfs') return { supported: false, reason: `overlay2 on ${fs} (needs xfs+pquota)` };
  }
  return { supported: true, reason: driver };
}

/** Disk quota resolution: plan disk by default; MICAHOST_DOCKER_DISK_MB
 *  overrides the size, MICAHOST_DOCKER_DISK_QUOTA=off disables entirely,
 *  =force applies StorageOpt without the driver check. */
export function resolveDiskQuotaMb(inputDiskMb: number | undefined, env: Record<string, string | undefined> = process.env): { diskMb: number; force: boolean } {
  const mode = (env.MICAHOST_DOCKER_DISK_QUOTA ?? '').trim().toLowerCase();
  if (mode === 'off' || mode === '0' || mode === 'false') return { diskMb: 0, force: false };
  const override = Number(env.MICAHOST_DOCKER_DISK_MB || 0);
  const diskMb = Number.isFinite(override) && override > 0 ? override : (inputDiskMb ?? 0);
  return { diskMb: Math.max(0, Math.floor(diskMb)), force: mode === 'force' };
}

export function validateDockerLimits(memoryMb: number, nanoCpus: number): { memoryBytes: number; nanoCpus: number } {
  if (!Number.isFinite(memoryMb) || memoryMb <= 0 || memoryMb > 1024 * 1024) {
    throw new DockerEngineError('Giới hạn RAM container không hợp lệ.', 400);
  }
  if (!Number.isFinite(nanoCpus) || nanoCpus <= 0 || nanoCpus > 512e9) {
    throw new DockerEngineError('Giới hạn CPU container không hợp lệ.', 400);
  }
  return { memoryBytes: Math.max(1, Math.round(memoryMb)) * 1024 * 1024, nanoCpus: Math.max(1, Math.round(nanoCpus)) };
}

/** Extra container hardening for the code/tool line (server/code-hosting.ts
 *  buildCodeContainerLimits). Game/web provisioning leaves this unset and
 *  keeps the previous defaults. */
export interface DockerHardening {
  user: string;
  readonlyRootfs: boolean;
  tmpfs: Record<string, string>;
  pidsLimit: number;
  capAdd: string[];
  restartPolicy: { Name: string; MaximumRetryCount?: number };
  ulimits: Array<{ Name: string; Soft: number; Hard: number }>;
  labels: Record<string, string>;
  /** Round5 tier ceilings (code-hosting buildCodeContainerLimits). */
  maxCpuPercent?: number;
  maxRamMb?: number;
  maxDiskMb?: number;
  shmSizeMb?: number;
  publishPort?: number | null;
}

/** Round5: docker-direct is an enforcement point for the code line,
 *  so it validates the hardening fragment against the requested
 *  resources before any daemon call — before this, catalog cpu/ram
 *  text (or a buggy caller) could provision a Free-tier bot with
 *  64 cores / 64 GB / 1 TB disk and extra published ports, with only
 *  pids/egress labels coming from the tier. */
export function assertDockerHardeningCaps(input: {
  memoryMb: number; nanoCpus: number; diskMb?: number;
  ports?: Array<{ containerPort: number; protocol: 'tcp' | 'udp' }>;
  port?: number; hardening?: DockerHardening;
}): void {
  const h = input.hardening;
  if (!h) return;
  const fail = (msg: string) => {
    throw new DockerEngineError(`Giới hạn code/tool (tier) bị vượt: ${msg}`, 400);
  };
  if (h.user !== '10001:10001') fail('user phải là 10001:10001');
  if (!h.readonlyRootfs) fail('rootfs phải chỉ đọc');
  if (h.capAdd.length) fail('không được thêm capability');
  if (!Number.isInteger(h.pidsLimit) || h.pidsLimit < 16 || h.pidsLimit > 512) fail('pidsLimit ngoài khoảng tier');
  if (h.maxRamMb !== undefined && input.memoryMb > h.maxRamMb) fail(`RAM ${input.memoryMb}MB > trần gói ${h.maxRamMb}MB`);
  if (h.maxCpuPercent !== undefined && input.nanoCpus > (h.maxCpuPercent / 100) * 1e9) {
    fail(`CPU vượt trần gói ${h.maxCpuPercent}%`);
  }
  if (h.maxDiskMb !== undefined && (input.diskMb ?? 0) > h.maxDiskMb) {
    fail(`disk ${input.diskMb}MB > trần gói ${h.maxDiskMb}MB`);
  }
  const portCount = input.ports?.length ?? (input.port ? 1 : 0);
  if (portCount > 1) fail('gói code/tool chỉ mở tối đa một cổng');
  if (h.publishPort === null && portCount > 0) fail('egg outbound-only không mở cổng vào');
  for (const u of h.ulimits) {
    if (u.Name === 'nofile' && (u.Hard > 4096 || u.Soft > u.Hard)) fail('nofile vượt trần tier');
  }
}

export async function provisionDockerContainer(
  node: InfraNode,
  input: {
    name: string;
    image: string;
    memoryMb: number;
    nanoCpus: number;
    port?: number;
    /** Bughunt46: every egg port to publish (primary first, UDP
     *  included). Falls back to the single TCP `port` when unset. */
    ports?: Array<{ containerPort: number; protocol: 'tcp' | 'udp' }>;
    env?: string[];
    cmd?: string[];
    /** Plan disk quota in MB, enforced by default when the node storage
     *  driver supports StorageOpt.size (overlay2+xfs pquota, btrfs, zfs,
     *  devicemapper); silently skipped on other drivers so provisioning
     *  never breaks. See resolveDiskQuotaMb for env overrides. */
    diskMb?: number;
    /** Egg stop command; "^C" sets StopSignal=SIGINT at create (M3). */
    stopCommand?: string;
    hardening?: DockerHardening;
    /** Game/code provisioning: digest pin mandatory (version tag is
     *  not enough). Registry allowlist applies regardless. */
    requireDigestPin?: boolean;
  },
): Promise<{ containerId: string; ipAddress: string; hostPort?: number; ports: Array<{ containerPort: number; protocol: 'tcp' | 'udp'; hostPort: number }>; diskQuotaEnforced: boolean }> {
  const image = input.image.trim();
  if (!image) throw new DockerEngineError('Thiếu tên Docker image.', 400);
  assertDockerHardeningCaps(input);
  // Supply-chain gate, last line on the Docker-direct driver:
  // allowlisted registry always; digest pin for game/code.
  try {
    assertProvisionImageAllowed(image, { requireDigest: input.requireDigestPin });
  } catch (error) {
    throw new DockerEngineError(error instanceof Error ? error.message : 'Docker image bị chặn.', 400);
  }
  // Dangerous-env last line: loader hooks never reach the container.
  // STARTUP is provisioning-set (already shell-quoted), keep it.
  const safeEnv = (input.env ?? []).filter((entry) => {
    const eq = entry.indexOf('=');
    const key = eq > 0 ? entry.slice(0, eq) : entry;
    return key === 'STARTUP' || !isDangerousEnvKey(key);
  });

  /* Kéo image trước khi tạo container để tránh lỗi 404 No such image trên daemon mới.
     M5: large game images on a fresh node need minutes (match the agent's
     pull timeout), and in-stream pull errors must not silently provision
     a stale cached image. */
  const pullTimeoutMs = Math.max(
    45_000,
    Math.min(3_600_000, Number(process.env.MICAHOST_DOCKER_PULL_TIMEOUT_MS) || 600_000),
  );
  const pullRes = await dockerFetch(
    node,
    `/images/create?fromImage=${encodeURIComponent(image)}`,
    { method: 'POST' },
    pullTimeoutMs,
  );
  if (!pullRes.ok) {
    const { bytes } = await readResponseCapped(pullRes, 8192);
    const errText = new TextDecoder().decode(bytes);
    throw new DockerEngineError(`Không pull được image ${image}: ${errText.slice(0, 140)}`, 502);
  }
  const pullError = await scanDockerPullStream(pullRes.body);
  if (pullError) {
    throw new DockerEngineError(`Không pull được image ${image}: ${pullError.slice(0, 200)}`, 502);
  }

  const defaultCmd = input.cmd ?? (
    /^(ubuntu|debian|alpine|almalinux|rockylinux|python|node|oven\/bun)/i.test(image)
      ? ['/bin/sh', '-c', 'while true; do sleep 3600; done']
      : undefined
  );
  const portSpecs = (input.ports?.length
    ? input.ports
    : input.port ? [{ containerPort: input.port, protocol: 'tcp' as const }] : []
  ).filter((spec, index, all) => Number.isInteger(spec.containerPort) && spec.containerPort >= 1 && spec.containerPort <= 65535 && (spec.protocol === 'tcp' || spec.protocol === 'udp')
    && all.findIndex((s) => s.containerPort === spec.containerPort && s.protocol === spec.protocol) === index)
    .slice(0, 16);
  const exposedPorts = portSpecs.length
    ? Object.fromEntries(portSpecs.map((spec) => [`${spec.containerPort}/${spec.protocol}`, {}]))
    : undefined;
  const portBindings = portSpecs.length
    ? Object.fromEntries(portSpecs.map((spec) => [`${spec.containerPort}/${spec.protocol}`, [{ HostPort: '' }]]))
    : undefined;
  // Bughunt50: exact advertised limit — a hidden 128 MB / 0.25-core
  // floor sold a different cap than the plan page (code Free is
  // 0.1 vCPU). Only guard against a non-positive value.
  const { memoryBytes, nanoCpus } = validateDockerLimits(input.memoryMb, input.nanoCpus);
  const quota = resolveDiskQuotaMb(input.diskMb);
  let diskMb = quota.diskMb;
  if (diskMb > 0 && !quota.force) {
    try {
      const info = await dockerJson<Record<string, unknown>>(node, '/info', {}, 5_000);
      const check = dockerStorageOptSupported(info);
      if (!check.supported) {
        console.warn(`docker: disk quota skipped on ${node.name} (${check.reason}); set MICAHOST_DOCKER_DISK_QUOTA=force to apply anyway`);
        diskMb = 0;
      }
    } catch {
      // Cannot confirm support: skip the quota rather than fail provisioning.
      diskMb = 0;
    }
  }

  /* Dedicated bridge per container so customers cannot see each other on
     the shared default bridge (H2). A 409 means a previous attempt already
     created it — reuse it. Any other failure aborts provisioning: silently
     falling back to the shared default bridge would drop per-customer
     network isolation without anyone noticing. */
  const networkName = dockerNetworkName(input.name);
  let networkCreated = false;
  try {
    await dockerJson<{ Id: string }>(node, '/networks/create', {
      method: 'POST',
      body: JSON.stringify({
        Name: networkName,
        Driver: 'bridge',
        Labels: { 'mica.managed': 'true' },
      }),
    }, 10_000);
    networkCreated = true;
  } catch (error) {
    if (!(error instanceof DockerEngineError) || error.status !== 409) throw error;
    const existingNet = await dockerJson<Record<string, any>>(
      node, `/networks/${encodeURIComponent(networkName)}`, {}, 10_000,
    ).catch(() => null);
    if (!existingNet || existingNet.Driver !== 'bridge'
      || existingNet.Labels?.['mica.managed'] !== 'true') {
      throw new DockerEngineError('Mạng container trùng tên nhưng không thuộc Micahost.', 409);
    }
  }

  const createContainer = async (withQuota: boolean) => {
    return dockerJson<{ Id: string }>(node, `/containers/create?name=${encodeURIComponent(input.name)}`, {
      method: 'POST',
      body: JSON.stringify({
        Image: image,
        Cmd: defaultCmd,
        Env: safeEnv,
        ExposedPorts: exposedPorts,
        /* Console commands go to the server process stdin via attach (C1),
           never through a shell exec. StdinOnce=false keeps stdin open
           across attach sessions. */
        OpenStdin: true,
        AttachStdin: true,
        StdinOnce: false,
        Tty: false,
        ...(isInterruptStopCommand(input.stopCommand) ? { StopSignal: 'SIGINT' } : {}),
        ...(input.hardening && /^[a-z_][a-z0-9_-]*(?::[a-z_][a-z0-9_-]*)?$|^[0-9]+(?::[0-9]+)?$/i.test(input.hardening.user) ? { User: input.hardening.user } : {}),
        Labels: {
          'mica.managed': 'true',
          'mica.name': input.name,
          ...(isInterruptStopCommand(input.stopCommand) ? { 'mica.stop-signal': 'SIGINT' } : {}),
          // Identity labels are authoritative here too: mica.server/
          // mica.installer are the agent's resolution keys, so a
          // docker-direct container must not plant them either.
          ...Object.fromEntries(Object.entries(input.hardening?.labels ?? {}).filter(([k]) => !['mica.managed', 'mica.name', 'mica.stop-signal', 'mica.server', 'mica.installer'].includes(k.toLowerCase()))),
        },
        HostConfig: {
          Memory: memoryBytes,
          /* No extra swap beyond the RAM limit. */
          MemorySwap: memoryBytes,
          NanoCpus: nanoCpus,
          /* Fork-bomb guard, log rotation, capability drop (H2). Minimal
             CapAdd keeps common entrypoints working (chown + drop to the
             app user, bind low ports for web images). */
          PidsLimit: input.hardening && Number.isFinite(input.hardening.pidsLimit) && input.hardening.pidsLimit > 0 ? Math.min(512, Math.floor(input.hardening.pidsLimit)) : 512,
          CapDrop: ['ALL'],
          CapAdd: input.hardening
            ? input.hardening.capAdd.filter((cap) => ['CHOWN','SETUID','SETGID','DAC_OVERRIDE','FOWNER','NET_BIND_SERVICE','KILL','AUDIT_WRITE'].includes(cap))
            : ['CHOWN', 'SETUID', 'SETGID', 'DAC_OVERRIDE', 'FOWNER', 'NET_BIND_SERVICE'],
          SecurityOpt: ['no-new-privileges:true'],
          Privileged: false,
          ...(input.hardening
            ? {
                ReadonlyRootfs: input.hardening.readonlyRootfs,
                Tmpfs: input.hardening.tmpfs,
                // Round5: bound /dev/shm by the tier tmpfs budget,
                // reap zombies (pids), deprioritize disk IO vs game.
                ShmSize: Math.min(64, input.hardening.shmSizeMb ?? 64) * 1024 * 1024,
                Init: true,
                BlkioWeight: 100,
              }
            : {}),
          LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
          Ulimits: input.hardening?.ulimits ?? [{ Name: 'nofile', Soft: 4096, Hard: 8192 }],
          ...(withQuota && diskMb > 0 ? { StorageOpt: { size: `${diskMb}m` } } : {}),
          NetworkMode: networkName,
          PortBindings: portBindings,
          RestartPolicy: input.hardening?.restartPolicy ?? { Name: 'unless-stopped' },
        },
        NetworkingConfig: { EndpointsConfig: { [networkName]: {} } },
      }),
    });
  };
  let created: { Id: string };
  let quotaApplied = diskMb > 0;
  const createWithQuotaFallback = async (): Promise<{ Id: string }> => {
    try {
      return await createContainer(true);
    } catch (error) {
      // overlay2 on xfs without the pquota mount option passes the /info
      // check but the daemon rejects StorageOpt.size at create time. Retry
      // once without the quota instead of failing the whole provision —
      // but report diskQuotaEnforced=false so the caller can surface it.
      const message = error instanceof Error ? error.message.toLowerCase() : '';
      if (diskMb <= 0 || !/(storage|quota|pquota|size)/.test(message)) throw error;
      console.warn(`docker: daemon rejected disk quota on ${node.name} (${error instanceof Error ? error.message : 'unknown'}); retrying without quota`);
      quotaApplied = false;
      return createContainer(false);
    }
  };
  try {
    created = await createWithQuotaFallback();
  } catch (error) {
    /* Idempotent retry: the deterministic name conflicts with an orphan
       from a previous partial attempt. Remove that container (only when
       it carries our managed label, or is a legacy unlabeled container
       with exactly our deterministic name) and create fresh. */
    if (!(error instanceof DockerEngineError) || error.status !== 409) {
      // M5: do not leak the bridge when provisioning fails before create.
      if (networkCreated) {
        await dockerJson(node, `/networks/${encodeURIComponent(networkName)}`, { method: 'DELETE' }, 10_000)
          .catch(() => {});
      }
      throw error;
    }
    const existing = await dockerJson<Record<string, any>>(
      node, `/containers/${encodeURIComponent(input.name)}/json`, {}, 10_000,
    ).catch(() => null);
    const labels = existing?.Config?.Labels ?? {};
    if (!existing?.Id || labels['mica.managed'] !== 'true' || labels['mica.name'] !== input.name) {
      throw error;
    }
    await dockerJson(node, `/containers/${encodeURIComponent(existing.Id)}?force=1&v=0`, { method: 'DELETE' }, 30_000);
    created = await createWithQuotaFallback();
  }
  if (!created?.Id) throw new DockerEngineError('Docker daemon không trả về container ID.', 502);

  try {
    await dockerJson(node, `/containers/${encodeURIComponent(created.Id)}/start`, { method: 'POST' })
      .catch((error: unknown) => {
        if (error instanceof DockerEngineError && error.status === 304) return;
        throw error;
      });
    let rawInfo: Record<string, any> | null = null;
    let inspect: DockerContainerStatus | null = null;
    let lastInspectError: unknown = null;
    for (let attempt = 0; attempt < 3 && (!rawInfo || !inspect); attempt++) {
      try {
        rawInfo = await dockerJson<Record<string, any>>(node, `/containers/${encodeURIComponent(created.Id)}/json`);
        inspect = await inspectDockerContainer(node, created.Id);
      } catch (error) {
        lastInspectError = error;
        if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
      }
    }
    if (!rawInfo || !inspect) throw lastInspectError ?? new DockerEngineError('Không đọc được container vừa tạo.', 502);
    const ports = portSpecs.flatMap((spec) => {
      const mapped = rawInfo?.NetworkSettings?.Ports?.[`${spec.containerPort}/${spec.protocol}`]?.[0]?.HostPort;
      return mapped && /^\d+$/.test(String(mapped))
        ? [{ ...spec, hostPort: Number(mapped) }] : [];
    });
    return {
      containerId: created.Id, ipAddress: inspect.ipAddress,
      hostPort: ports[0]?.hostPort, ports, diskQuotaEnforced: quotaApplied,
    };
  } catch (error) {
    /* Partial failure must not leave an orphan that dead-ends the retry
       on a name conflict. */
    await dockerJson(node, `/containers/${encodeURIComponent(created.Id)}?force=1&v=0`, { method: 'DELETE' }, 30_000)
      .catch(() => {});
    if (networkCreated) {
      await dockerJson(node, `/networks/${encodeURIComponent(networkName)}`, { method: 'DELETE' }, 10_000)
        .catch(() => {});
    }
    throw error;
  }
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
  let statsAvailable = true;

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
      // Hunt72: same semantics as the Mica Agent (agent/agent.ts
      // computeStats): usage minus inactive page cache. Raw usage
      // counts reclaimable cache, so the panel RAM/peak overstated
      // the working set and disagreed between Docker/agent nodes.
      const memDetail = stats?.memory_stats?.stats ?? {};
      const cache = Number(memDetail.inactive_file ?? memDetail.total_inactive_file ?? memDetail.cache ?? 0);
      memoryUsedBytes = Math.max(0, Number(stats?.memory_stats?.usage ?? 0) - (Number.isFinite(cache) ? cache : 0));
      if (stats?.networks && typeof stats.networks === 'object') {
        for (const iface of Object.values(stats.networks as Record<string, { rx_bytes?: number; tx_bytes?: number }>)) {
          netRxBytes += Number(iface?.rx_bytes ?? 0);
          netTxBytes += Number(iface?.tx_bytes ?? 0);
        }
      }
    } catch {
      // Hunt72: a failed stats read is unknown, not 0. Callers must
      // not chart/sample these zeros (a 0 net counter followed by the
      // real cumulative counter reads as a giant rate spike).
      statsAvailable = false;
    }
  }

  const portMap = netSettings.Ports && typeof netSettings.Ports === 'object' ? netSettings.Ports : {};
  /* Bughunt58: map key order is daemon-defined (Go sorts keys, so a
     Geyser 19132/udp entry precedes the 25565/tcp primary). Sort
     deterministically here; callers that know the egg primary /
     persisted assigned port re-order primary-first via
     orderPublishedPorts (server/mica-agent.ts). */
  const ports = Object.entries(portMap as Record<string, Array<{ HostPort?: string }> | null>)
    .flatMap(([key, bindings]) => {
      const mapped = bindings?.[0]?.HostPort;
      const containerPort = Number.parseInt(key, 10);
      if (!mapped || !/^\d+$/.test(String(mapped)) || !containerPort) return [];
      return [{
        containerPort,
        protocol: (key.endsWith('/udp') ? 'udp' : 'tcp') as 'tcp' | 'udp',
        hostPort: Number(mapped),
      }];
    })
    .sort((a, b) => a.containerPort - b.containerPort
      || (a.protocol === b.protocol ? 0 : a.protocol === 'tcp' ? -1 : 1));
  const hostPort = ports[0]?.hostPort;
  const containerPort = ports[0]?.containerPort;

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
    statsAvailable,
    ports,
    restartCount: Number(info?.RestartCount ?? 0) || 0,
  };
}

/** Parse a Docker StorageOpt size ("10240m", "10g", bytes) to MB. */
export function parseStorageOptMb(size: unknown): number | null {
  if (typeof size === 'number' && Number.isFinite(size) && size > 0) {
    return Math.round(size / (1024 * 1024));
  }
  if (typeof size !== 'string') return null;
  const match = /^(\d+(?:\.\d+)?)\s*([bkmg])?$/i.exec(size.trim());
  if (!match) return null;
  const value = Number(match[1]);
  const unit = (match[2] ?? 'b').toLowerCase();
  const bytes = unit === 'g' ? value * 1024 ** 3
    : unit === 'm' ? value * 1024 ** 2
    : unit === 'k' ? value * 1024
    : value;
  return Math.round(bytes / (1024 * 1024));
}

/**
 * Apply new CPU/RAM limits to an existing container via the Docker update
 * API (paid plan upgrades). Disk quota (StorageOpt.size) is create-time
 * only in Docker: when the container carries a quota that differs from
 * the new plan, report diskPending so the caller can surface the manual
 * recreate instead of pretending the disk limit changed.
 */
export async function updateDockerContainerLimits(
  node: InfraNode,
  containerId: string,
  limits: { memoryMb: number; nanoCpus: number; diskMb?: number },
): Promise<{ diskPending: boolean; currentDiskMb: number | null }> {
  const { memoryBytes, nanoCpus } = validateDockerLimits(limits.memoryMb, limits.nanoCpus);
  let currentDiskMb: number | null = null;
  if (limits.diskMb !== undefined) {
    const info = await dockerJson<Record<string, any>>(
      node,
      `/containers/${encodeURIComponent(containerId)}/json`,
      {},
      10_000,
    );
    currentDiskMb = parseStorageOptMb(info?.HostConfig?.StorageOpt?.size);
  }
  await dockerJson(node, `/containers/${encodeURIComponent(containerId)}/update`, {
    method: 'POST',
    body: JSON.stringify({
      Memory: memoryBytes,
      /* No extra swap beyond the RAM limit (matches create). */
      MemorySwap: memoryBytes,
      NanoCpus: nanoCpus,
    }),
  });
  const diskPending = limits.diskMb !== undefined && limits.diskMb > 0
    && (currentDiskMb === null || Math.abs(currentDiskMb - Math.round(limits.diskMb)) > 1);
  return { diskPending, currentDiskMb };
}

export async function runDockerContainerPower(
  node: InfraNode,
  containerId: string,
  action: 'start' | 'stop' | 'restart' | 'kill',
): Promise<void> {
  if (action === 'stop' || action === 'restart') {
    // ^C eggs (StopSignal/label set at create) save on SIGINT: interrupt
    // first, wait for exit, Docker stop only as fallback (bughunt14 M3).
    // Covers panel stop/restart and auto-sleep, which funnel here.
    const info = await dockerJson<Record<string, any>>(
      node, `/containers/${encodeURIComponent(containerId)}/json`, {}, 10_000,
    ).catch(() => null);
    const wantsInterrupt = info?.Config?.StopSignal === 'SIGINT'
      || info?.Config?.Labels?.['mica.stop-signal'] === 'SIGINT';
    if (wantsInterrupt && info?.State?.Running) {
      await dockerJson(node, `/containers/${encodeURIComponent(containerId)}/kill?signal=SIGINT`, { method: 'POST' }, 10_000)
        .catch((error: unknown) => {
          if (error instanceof DockerEngineError && (error.status === 304 || error.status === 409)) return;
          throw error;
        });
      const deadline = Date.now() + 10_000;
      let exited = false;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        const fresh = await dockerJson<Record<string, any>>(
          node, `/containers/${encodeURIComponent(containerId)}/json`, {}, 5_000,
        ).catch(() => null);
        if (fresh && !fresh.State?.Running) { exited = true; break; }
      }
      if (!exited) {
        await dockerJson(node, `/containers/${encodeURIComponent(containerId)}/stop?t=10`, { method: 'POST' }, 30_000);
      }
      if (action === 'stop') return;
      await dockerJson(node, `/containers/${encodeURIComponent(containerId)}/start`, { method: 'POST' });
      return;
    }
    await dockerJson(node, `/containers/${encodeURIComponent(containerId)}/${action}?t=10`, { method: 'POST' }, 30_000)
      .catch((error: unknown) => {
        if (error instanceof DockerEngineError && error.status === 304) return;
        throw error;
      });
    return;
  }
  await dockerJson(node, `/containers/${encodeURIComponent(containerId)}/${action}`, { method: 'POST' })
    .catch((error: unknown) => {
      if (error instanceof DockerEngineError && error.status === 304) return;
      throw error;
    });
}

/** Send SIGINT to a container (console-typed ^C on the Docker driver). */
export async function interruptDockerContainer(node: InfraNode, containerId: string): Promise<void> {
  await dockerJson(node, `/containers/${encodeURIComponent(containerId)}/kill?signal=SIGINT`, { method: 'POST' }, 10_000);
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

/**
 * Đợt 24: ownership proof before a force delete by id/name. The
 * container must carry mica.managed=true and an identity label
 * (mica.name from the panel docker driver, mica.server from the
 * agent) matching its own container name. A foreign container that
 * reused a mica-* name is refused, never deleted. Legacy containers
 * without labels are refused too (fail-closed): remove them manually
 * on the node once, or recreate so they gain labels.
 */
export function assertManagedContainerForRemoval(
  info: Record<string, any> | null | undefined,
): void {
  const labels = info?.Config?.Labels ?? {};
  const containerName = String(info?.Name ?? '').replace(/^\//, '');
  const identity = labels['mica.name'] ?? labels['mica.server'];
  if (labels['mica.managed'] !== 'true'
    || typeof identity !== 'string' || !identity
    || (identity !== containerName && `mica-${identity}` !== containerName)) {
    throw new DockerEngineError(
      'Container không có nhãn sở hữu Micahost khớp tên; từ chối xóa để tránh xóa nhầm container lạ. '
      + 'Container cũ chưa có nhãn cần xóa tay trên node hoặc tạo lại để gắn nhãn.', 409);
  }
}

export async function removeDockerContainer(node: InfraNode, containerId: string): Promise<void> {
  // M5: capture the per-container bridge(s) before removal and delete
  // them afterwards, or every deleted service leaks a bridge/subnet
  // until Docker's address pools exhaust. A network still attached to
  // another container refuses deletion (409) and is left alone.
  let networks: string[] = [];
  let info: Record<string, any>;
  try {
    info = await dockerJson<Record<string, any>>(
      node, `/containers/${encodeURIComponent(containerId)}/json`, {}, 10_000,
    );
  } catch (error) {
    // Already gone: nothing to delete. Never fall through to a blind
    // DELETE by name — a foreign container may have taken the name.
    if (error instanceof DockerEngineError && error.status === 404) return;
    throw error;
  }
  assertManagedContainerForRemoval(info);
  const attached = info?.NetworkSettings?.Networks;
  if (attached && typeof attached === 'object') {
    networks = Object.keys(attached).filter((name) => name.startsWith('mica-'));
  }
  try {
    await dockerJson(node, `/containers/${encodeURIComponent(containerId)}?force=true&v=true`, { method: 'DELETE' }, 45_000);
  } catch (error) {
    if (error instanceof DockerEngineError && error.status === 404) return;
    throw error;
  }
  for (const network of networks) {
    await dockerJson(node, `/networks/${encodeURIComponent(network)}`, { method: 'DELETE' }, 10_000)
      .catch(() => {});
  }
}

export async function getDockerContainerLogs(node: InfraNode, containerId: string, tail = 120): Promise<string> {
  const safeTail = Number.isFinite(tail) ? Math.max(10, Math.min(500, Math.floor(tail))) : 120;
  const response = await dockerFetch(
    node,
    `/containers/${encodeURIComponent(containerId)}/logs?stdout=true&stderr=true&tail=${safeTail}&timestamps=true`,
  );
  if (!response.ok) {
    await readResponseCapped(response, 8192).catch(() => {});
    throw new DockerEngineError(`Không đọc được logs container (${response.status}).`, 502);
  }
  const { bytes, truncated } = await readResponseCapped(response, DOCKER_OUTPUT_CAP_BYTES);
  return decodeDockerStream(bytes) + (truncated ? TRUNCATED_MARKER : '');
}

/** Best-effort kill of an exec process inside the container. The exec
 *  inspect Pid is the HOST pid, useless (and dangerous) inside the
 *  container PID namespace, so execDockerArgv wraps commands in a shell
 *  that records its namespace-local pid (preserved across exec) in a
 *  pidfile; kill reads that file instead. */
async function killExecProcess(node: InfraNode, containerId: string, pidFile: string): Promise<void> {
  try {
    const killer = await dockerJson<{ Id: string }>(node, `/containers/${encodeURIComponent(containerId)}/exec`, {
      method: 'POST',
      body: JSON.stringify({
        AttachStdout: false, AttachStderr: false,
        Cmd: ['/bin/sh', '-c',
          'pid=$(cat "$1" 2>/dev/null); case "$pid" in ""|*[!0-9]*) ;; *) [ "$pid" -gt 1 ] && kill -9 "$pid" 2>/dev/null;; esac; rm -f "$1"',
          'sh', pidFile],
      }),
    }, 5_000);
    const res = await dockerFetch(node, `/exec/${encodeURIComponent(killer.Id)}/start`, {
      method: 'POST',
      body: JSON.stringify({ Detach: true, Tty: false }),
    }, 5_000);
    await drainResponse(res).catch(() => {});
  } catch {}
}

/**
 * Run a fixed argv inside the container (no shell interpolation of caller
 * data). Output is capped; on cap/timeout the exec process is killed.
 * Returns the exec exit code; requireSuccess throws on non-zero so file
 * operations never report false success.
 */
export async function execDockerArgv(
  node: InfraNode,
  containerId: string,
  cmd: string[],
  options: { timeoutMs?: number; maxOutputBytes?: number; requireSuccess?: boolean } = {},
): Promise<{ output: string; truncated: boolean; exitCode: number | null }> {
  const pidFile = `/tmp/.mica-exec-${globalThis.crypto.randomUUID()}.pid`;
  const wrapped = ['/bin/sh', '-c', 'echo $$ > "$1" 2>/dev/null; shift; exec "$@"', 'sh', pidFile, ...cmd];
  const exec = await dockerJson<{ Id: string }>(
    node,
    `/containers/${encodeURIComponent(containerId)}/exec`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ AttachStdout: true, AttachStderr: true, Cmd: wrapped }),
    },
    10_000,
  );
  let res: Response;
  try {
    res = await dockerFetch(
      node,
      `/exec/${encodeURIComponent(exec.Id)}/start`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ Detach: false, Tty: false }),
      },
      options.timeoutMs ?? 15_000,
    );
  } catch (error) {
    await killExecProcess(node, containerId, pidFile);
    throw error;
  }
  if (!res.ok) {
    await readResponseCapped(res, 8192).catch(() => {});
    throw new DockerEngineError(`Không thực thi được lệnh trong container (${res.status}).`, 502);
  }
  try {
    const { bytes, truncated } = await readResponseCapped(
      res,
      options.maxOutputBytes ?? DOCKER_OUTPUT_CAP_BYTES,
    );
    if (truncated) await killExecProcess(node, containerId, pidFile);
    const output = decodeDockerStream(bytes) + (truncated ? TRUNCATED_MARKER : '');
    let exitCode: number | null = null;
    if (!truncated) {
      const info = await dockerJson<Record<string, any>>(
        node, `/exec/${encodeURIComponent(exec.Id)}/json`, {}, 5_000,
      ).catch(() => null);
      exitCode = typeof info?.ExitCode === 'number' ? info.ExitCode : null;
    }
    if (options.requireSuccess && exitCode !== 0) {
      throw new DockerEngineError(
        `Lệnh trong container thất bại${exitCode === null ? '' : ` (mã ${exitCode})`}: ${output.trim().slice(0, 200)}`,
        502,
      );
    }
    return { output, truncated, exitCode };
  } catch (error) {
    if (!(error instanceof DockerEngineError)) await killExecProcess(node, containerId, pidFile);
    throw error;
  }
}

/**
 * Interactive shell exec — ONLY for the generic VPS/web terminal where the
 * customer owns the whole container. Never use for game console commands
 * (see sendDockerConsoleCommand).
 */
/** Bughunt52: measured bytes under a container path plus the size of
 *  files about to be replaced (credit), for the panel-write disk-cap
 *  check on docker-direct nodes. Agent nodes enforce the same cap in
 *  the agent; docker-direct previously refused nothing past the cap
 *  when StorageOpt was unavailable, contradicting the published
 *  disk-cap copy. Returns null when usage cannot be measured (image
 *  without du/stat) so callers can fall back to StorageOpt. */
export async function dockerPathUsageBytes(
  node: InfraNode,
  containerId: string,
  rootPath: string,
  replacedPaths: string[] = [],
): Promise<{ usedBytes: number; replacedBytes: number } | null> {
  const cleanRoot = cleanContainerPath(rootPath);
  const cleanReplaced = replacedPaths.map((path) => cleanContainerPath(path));
  try {
    const { output, truncated } = await execDockerArgv(node, containerId, [
      '/bin/sh', '-c',
      'root="$1"; shift; used=$(du -sb "$root" 2>/dev/null | cut -f1); '
      + 'if [ -z "$used" ]; then k=$(du -sk "$root" 2>/dev/null | cut -f1); '
      + '[ -n "$k" ] && used=$((k * 1024)); fi; '
      + '[ -z "$used" ] && exit 3; echo "USED $used"; '
      + 'for f in "$@"; do s=$(stat -c %s "$f" 2>/dev/null || wc -c < "$f" 2>/dev/null); '
      + '[ -n "$s" ] && echo "REPL $s"; done',
      'sh', cleanRoot, ...cleanReplaced,
    ], { timeoutMs: 30_000, maxOutputBytes: 65_536 });
    if (truncated) return null;
    let usedBytes: number | null = null;
    let replacedBytes = 0;
    for (const line of output.split(/\r?\n/)) {
      const used = /^USED (\d+)$/.exec(line.trim());
      if (used) usedBytes = Number(used[1]);
      const repl = /^REPL (\d+)$/.exec(line.trim());
      if (repl) replacedBytes += Number(repl[1]);
    }
    return usedBytes === null ? null : { usedBytes, replacedBytes };
  } catch {
    return null;
  }
}

/** Pure cap decision shared by panel write paths (testable). */
export function diskCapExceeded(
  usage: { usedBytes: number; replacedBytes: number } | null,
  incomingBytes: number,
  capBytes: number,
): boolean {
  if (!usage || capBytes <= 0) return false;
  return usage.usedBytes - usage.replacedBytes + incomingBytes > capBytes;
}

export async function execDockerContainerCommand(
  node: InfraNode,
  containerId: string,
  command: string,
): Promise<{ output: string; truncated: boolean }> {
  const clean = command.trim();
  if (!clean || clean.length > 500) {
    throw new DockerEngineError('Lệnh cần từ 1 đến 500 ký tự.', 400);
  }
  return execDockerArgv(node, containerId, ['/bin/sh', '-c', clean]);
}

/**
 * Pterodactyl convention: egg stopCommand "^C" means interrupt (SIGINT),
 * not literal console text and not Docker's default SIGTERM. Mirror of
 * agent/agent.ts isInterruptStopCommand (agent is standalone).
 * bughunt14 M3.
 */
export function isInterruptStopCommand(stopCommand: string | undefined | null): boolean {
  return /^(\^c\s*)+$/i.test((stopCommand ?? '').trim());
}

/* One console line only: U+0085/U+2028/U+2029 are line breaks to
   some runtimes' line readers, so they are refused like \n. Mirrored
   in agent/agent.ts sendCommand/stopCommand and the panel action. */
export function validateConsoleCommand(command: string): string {
  const clean = command.trim();
  if (!clean || clean.length > 500 || /[\u0000-\u0008\u000a-\u001f\u007f\u0085\u2028\u2029]/.test(clean)) {
    throw new DockerEngineError('Lệnh console cần từ 1 đến 500 ký tự và không chứa ký tự điều khiển.', 400);
  }
  return clean;
}

/**
 * Send one line to the game server process stdin via the Docker attach
 * endpoint (HTTP hijack). Customer input is data on stdin, never a shell
 * command (C1). Requires the container to have been created with
 * OpenStdin/AttachStdin (provisionDockerContainer does); older containers
 * get a clear 409 instead of silently falling back to shell exec.
 */
export async function sendDockerConsoleCommand(
  node: InfraNode,
  containerId: string,
  command: string,
): Promise<void> {
  const clean = validateConsoleCommand(command);
  const info = await dockerJson<Record<string, any>>(
    node,
    `/containers/${encodeURIComponent(containerId)}/json`,
    {},
    10_000,
  );
  if (!info?.State?.Running) {
    throw new DockerEngineError('Server chưa chạy nên không gửi được lệnh console.', 409);
  }
  if (isInterruptStopCommand(clean)) {
    // Console-typed ^C means interrupt, not literal stdin text (M3).
    await interruptDockerContainer(node, containerId);
    return;
  }
  if (!info?.Config?.OpenStdin || !info?.Config?.AttachStdin) {
    throw new DockerEngineError(
      'Container này được tạo trước khi bật console stdin. Cần tạo lại container để gửi lệnh game an toàn.',
      409,
    );
  }

  let endpoint: string;
  try {
    endpoint = validateInfraEndpoint('docker', node.endpoint);
  } catch (error) {
    throw new DockerEngineError(error instanceof Error ? error.message : 'Endpoint Docker node không hợp lệ.', 500);
  }
  const path = `/containers/${encodeURIComponent(containerId)}/attach?stream=true&stdin=true&stdout=false&stderr=false&logs=false`;
  const headers = [
    `POST ${path} HTTP/1.1`,
    'Host: docker',
    'Connection: Upgrade',
    'Upgrade: tcp',
    'Content-Type: application/octet-stream',
    ...(node.auth_token ? [`Authorization: Bearer ${node.auth_token}`] : []),
    '',
    '',
  ].join('\r\n');

  await new Promise<void>((resolve, reject) => {
    let socket: Socket;
    let settled = false;
    const fail = (message: string, status = 502) => {
      if (settled) return;
      settled = true;
      socket?.destroy();
      reject(new DockerEngineError(message, status));
    };
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    if (endpoint.startsWith('unix://') || endpoint.startsWith('npipe://')) {
      socket = netConnect(endpoint.slice(endpoint.indexOf('://') + 3));
    } else if (/^https?:\/\//i.test(endpoint)) {
      const url = new URL(endpoint);
      const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
      socket = url.protocol === 'https:'
        ? tlsConnect({ host: url.hostname, port, servername: url.hostname })
        : netConnect({ host: url.hostname, port });
    } else {
      throw new DockerEngineError('Endpoint Docker node không hợp lệ.', 500);
    }
    socket.setTimeout(5_000, () => fail('Hết thời gian chờ gửi lệnh console tới Docker daemon.'));
    socket.on('error', () => fail(`Không kết nối được Docker daemon (${node.name}).`));
    socket.on('connect', () => socket.write(headers));
    let received = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      const headerEnd = received.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        if (received.length > 16_384) fail('Phản hồi attach từ Docker daemon không hợp lệ.');
        return;
      }
      const statusLine = received.subarray(0, headerEnd).toString('latin1').split('\r\n')[0];
      const status = Number(statusLine.match(/HTTP\/\d\.\d\s+(\d{3})/)?.[1] ?? 0);
      if (status === 101 || status === 200) {
        /* Hijacked stream: the line goes to the process stdin verbatim. */
        socket.end(`${clean}\n`, () => done());
      } else {
        fail(
          status === 409
            ? 'Container không nhận stdin (cần tạo lại container để bật console).'
            : `Docker daemon từ chối attach console (${status || 'không rõ'}).`,
          status === 409 ? 409 : 502,
        );
      }
    });
    socket.on('close', () => {
      if (!settled) fail('Kết nối attach console bị đóng trước khi gửi được lệnh.');
    });
  });
}

export function cleanContainerPath(rawPath: string, fallback = '/root'): string {
  const trimmed = (rawPath || '').trim().replace(/\\/g, '/');
  if (!trimmed || trimmed === '/') return trimmed || fallback;
  const parts = trimmed.split('/').filter((p) => p && p !== '.' && p !== '..');
  return '/' + parts.join('/');
}

export const DOCKER_UPLOAD_CAP_BYTES = 64 * 1024 * 1024;

export interface DockerFileOpOptions {
  /** When set (game panel: '/app'), the path must stay under this root and
   *  no component below the root may be a symlink — otherwise a customer
   *  could plant `link -> /etc` inside /app and read/write outside it via
   *  the file API (they have no shell by design). */
  confineRoot?: string;
  maxBytes?: number;
  /** H1 (bughunt8): atomic replace of an existing regular-file
   *  destination (installer temp+rename overwrite). Default rename
   *  refuses an existing destination; replace never overwrites a
   *  directory or a symlink. */
  replace?: boolean;
  /** Round8 editor stale-overwrite guard: sha256 of the content the
   *  editor opened. Enforced inside the staging-rename script
   *  (sha256sum of the destination in the same exec as the mv), so
   *  a stale tab gets 409 instead of clobbering a newer save. */
  expectedSha256?: string;
  /** Round8: create-only write — refuse when the destination
   *  already exists instead of truncating it (create-file flow). */
  createOnly?: boolean;
}

/* Symlink-guard TOCTOU: the guard used to run as its own exec, then the
 * operation as a second exec — customer code running in the container
 * could swap a path component for a symlink in the (network round-trip
 * sized) gap and redirect chmod/delete/rename/mkdir outside the confine
 * root. Every confined operation below therefore folds the component
 * walk into the SAME shell script as the operation itself, shrinking
 * the race to the microseconds between the walk and the syscall inside
 * one exec. That is not fully atomic (POSIX shell has no openat), but
 * the remaining window needs the swap to land inside a single script
 * run instead of between two daemon round trips. Paths and the root
 * always arrive as argv, never interpolated into the script text.
 *
 * mica_guard $1=path $2=root: prints __SYMLINK__/__ESCAPE__ and returns
 * 1 if any component of $1 below $2 (including $1 itself) is a symlink
 * or $1 escapes $2; empty root = unconfined, always passes. Root itself
 * is never checked (it is the mount point). `set -f` stops glob
 * expansion of names containing * or ?. */
const SYMLINK_GUARD_FN = [
  'set -f',
  'mica_guard() {',
  '  _p="$1"; _root="$2"',
  '  [ -z "$_root" ] && return 0',
  '  if [ "$_root" = "/" ]; then _rest="$_p"; _cur="";',
  '  else',
  '    case "$_p" in "$_root"|"$_root"/*) ;; *) echo __ESCAPE__; return 1;; esac',
  '    [ "$_p" = "$_root" ] && return 0',
  '    _rest="${_p#"$_root"}"; _cur="$_root"',
  '  fi',
  '  _oldIFS="$IFS"; IFS=/',
  '  for _part in $_rest; do',
  '    IFS="$_oldIFS"',
  '    if [ -n "$_part" ]; then',
  '      _cur="$_cur/$_part"',
  '      if [ -L "$_cur" ]; then echo __SYMLINK__; return 1; fi',
  '    fi',
  '    IFS=/',
  '  done',
  '  IFS="$_oldIFS"',
  '  return 0',
  '}',
  /* Guard only the parent components: the final component may itself
     be a symlink when the operation acts on the link (delete, rename). */
  'mica_guard_parent() {',
  '  _gp="${1%/*}"; [ -z "$_gp" ] && _gp="/"',
  '  mica_guard "$_gp" "$2"',
  '}',
].join('\n');

/** Standalone guard script: $1=path $2=root. */
export const SYMLINK_GUARD_SCRIPT = [
  SYMLINK_GUARD_FN,
  'mica_guard "$1" "$2" || exit 42',
  'echo __OK__',
].join('\n');

/** Fixed rename scripts (argv paths, never interpolated). $3 is the
 *  confine root ('' = unconfined); both parents are guarded in the same
 *  exec as the mv. Replace mode: `mv` on POSIX rename(2) atomically
 *  swaps a regular file over a regular file; refuse dir/symlink on
 *  either side first. */
export const DOCKER_RENAME_SCRIPT = [
  SYMLINK_GUARD_FN,
  'mica_guard_parent "$1" "$3" || exit 42',
  'mica_guard_parent "$2" "$3" || exit 42',
  'if [ -e "$2" ] || [ -L "$2" ]; then echo __EXISTS__; exit 0; fi',
  'mv -- "$1" "$2" && echo __OK__',
].join('\n');
export const DOCKER_RENAME_REPLACE_SCRIPT = [
  SYMLINK_GUARD_FN,
  'mica_guard_parent "$1" "$3" || exit 42',
  'mica_guard_parent "$2" "$3" || exit 42',
  'if [ -L "$1" ] || [ ! -f "$1" ]; then echo __NOT_FILE__; exit 0; fi',
  'if [ -L "$2" ]; then echo __NOT_FILE__; exit 0; fi',
  'if [ -e "$2" ] && [ ! -f "$2" ]; then echo __NOT_FILE__; exit 0; fi',
  /* Round8: $4 = expected sha256 of the destination (editor
     version), $5 = 1 for create-only. Both are checked in the same
     exec as the mv, so the check-then-replace window is the
     microseconds inside one script run. A missing sha256sum fails
     closed (__NO_HASH__) rather than silently dropping the guard. */
  'if [ "$5" = "1" ] && [ -e "$2" ]; then echo __EXISTS__; exit 0; fi',
  'if [ -n "$4" ]; then',
  '  if [ ! -f "$2" ]; then echo __STALE__; exit 0; fi',
  '  _sum=$(sha256sum -- "$2" 2>/dev/null) || { echo __NO_HASH__; exit 0; }',
  '  _sum=${_sum%% *}',
  '  if [ "$_sum" != "$4" ]; then echo __STALE__; exit 0; fi',
  'fi',
  'mv -- "$1" "$2" && echo __OK__',
].join('\n');

/** $1=path $2=mode $3=root. Guard includes the final component: chmod
 *  follows a final symlink, so the link itself must be refused. */
export const DOCKER_CHMOD_SCRIPT = [
  SYMLINK_GUARD_FN,
  'mica_guard "$1" "$3" || exit 42',
  'if [ -e "$1" ]; then chmod "$2" -- "$1" && echo __OK__; else echo __NOT_FOUND__; fi',
].join('\n');

/** $1=path $2=root. Guard covers parents only: rm -rf on a final
 *  symlink unlinks the link, never its target. */
export const DOCKER_DELETE_SCRIPT = [
  SYMLINK_GUARD_FN,
  'mica_guard_parent "$1" "$2" || exit 42',
  'rm -rf -- "$1" && echo __OK__',
].join('\n');

/** $1=path $2=root. Guard includes the final component: mkdir -p on a
 *  final symlink to a not-yet-existing outside directory would create
 *  that outside directory. */
export const DOCKER_MKDIR_SCRIPT = [
  SYMLINK_GUARD_FN,
  'mica_guard "$1" "$2" || exit 42',
  'mkdir -p -- "$1" && echo __OK__',
].join('\n');

/** $1=dir $2=root. */
export const DOCKER_LIST_SCRIPT = [
  SYMLINK_GUARD_FN,
  'mica_guard "$1" "$2" || exit 42',
  'if [ -d "$1" ]; then ls -la --time-style=full-iso "$1" 2>/dev/null || ls -la "$1";'
    + ' else echo __NOT_DIR__; exit 43; fi',
].join('\n');

/** Confined read: $1=path $2=root. Final residual audit:
 *  the archive API resolves the path daemon-side, so a component
 *  swapped for a symlink between the guard exec and the daemon
 *  opening it (one HTTP round trip, tenant-controlled timing) could
 *  redirect a confined editor read outside the root (image files,
 *  /proc/<pid>/environ). Confined reads therefore never use the
 *  archive API. This script guards, opens the file ONCE, then
 *  verifies the opened inode itself via /proc/self/fd/3 — a swap
 *  landing after the guard walk is caught by the fd target check,
 *  and a swap after the open cannot redirect the fd. Bytes ride
 *  base64 so content/version stay exact (the old plain-text fallback
 *  hashed the lossy decoded string). Missing readlink//proc fails
 *  closed (__NO_FD__, exit 44), never falls back to the archive.
 *  Residual: a swap to a FIFO between the -f check and the open can
 *  block the exec until its timeout kills it (no O_NONBLOCK in
 *  POSIX sh); it cannot redirect the read. */
export const DOCKER_READ_SCRIPT = [
  SYMLINK_GUARD_FN,
  'mica_guard "$1" "$2" || exit 42',
  'if [ ! -f "$1" ] || [ -L "$1" ]; then echo __NOT_FILE__; exit 43; fi',
  'exec 3<"$1" || { echo __NOT_FILE__; exit 43; }',
  'if [ -n "$2" ] && [ "$2" != "/" ]; then',
  '  _t=$(readlink /proc/self/fd/3 2>/dev/null) || { echo __NO_FD__; exit 44; }',
  '  case "$_t" in "$2"/*) ;; *) echo __ESCAPE__; exit 42;; esac',
  'fi',
  'base64 <&3',
].join('\n');

/** Archive-write parent prep: $1=destination $2=parent $3=root. Guards
 *  the destination and every parent component, then creates the parent
 *  in the same exec (mkdir -p through a swapped symlink would create
 *  directories outside the root). */
export const DOCKER_WRITE_PARENT_SCRIPT = [
  SYMLINK_GUARD_FN,
  'mica_guard "$1" "$3" || exit 42',
  'mkdir -p -- "$2" && echo __OK__',
].join('\n');

/** Base64-fallback staging file: $1=tmp path. Noclobber create refuses
 *  to follow a pre-planted symlink at the staging name. */
export const DOCKER_WRITE_CREATE_SCRIPT = [
  'if [ -e "$1" ] || [ -L "$1" ]; then echo __EXISTS__; exit 44; fi',
  'set -C',
  ': > "$1" && echo __OK__',
].join('\n');

/** Base64-fallback append: $1=chunk $2=tmp path. Re-checks the staging
 *  file is still a regular non-symlink in the same exec as the append. */
export const DOCKER_WRITE_APPEND_SCRIPT = [
  'if [ -L "$2" ] || [ ! -f "$2" ]; then echo __SYMLINK__; exit 42; fi',
  'printf %s "$1" | base64 -d >> "$2" && echo __OK__',
].join('\n');

function confineRootOf(opts: DockerFileOpOptions | undefined): string {
  return opts?.confineRoot ? cleanContainerPath(opts.confineRoot) : '';
}

/** Lexical confinement, checked before any exec: the in-script guard
 *  re-checks it, but failing here avoids a daemon round trip and keeps
 *  the error a 403 even when the container is unreachable. */
function assertLexicallyConfined(cleanPath: string, root: string): void {
  if (!root) return;
  if (cleanPath !== root && root !== '/' && !cleanPath.startsWith(`${root}/`)) {
    throw new DockerEngineError('Đường dẫn nằm ngoài thư mục máy chủ.', 403);
  }
}

/** True when a guarded script reported a symlink/escape. Exit code 42
 *  is authoritative (file content/names could contain the marker text);
 *  the marker is the fallback when the exec exit code is unavailable. */
function guardFailed(output: string, exitCode: number | null): boolean {
  return exitCode === 42
    || (exitCode === null
      && (output.includes('__SYMLINK__') || output.includes('__ESCAPE__')));
}

function throwIfGuardFailed(output: string, exitCode: number | null): void {
  if (guardFailed(output, exitCode)) {
    throw new DockerEngineError('Không thể thao tác qua liên kết tượng trưng (symlink) ra ngoài thư mục máy chủ.', 403);
  }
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
  opts?: DockerFileOpOptions,
): Promise<{ path: string; entries: DockerFileEntry[]; truncated: boolean }> {
  const cleanDir = cleanContainerPath(dirPath, '/root');
  const root = confineRootOf(opts);
  assertLexicallyConfined(cleanDir, root);
  const { output, truncated, exitCode } = await execDockerArgv(node, containerId, [
    '/bin/sh', '-c', DOCKER_LIST_SCRIPT, 'sh', cleanDir, root,
  ]);
  throwIfGuardFailed(output, exitCode);
  if (exitCode === 43 || (exitCode === null && output.includes('__NOT_DIR__'))) {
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
  /* M6 (bughunt9): surface exec truncation — callers that fail closed
     on partial listings (installer clash/quarantine checks) need it;
     a silently partial `ls` reads as "file does not exist". */
  return { path: cleanDir, entries, truncated };
}

/** Minimal ustar archive with a single file, for the Docker archive API.
 *  L3: the 100-byte name field is measured in UTF-8 BYTES; longer names
 *  (e.g. Vietnamese) ride a GNU longname ('L') entry instead of
 *  overflowing into the mode/uid/size header fields. */
export function buildTarArchive(fileName: string, content: Uint8Array): Uint8Array {
  const encoder = new TextEncoder();
  const nameBytes = encoder.encode(fileName);
  if (!fileName || fileName.includes('/') || nameBytes.length > 255
    || /[\u0000-\u001f\u007f]/.test(fileName)) {
    throw new DockerEngineError('Tên tệp không hợp lệ.', 400);
  }
  const headerFor = (name: Uint8Array, size: number, type: string) => {
    const header = new Uint8Array(512);
    const put = (offset: number, value: string) => header.set(encoder.encode(value), offset);
    header.set(name.subarray(0, 100), 0);
    put(100, '0000644\0');
    put(108, '0000000\0');
    put(116, '0000000\0');
    put(124, size.toString(8).padStart(11, '0') + '\0');
    put(136, Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0');
    header.fill(0x20, 148, 156); // checksum field = spaces while summing
    header[156] = type.charCodeAt(0);
    put(257, 'ustar\0');
    put(263, '00');
    let checksum = 0;
    for (const byte of header) checksum += byte;
    put(148, checksum.toString(8).padStart(6, '0') + '\0 ');
    return header;
  };
  const padded = (bytes: Uint8Array) => {
    const out = new Uint8Array(Math.ceil(bytes.length / 512) * 512);
    out.set(bytes);
    return out;
  };
  const parts: Uint8Array[] = [];
  if (nameBytes.length > 100) {
    const longName = new Uint8Array(nameBytes.length + 1);
    longName.set(nameBytes);
    parts.push(headerFor(encoder.encode('././@LongLink'), longName.length, 'L'));
    parts.push(padded(longName));
  }
  parts.push(headerFor(nameBytes, content.length, '0'));
  parts.push(padded(content));
  parts.push(new Uint8Array(1024));
  const archive = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    archive.set(part, offset);
    offset += part.length;
  }
  return archive;
}

/** Extract the first regular file from a tar archive (Docker archive GET).
 *  Round8: strict — a truncated entry must not yield partial content
 *  (the editor would save it back and truncate the real file), a
 *  symlink/hardlink/device first entry must not yield the NEXT file,
 *  header checksums are verified, base-256 sizes parse, and when
 *  `expectedName` is given the entry name must match it. */
export function parseTarFirstFile(
  archive: Uint8Array,
  expectedName?: string,
): Uint8Array | null {
  const parseNumber = (header: Uint8Array, at: number, length: number): number | null => {
    if (header[at] & 0x80) {
      let value = 0n;
      for (let i = at; i < at + length; i++) {
        value = (value << 8n) | BigInt(i === at ? header[i] & 0x7f : header[i]);
      }
      return value > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(value);
    }
    const text = new TextDecoder().decode(header.subarray(at, at + length))
      .replace(/\0.*$/, '').trim();
    if (!text) return 0;
    if (!/^[0-7]+$/.test(text)) return null;
    return Number.parseInt(text, 8);
  };
  let offset = 0;
  let pendingName: string | null = null;
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) return null;
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i];
    if (parseNumber(header, 148, 8) !== sum) return null;
    const size = parseNumber(header, 124, 12);
    if (size === null || size < 0) return null;
    const dataStart = offset + 512;
    if (dataStart + size > archive.length) return null; // truncated entry
    const type = String.fromCharCode(header[156] || 48);
    // GNU longname / pax headers precede the real file entry.
    if (type === 'L' || type === 'x' || type === 'g') {
      if (size > 1024 * 1024) return null;
      const data = archive.subarray(dataStart, dataStart + size);
      if (type === 'L') {
        pendingName = new TextDecoder().decode(data).replace(/\0.*$/, '');
      } else if (type === 'x') {
        const text = new TextDecoder().decode(data);
        // size/linkpath pax records change what other tools extract.
        if (/(?:^|\n)\d+ (?:size|linkpath|GNU\.sparse\.[^=]*)=/.test(text)) return null;
        const match = /(?:^|\n)\d+ path=([^\n]*)/.exec(text);
        if (match) pendingName = match[1];
      }
      offset = dataStart + Math.ceil(size / 512) * 512;
      continue;
    }
    if (type !== '0' && type !== '\0') return null; // dir/link/device/…
    if (expectedName !== undefined) {
      const name = pendingName
        ?? new TextDecoder().decode(header.subarray(0, 100)).replace(/\0.*$/, '');
      if (name.split('/').pop() !== expectedName) return null;
    }
    return archive.subarray(dataStart, dataStart + size);
  }
  return null;
}

export async function readDockerFile(node: InfraNode, containerId: string, filePath: string, opts?: DockerFileOpOptions): Promise<{ path: string; content: string; version: string }> {
  const clean = cleanContainerPath(filePath);
  if (clean === '/' || clean === '/root' || clean === '/app') {
    throw new DockerEngineError('Đường dẫn là thư mục, không phải tệp.', 400);
  }
  const root = confineRootOf(opts);
  /* Final residual audit: confined reads never touch the archive API — the daemon
     resolves its path after our guard, so a tenant racing a symlink
     swap into that round-trip gap could read outside the root.
     They go through the fd-pinned DOCKER_READ_SCRIPT instead
     (guard + open + /proc/self/fd target verify in one exec).
     Unconfined reads (customer owns the whole container; no
     boundary to escape) keep the archive API first so shell-less
     images still open in the editor. */
  if (root) {
    assertLexicallyConfined(clean, root);
  } else {
    const response = await dockerFetch(
      node,
      `/containers/${encodeURIComponent(containerId)}/archive?path=${encodeURIComponent(clean)}`,
      {},
      15_000,
    );
    if (response.ok) {
      const { bytes, truncated } = await readResponseCapped(response, DOCKER_FILE_CAP_BYTES + 65_536);
      const fileBytes = parseTarFirstFile(bytes, clean.split('/').pop());
      if (fileBytes && !truncated) {
        return {
          path: clean,
          content: new TextDecoder().decode(fileBytes),
          // Round8 editor version token: hash of the exact bytes.
          version: createHash('sha256').update(fileBytes).digest('hex'),
        };
      }
      if (truncated) throw new DockerEngineError('Tệp vượt quá 1MB, không mở được trong editor.', 413);
    } else {
      const { bytes } = await readResponseCapped(response, 8192).catch(() => ({ bytes: new Uint8Array() }));
      const detail = new TextDecoder().decode(bytes);
      if (response.status === 404 && /could not find|no such file/i.test(detail)) {
        throw new DockerEngineError('Tệp không tồn tại.', 404);
      }
      /* Fall through to exec read for daemons without the archive API. */
    }
  }
  const { output, truncated, exitCode } = await execDockerArgv(node, containerId, [
    '/bin/sh', '-c', DOCKER_READ_SCRIPT, 'sh', clean, root,
  ], {
    // Base64 of cap+1 bytes (plus line wrapping) — anything larger is
    // truncated by the cap and reported as 413 below, never partial.
    maxOutputBytes: Math.ceil((DOCKER_FILE_CAP_BYTES + 1) / 3) * 4 + 65_536,
  });
  throwIfGuardFailed(output, exitCode);
  if (exitCode === 43 || (exitCode === null && output.trim() === '__NOT_FILE__')) {
    throw new DockerEngineError('Tệp không tồn tại.', 404);
  }
  if (exitCode === 44 || (exitCode === null && output.trim() === '__NO_FD__')) {
    // Confined read could not verify the opened fd (no readlink or
    // /proc in the image): fail closed instead of trusting the path.
    throw new DockerEngineError('Không kiểm tra được đường dẫn trong container.', 502);
  }
  if (exitCode !== null && exitCode !== 0) {
    throw new DockerEngineError('Không đọc được tệp trong container.', 502);
  }
  if (truncated) {
    throw new DockerEngineError('Tệp vượt quá 1MB, không mở được trong editor.', 413);
  }
  const encoded = output.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 !== 0) {
    throw new DockerEngineError('Không đọc được tệp trong container.', 502);
  }
  const fileBytes = Buffer.from(encoded, 'base64');
  if (fileBytes.length > DOCKER_FILE_CAP_BYTES) {
    throw new DockerEngineError('Tệp vượt quá 1MB, không mở được trong editor.', 413);
  }
  return {
    path: clean,
    content: new TextDecoder().decode(fileBytes),
    version: createHash('sha256').update(fileBytes).digest('hex'),
  };
}

export async function writeDockerFile(node: InfraNode, containerId: string, filePath: string, content: string, opts?: DockerFileOpOptions): Promise<{ path: string; version: string }> {
  return writeDockerFileBytes(node, containerId, filePath, new TextEncoder().encode(content), opts);
}

export async function writeDockerFileBytes(node: InfraNode, containerId: string, filePath: string, bytes: Uint8Array, opts?: DockerFileOpOptions): Promise<{ path: string; version: string }> {
  const clean = cleanContainerPath(filePath);
  if (clean === '/') throw new DockerEngineError('Đường dẫn tệp không hợp lệ.', 400);
  const maxBytes = opts?.maxBytes ?? DOCKER_FILE_CAP_BYTES;
  if (bytes.length > maxBytes) {
    throw new DockerEngineError(`Tệp vượt quá giới hạn ${Math.round(maxBytes / (1024 * 1024))}MB.`, 413);
  }
  if (opts?.expectedSha256 !== undefined
    && !/^[a-f0-9]{64}$/.test(opts.expectedSha256)) {
    throw new DockerEngineError('Phiên bản tệp kỳ vọng không hợp lệ.', 400);
  }
  const root = confineRootOf(opts);
  assertLexicallyConfined(clean, root);
  const parent = clean.slice(0, clean.lastIndexOf('/')) || '/';
  const fileName = clean.slice(clean.lastIndexOf('/') + 1);
  /* Parent components and an existing destination must not be symlinks
     (a not-yet-existing destination passes: test -L is false), and the
     parent is created in the same exec as that guard. */
  {
    const { output, exitCode } = await execDockerArgv(node, containerId, [
      '/bin/sh', '-c', DOCKER_WRITE_PARENT_SCRIPT, 'sh', clean, parent, root,
    ]);
    throwIfGuardFailed(output, exitCode);
    if (!output.includes('__OK__')) {
      throw new DockerEngineError(
        `Không tạo được thư mục đích trong container: ${output.trim().slice(0, 200)}`, 502);
    }
  }
  /* Confined writes stage through the confine ROOT, never the
     destination parent: the archive API resolves its target path
     daemon-side, so extracting straight into the parent would follow
     a parent component swapped for a symlink after the guard and write
     outside the root. The root is the mount point (no customer path
     components below it in the staging name, which is an unguessable
     uuid), and the final move is the guarded rename-replace script in
     one exec: parents re-walked, destination symlink/dir refused, mv
     swaps the staging inode over the destination. Residual: a swap
     landing inside that final script between walk and mv, and a
     pre-planted symlink at the uuid staging name (unguessable; the
     rename script's regular-file check then refuses it).
     Unconfined writes (generic VPS, customer owns the container) keep
     extracting straight into the parent. */
  const stagingName = `.mica-tmp-${globalThis.crypto.randomUUID()}`;
  const stagingPath = root
    ? `${root === '/' ? '' : root}/${stagingName}`
    : `${parent === '/' ? '' : parent}/${stagingName}`;
  const cleanupStaging = () => execDockerArgv(
    node, containerId, ['rm', '-f', '--', stagingPath]).catch(() => {});
  const precondition = Boolean(opts?.expectedSha256 || opts?.createOnly);
  const moveStagingIntoPlace = async (): Promise<void> => {
    if (!root && !precondition) {
      await execDockerArgv(
        node, containerId, ['mv', '--', stagingPath, clean],
        { requireSuccess: true });
      return;
    }
    const { output, exitCode } = await execDockerArgv(node, containerId, [
      '/bin/sh', '-c', DOCKER_RENAME_REPLACE_SCRIPT, 'sh',
      stagingPath, clean, root, opts?.expectedSha256 ?? '',
      opts?.createOnly ? '1' : '',
    ]);
    throwIfGuardFailed(output, exitCode);
    if (output.includes('__STALE__')) {
      throw new DockerEngineError(
        'Tệp đã thay đổi kể từ lúc mở. Hãy tải lại tệp trước khi lưu.', 409);
    }
    if (output.includes('__EXISTS__')) {
      throw new DockerEngineError('Tệp đã tồn tại.', 409);
    }
    if (output.includes('__NO_HASH__')) {
      throw new DockerEngineError(
        'Container không kiểm tra được phiên bản tệp. Hãy tải lại tệp rồi thử lưu lại.', 409);
    }
    if (output.includes('__NOT_FILE__')) {
      throw new DockerEngineError('Chỉ ghi đè được tệp thường bằng tệp thường.', 409);
    }
    if (!output.includes('__OK__')) {
      throw new DockerEngineError('Không ghi được tệp trong container.', 502);
    }
  };
  /* Archive API: content travels as tar bytes, not embedded in a shell
     command, so files up to 1MB save fine (H1). */
  const archiveTarget = root || parent;
  // Round8: a precondition write stages like a confined write even
  // on unconfined nodes, so the rename script can check the
  // destination version before the swap.
  const archiveName = root || precondition ? stagingName : fileName;
  const response = await dockerFetch(
    node,
    `/containers/${encodeURIComponent(containerId)}/archive?path=${encodeURIComponent(archiveTarget)}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/x-tar' },
      body: buildTarArchive(archiveName, bytes) as BodyInit,
    },
    bytes.length > DOCKER_FILE_CAP_BYTES ? 180_000 : 30_000,
  );
  const version = createHash('sha256').update(bytes).digest('hex');
  if (response.ok) {
    await drainResponse(response).catch(() => {});
    if (!root && !precondition) return { path: clean, version };
    try {
      await moveStagingIntoPlace();
    } catch (error) {
      await cleanupStaging();
      throw error;
    }
    return { path: clean, version };
  }
  const status = response.status;
  await readResponseCapped(response, 8192).catch(() => {});
  if (status !== 404 && status !== 405 && status !== 501) {
    if (root || precondition) await cleanupStaging();
    throw new DockerEngineError(`Không ghi được tệp qua Docker archive API (${status}).`, 502);
  }
  /* Fallback for daemons without archive support: fixed scripts, base64
     chunks passed as argv (never interpolated into the script text),
     staged at the same staging path and moved into place the same way.
     The archive attempt may have left a partial staging file; remove it
     (unlink only, never follows a final symlink) before creating ours. */
  try {
    await cleanupStaging();
    {
      const { output, exitCode } = await execDockerArgv(node, containerId, [
        '/bin/sh', '-c', DOCKER_WRITE_CREATE_SCRIPT, 'sh', stagingPath,
      ]);
      if (!output.includes('__OK__')) {
        throw new DockerEngineError(
          `Không tạo được tệp tạm trong container (mã ${exitCode ?? 'không rõ'}).`, 502);
      }
    }
    const b64 = Buffer.from(bytes).toString('base64');
    const chunkSize = 16_384;
    for (let offset = 0; offset < b64.length; offset += chunkSize) {
      const { output, exitCode } = await execDockerArgv(node, containerId, [
        '/bin/sh', '-c', DOCKER_WRITE_APPEND_SCRIPT,
        'sh', b64.slice(offset, offset + chunkSize), stagingPath,
      ], { timeoutMs: 30_000 });
      throwIfGuardFailed(output, exitCode);
      if (!output.includes('__OK__')) {
        throw new DockerEngineError('Không ghi được tệp trong container.', 502);
      }
    }
    await moveStagingIntoPlace();
  } catch (error) {
    await cleanupStaging();
    throw error;
  }
  return { path: clean, version };
}

export async function mkdirDockerPath(node: InfraNode, containerId: string, dirPath: string, opts?: DockerFileOpOptions): Promise<{ path: string }> {
  const clean = cleanContainerPath(dirPath);
  if (clean === '/') throw new DockerEngineError('Đường dẫn thư mục không hợp lệ.', 400);
  const root = confineRootOf(opts);
  assertLexicallyConfined(clean, root);
  /* Guard (including the final component) + mkdir in one exec. */
  const { output, exitCode } = await execDockerArgv(node, containerId, [
    '/bin/sh', '-c', DOCKER_MKDIR_SCRIPT, 'sh', clean, root,
  ]);
  throwIfGuardFailed(output, exitCode);
  if (!output.includes('__OK__')) {
    throw new DockerEngineError(
      `Không tạo được thư mục trong container: ${output.trim().slice(0, 200)}`, 502);
  }
  return { path: clean };
}

export async function renameDockerPath(node: InfraNode, containerId: string, fromPath: string, toPath: string, opts?: DockerFileOpOptions): Promise<{ renamed: true }> {
  const from = cleanContainerPath(fromPath);
  const to = cleanContainerPath(toPath);
  if (from === '/' || to === '/') throw new DockerEngineError('Đường dẫn không hợp lệ.', 400);
  /* Moving a symlink itself is fine; moving through a symlinked parent
     is not. Both parents are guarded inside the rename script itself,
     in the same exec as the mv. */
  const root = confineRootOf(opts);
  assertLexicallyConfined(from, root);
  assertLexicallyConfined(to, root);
  // L3: plain `mv` silently clobbers an existing destination (the agent
  // rename 409s); refuse instead — unless the caller explicitly asked
  // for atomic replace (H1 installer overwrite, regular files only).
  const { output, exitCode } = await execDockerArgv(node, containerId, [
    '/bin/sh', '-c',
    opts?.replace ? DOCKER_RENAME_REPLACE_SCRIPT : DOCKER_RENAME_SCRIPT,
    'sh', from, to, root,
  ]);
  throwIfGuardFailed(output, exitCode);
  if (output.includes('__EXISTS__')) {
    throw new DockerEngineError('Tệp đích đã tồn tại.', 409);
  }
  if (output.includes('__NOT_FILE__')) {
    throw new DockerEngineError('Chỉ ghi đè được tệp thường bằng tệp thường.', 409);
  }
  if (!output.includes('__OK__')) {
    throw new DockerEngineError('Không đổi tên được tệp trong container.', 502);
  }
  return { renamed: true };
}

export async function deleteDockerPath(node: InfraNode, containerId: string, targetPath: string, opts?: DockerFileOpOptions): Promise<{ deleted: true }> {
  const clean = cleanContainerPath(targetPath);
  if (clean === '/' || clean === '/root' || clean === '/app' || clean.split('/').filter(Boolean).length < 1) {
    throw new DockerEngineError('Không thể xóa thư mục gốc hệ thống.', 400);
  }
  /* rm -rf on a symlink unlinks the link; a symlinked parent would
     redirect it. Parent guard + rm run in one exec. */
  const root = confineRootOf(opts);
  assertLexicallyConfined(clean, root);
  const { output, exitCode } = await execDockerArgv(node, containerId, [
    '/bin/sh', '-c', DOCKER_DELETE_SCRIPT, 'sh', clean, root,
  ]);
  throwIfGuardFailed(output, exitCode);
  if (!output.includes('__OK__')) {
    throw new DockerEngineError(
      `Không xóa được trong container: ${output.trim().slice(0, 200)}`, 502);
  }
  return { deleted: true };
}

/** Octal chmod (e.g. "755", "0644") inside the container, symlink-guarded. */
export async function chmodDockerPath(
  node: InfraNode,
  containerId: string,
  targetPath: string,
  mode: string,
  opts?: DockerFileOpOptions,
): Promise<{ path: string; mode: string }> {
  const clean = cleanContainerPath(targetPath);
  if (clean === '/' || !/^[0-7]{3}$/.test(mode)) {
    throw new DockerEngineError('Quyền tệp (chmod) cần dạng bát phân như 644 hoặc 755.', 400);
  }
  const root = confineRootOf(opts);
  assertLexicallyConfined(clean, root);
  /* Guard (including the final component, which chmod would follow)
     + chmod in one exec. */
  const { output, exitCode } = await execDockerArgv(node, containerId, [
    '/bin/sh', '-c', DOCKER_CHMOD_SCRIPT, 'sh', clean, mode, root,
  ]);
  throwIfGuardFailed(output, exitCode);
  if (output.includes('__NOT_FOUND__')) throw new DockerEngineError('Tệp không tồn tại.', 404);
  if (!output.includes('__OK__')) throw new DockerEngineError('Không đổi được quyền tệp trong container.', 502);
  return { path: clean, mode };
}

export const SSH_KEY_BLOCK_BEGIN = '# >>> mica managed ssh key >>>';
export const SSH_KEY_BLOCK_END = '# <<< mica managed ssh key <<<';

/** Fixed script: rewrites /root/.ssh/authorized_keys removing the managed
 *  block plus any exact copies of the previous/new key (legacy appends),
 *  then appends the new key inside the managed block. Atomic tmp+rename.
 *  Keys arrive base64-encoded as argv, never interpolated into the script.
 *  $1 = new key b64 ('' to clear), $2 = previous key b64 ('' if none). */
export const SSH_KEY_SYNC_SCRIPT = [
  'set -eu',
  'mkdir -p /root/.ssh && chmod 700 /root/.ssh',
  'f=/root/.ssh/authorized_keys; touch "$f"',
  'new_key=""; old_key=""',
  '[ -n "$1" ] && new_key="$(printf %s "$1" | base64 -d)"',
  '[ -n "$2" ] && old_key="$(printf %s "$2" | base64 -d)"',
  'tmp="$(mktemp /root/.ssh/.authorized_keys.XXXXXX)"',
  'trap \'rm -f "$tmp"\' EXIT',
  'awk -v begin="# >>> mica managed ssh key >>>" -v end="# <<< mica managed ssh key <<<" -v newk="$new_key" -v oldk="$old_key" \'',
  '  $0 == begin { skip = 1; next }',
  '  $0 == end { skip = 0; next }',
  '  skip { next }',
  '  newk != "" && $0 == newk { next }',
  '  oldk != "" && $0 == oldk { next }',
  '  { print }',
  '\' "$f" > "$tmp"',
  'if [ -n "$new_key" ]; then',
  '  printf "%s\\n%s\\n%s\\n" "# >>> mica managed ssh key >>>" "$new_key" "# <<< mica managed ssh key <<<" >> "$tmp"',
  'fi',
  'chmod 600 "$tmp" && mv "$tmp" "$f" && chmod 600 "$f"',
  'trap - EXIT',
  'echo __OK__',
].join('\n');

/** Replace (or clear, when key is empty) the panel-managed SSH key in the
 *  container. Rotating/clearing actually revokes the old key instead of
 *  appending duplicates forever. */
export async function syncDockerSshAuthorizedKey(
  node: InfraNode,
  containerId: string,
  newKey: string,
  previousKey = '',
): Promise<void> {
  for (const value of [newKey, previousKey]) {
    if (/[\r\n\u0000]/.test(value.trim())) {
      throw new DockerEngineError('SSH key không hợp lệ.', 400);
    }
  }
  const b64 = (value: string) => value.trim()
    ? Buffer.from(value.trim(), 'utf8').toString('base64')
    : '';
  const { output } = await execDockerArgv(node, containerId, [
    '/bin/sh', '-c', SSH_KEY_SYNC_SCRIPT, 'sh', b64(newKey), b64(previousKey),
  ], { timeoutMs: 30_000 });
  if (!output.includes('__OK__')) {
    throw new DockerEngineError('Không đồng bộ được SSH key vào container.', 502);
  }
}
