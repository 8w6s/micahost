/**
 * Mica Agent — runs on a provisioning node, the only thing Micahost talks to.
 * Docker stays on its unix socket; the agent exposes a narrow, token-guarded
 * API: health/heartbeat, Mica Egg server lifecycle, capped logs, stats and
 * file list/read/write inside each server's own directory.
 * No arbitrary shell exec endpoint exists by design: the only command ever
 * run inside a container is the egg startup command, fixed at create time.
 *
 * Standalone on purpose (single file, no imports from ../server) so a node
 * only needs this file + Bun. Egg validation here is a minimal mirror of
 * server/mica-egg.ts validateMicaEgg().
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { connect as netConnect, type Socket } from 'node:net';
import { createGunzip, createGzip } from 'node:zlib';
import { Readable } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';

export const AGENT_VERSION = 'mica-agent/0.3';
export const MAX_LOG_BYTES = 256 * 1024;
export const MAX_FILE_BYTES = 1024 * 1024;
/** Panel file-upload cap (PUT .../files/content?upload=1). Editor writes
 *  stay at MAX_FILE_BYTES; uploads may be larger (worlds/plugins). */
export const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
const MAX_BODY_BYTES = 256 * 1024; // create-server payload (egg JSON)
const MAX_LIST_ENTRIES = 1000;
const CONTAINER_HOME = '/home/container'; // Pterodactyl convention

const config = {
  port: Number(process.env.MICA_AGENT_PORT ?? 9710),
  host: process.env.MICA_AGENT_HOST ?? '0.0.0.0',
  token: process.env.MICA_AGENT_TOKEN ?? '',
  dockerSocket: process.env.MICA_DOCKER_SOCKET ?? '/var/run/docker.sock',
  dockerHttp: (process.env.MICA_DOCKER_HTTP ?? '').replace(/\/+$/, ''), // test-only override
  dataDir: path.resolve(process.env.MICA_AGENT_DATA_DIR ?? '/var/lib/mica-agent/servers'),
  // StorageOpt size quotas only work on overlay2+xfs(pquota); opt-in so
  // creating a server never fails on nodes without quota support.
  diskQuota: process.env.MICA_AGENT_DISK_QUOTA === '1',
  pullTimeoutMs: Number(process.env.MICA_AGENT_PULL_TIMEOUT_MS ?? 600_000),
};

export class AgentError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
const ENV_KEY_RE = /^[A-Z][A-Z0-9_]*$/;
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown, fallback = '') => (typeof v === 'string' ? v : fallback);

/* ------------------------------------------------------------------ */
/* Egg + create-input validation (pure, unit-tested)                   */
/* ------------------------------------------------------------------ */

export interface PortSpec {
  containerPort: number;
  hostPort?: number;
  protocol: 'tcp' | 'udp';
}

/** Hard limits for the code/tool line. The panel computes these from the
 *  tier (server/code-hosting.ts); the agent only validates/clamps and
 *  applies them — it never invents looser values. */
export interface ContainerLimits {
  user: string;
  readonlyRootfs: boolean;
  tmpfsMb: number;
  pidsLimit: number;
  capAdd: string[];
  restartMaxRetry: number;
  nofileSoft: number;
  egressMbps: number;
  egressQuotaGbPerMonth: number;
  labels: Record<string, string>;
}

export interface NormalizedCreate {
  name: string;
  eggId: string;
  image: string;
  startup: string;
  env: Record<string, string>;
  resources: { cpu: number; ramMb: number; diskMb: number };
  ports: PortSpec[];
  fileDenylist: string[];
  templates: Record<string, string>;
  stopCommand: string;
  install: { script: string; container: string; entrypoint: string } | null;
  configFiles: Record<string, { find: Record<string, string> }>;
  start: boolean;
  limits: ContainerLimits | null;
}

const LIMIT_LABEL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

export function normalizeLimits(raw: unknown): ContainerLimits | null {
  if (raw === undefined || raw === null) return null;
  const input = record(raw);
  const user = str(input.user).trim();
  if (!/^\d{1,6}:\d{1,6}$/.test(user) || user.startsWith('0:') || user.endsWith(':0')) {
    throw new AgentError(400, 'limits.user must be a non-root uid:gid');
  }
  const clampInt = (value: unknown, min: number, max: number, field: string) => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > max) throw new AgentError(400, `limits.${field} must be ${min}..${max}`);
    return n;
  };
  const capAddRaw = Array.isArray(input.capAdd) ? input.capAdd : [];
  // Code containers get zero added capabilities; anything else is refused
  // rather than silently granted.
  if (capAddRaw.length) throw new AgentError(400, 'limits.capAdd must be empty for code/tool containers');
  if (input.readonlyRootfs === false) {
    throw new AgentError(400, 'limits.readonlyRootfs must be true for code/tool containers');
  }
  const egressMbps = clampInt(input.egressMbps ?? 5, 1, 1000, 'egressMbps');
  const egressQuotaGbPerMonth = clampInt(input.egressQuotaGbPerMonth ?? 50, 1, 100000, 'egressQuotaGbPerMonth');
  const labels: Record<string, string> = {};
  for (const [key, value] of Object.entries(record(input.labels)).slice(0, 16)) {
    if (LIMIT_LABEL_RE.test(key) && typeof value === 'string' && value.length <= 64) labels[key] = value;
  }
  return {
    user,
    readonlyRootfs: input.readonlyRootfs !== false,
    tmpfsMb: clampInt(input.tmpfsMb ?? 64, 8, 1024, 'tmpfsMb'),
    pidsLimit: clampInt(input.pidsLimit, 16, 4096, 'pidsLimit'),
    capAdd: [],
    restartMaxRetry: clampInt(input.restartMaxRetry ?? 5, 0, 20, 'restartMaxRetry'),
    nofileSoft: clampInt(input.nofileSoft ?? 1024, 64, 16384, 'nofileSoft'),
    egressMbps,
    egressQuotaGbPerMonth,
    // Egress labels are authoritative from validated fields, not caller text:
    // the panel abuse sampler reads tier policy from its own DB, and these
    // labels let node-side tooling (tc/nft) shape per container.
    labels: { ...labels, 'mica.line': 'code', 'mica.egress-mbps': String(egressMbps), 'mica.egress-quota-gb': String(egressQuotaGbPerMonth) },
  };
}

/** Substitute {{VAR}} placeholders from env. Unknown variables are an error
 *  (fail loudly at provisioning instead of starting a broken server).
 *
 *  H1: values may come from a community recipe, so they are always data,
 *  never shell syntax. Shell-safe word values pass raw; anything else is
 *  single-quoted, breaking out of a surrounding quote context first so
 *  `"{{SERVER_NAME}}"` and `SessionName={{SERVER_NAME}}?Port=…` both yield
 *  exactly one word with the literal value. Standalone copy of
 *  server/startup-quote.ts — keep in sync. */
const SHELL_SAFE_VALUE = /^[A-Za-z0-9_@%+=:,./-]+$/;
export function substituteStartup(
  startup: string,
  env: Record<string, string>,
  primaryPort?: number,
): string {
  const quote = (value: string, context: 'none' | 'single' | 'double'): string => {
    if (SHELL_SAFE_VALUE.test(value)) return value;
    const escaped = value.replace(/'/g, `'\\''`);
    if (context === 'single') return escaped;
    if (context === 'double') return `"'${escaped}'"`;
    return `'${escaped}'`;
  };
  const missing: string[] = [];
  let out = '';
  let context: 'none' | 'single' | 'double' = 'none';
  let i = 0;
  while (i < startup.length) {
    if (startup.startsWith('{{', i)) {
      const end = startup.indexOf('}}', i + 2);
      if (end !== -1) {
        const key = startup.slice(i + 2, end).trim();
        if (/^[^{}]+$/.test(key)) {
          let value: string | undefined;
          if (key === 'server.build.default.port') value = primaryPort ? String(primaryPort) : '';
          else if (key === 'server.build.default.ip') value = '0.0.0.0';
          else if (Object.prototype.hasOwnProperty.call(env, key)) value = env[key];
          if (value === undefined) missing.push(key);
          else out += quote(value, context);
          i = end + 2;
          continue;
        }
      }
    }
    const ch = startup[i];
    out += ch;
    if (ch === '\\' && context !== 'single' && i + 1 < startup.length) {
      out += startup[i + 1];
      i += 2;
      continue;
    }
    if (ch === "'" && context !== 'double') context = context === 'single' ? 'none' : 'single';
    else if (ch === '"' && context !== 'single') context = context === 'double' ? 'none' : 'double';
    i += 1;
  }
  if (missing.length) {
    throw new AgentError(400, `startup references unknown variable(s): ${[...new Set(missing)].join(', ')}`);
  }
  return out;
}

function normalizePorts(raw: unknown): PortSpec[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new AgentError(400, 'ports must be an array');
  if (raw.length > 16) throw new AgentError(400, 'at most 16 ports');
  const seen = new Set<string>();
  const ports: PortSpec[] = [];
  for (const item of raw) {
    const obj = typeof item === 'number' ? { containerPort: item } : record(item);
    const containerPort = Number(obj.containerPort ?? obj.port);
    const protocol = str(obj.protocol, 'tcp').toLowerCase();
    const hostPortRaw = obj.hostPort === undefined || obj.hostPort === null || obj.hostPort === 0
      ? undefined
      : Number(obj.hostPort);
    if (!Number.isInteger(containerPort) || containerPort < 1 || containerPort > 65535) {
      throw new AgentError(400, `invalid containerPort: ${String(obj.containerPort ?? obj.port)}`);
    }
    if (protocol !== 'tcp' && protocol !== 'udp') throw new AgentError(400, `invalid protocol: ${protocol}`);
    if (hostPortRaw !== undefined && (!Number.isInteger(hostPortRaw) || hostPortRaw < 1 || hostPortRaw > 65535)) {
      throw new AgentError(400, `invalid hostPort: ${String(obj.hostPort)}`);
    }
    const key = `${containerPort}/${protocol}`;
    if (seen.has(key)) throw new AgentError(400, `duplicate port ${key}`);
    seen.add(key);
    ports.push({ containerPort, hostPort: hostPortRaw, protocol });
  }
  return ports;
}

export function normalizeCreateInput(raw: unknown): NormalizedCreate {
  const input = record(raw);
  const egg = record(input.egg);
  const name = str(input.name).trim();
  if (!NAME_RE.test(name)) {
    throw new AgentError(400, 'name must match [a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}');
  }
  if (egg.schema !== 'mica-egg/1') throw new AgentError(400, 'egg.schema must be mica-egg/1');
  const dockerImages = record(egg.dockerImages);
  const imageValues = Object.values(dockerImages).filter((v): v is string => typeof v === 'string' && !!v);
  if (!imageValues.length) throw new AgentError(400, 'egg has no docker image');
  // egg.startup is optional: without it the image's own entrypoint/cmd
  // runs (web/VPS-style images), with it the agent runs it via sh -c.

  // Image must come from the egg (by value or label) — the create endpoint
  // must not become a run-any-image primitive.
  let image = imageValues[0];
  const requestedImage = str(input.image).trim();
  const requestedLabel = str(input.imageLabel).trim();
  if (requestedLabel) {
    const byLabel = dockerImages[requestedLabel];
    if (typeof byLabel !== 'string' || !byLabel) throw new AgentError(400, `unknown imageLabel: ${requestedLabel}`);
    image = byLabel;
  } else if (requestedImage) {
    if (!imageValues.includes(requestedImage)) throw new AgentError(400, 'image is not one of the egg dockerImages');
    image = requestedImage;
  }

  const resourcesRaw = record(input.resources);
  const cpu = Number(resourcesRaw.cpu ?? 100); // percent: 100 = 1 core (Pterodactyl convention)
  const ramMb = Number(resourcesRaw.ramMb ?? 1024);
  const diskMb = Number(resourcesRaw.diskMb ?? 0);
  if (!Number.isFinite(cpu) || cpu < 10 || cpu > 6400) throw new AgentError(400, 'resources.cpu must be 10..6400 (percent)');
  if (!Number.isFinite(ramMb) || ramMb < 64 || ramMb > 1024 * 1024) throw new AgentError(400, 'resources.ramMb must be 64..1048576');
  if (!Number.isFinite(diskMb) || diskMb < 0 || diskMb > 10 * 1024 * 1024) throw new AgentError(400, 'resources.diskMb out of range');

  const ports = normalizePorts(input.ports);
  const primaryPort = (ports.find((p) => p.protocol === 'tcp') ?? ports[0])?.containerPort;

  // Env: egg variable defaults, overridden by caller env. Egg rules are
  // checked lightly (required / max:N / numeric) — full rule engine lives
  // panel-side; the agent only refuses obviously broken provisioning.
  const env: Record<string, string> = {};
  const variables = Array.isArray(egg.variables) ? egg.variables : [];
  for (const item of variables) {
    const v = record(item);
    const key = str(v.envVariable);
    if (ENV_KEY_RE.test(key)) env[key] = str(v.defaultValue);
  }
  for (const [key, value] of Object.entries(record(input.env))) {
    if (!ENV_KEY_RE.test(key)) throw new AgentError(400, `invalid env name: ${key}`);
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new AgentError(400, `env ${key} must be a string`);
    }
    const text = String(value);
    if (text.length > 4096 || /[\0\r\n]/.test(text)) throw new AgentError(400, `env ${key} too long or contains NUL/newline`);
    env[key] = text;
  }
  for (const item of variables) {
    const v = record(item);
    const key = str(v.envVariable);
    if (!ENV_KEY_RE.test(key)) continue;
    const rules = str(v.rules).split('|');
    const value = env[key] ?? '';
    if (rules.includes('required') && !value) throw new AgentError(400, `variable ${key} is required`);
    const max = rules.find((r) => r.startsWith('max:'));
    if (max && value.length > Number(max.slice(4))) throw new AgentError(400, `variable ${key} exceeds ${max}`);
    if ((rules.includes('numeric') || rules.includes('integer')) && value && !/^-?\d+(\.\d+)?$/.test(value)) {
      throw new AgentError(400, `variable ${key} must be numeric`);
    }
  }
  if (primaryPort && !env.SERVER_PORT) env.SERVER_PORT = String(primaryPort);
  if (!env.SERVER_IP) env.SERVER_IP = '0.0.0.0';

  const startup = str(egg.startup).trim()
    ? substituteStartup(str(egg.startup), env, primaryPort)
    : '';
  if (startup) env.STARTUP = startup;
  env.HOME = CONTAINER_HOME;

  const mica = record(egg.mica);
  const micaFiles = record(mica.files);
  const templates: Record<string, string> = {};
  for (const [tplPath, content] of Object.entries(record(micaFiles.templates)).slice(0, 32)) {
    if (typeof content === 'string' && content.length <= 256 * 1024) templates[tplPath] = content;
  }
  const fileDenylist = (Array.isArray(egg.fileDenylist) ? egg.fileDenylist : [])
    .filter((f): f is string => typeof f === 'string' && !!f)
    .slice(0, 64);
  if (variables.length > 64) throw new AgentError(400, 'egg has too many variables (max 64)');
  if (Object.keys(dockerImages).length > 16) throw new AgentError(400, 'egg has too many dockerImages (max 16)');
  for (const imageValue of imageValues) {
    if (imageValue.length > 256 || /[\s\0]/.test(imageValue)) {
      throw new AgentError(400, 'egg docker image name is invalid');
    }
  }
  if (str(egg.startup).length > 4096) throw new AgentError(400, 'egg.startup too long (max 4096)');
  const stopCommand = str(egg.stopCommand).trim();
  if (stopCommand.length > 500 || /[\u0000-\u0008\u000a-\u001f\u007f]/.test(stopCommand)) {
    throw new AgentError(400, 'egg.stopCommand must be a single console line (max 500)');
  }
  const installScript = str(egg.installScript);
  let install: NormalizedCreate['install'] = null;
  if (installScript.trim()) {
    if (installScript.length > 256 * 1024) throw new AgentError(400, 'egg.installScript too long (max 256KB)');
    const installContainer = str(egg.installContainer, 'alpine:3.19').trim();
    const installEntrypoint = str(egg.installEntrypoint, 'ash').trim();
    if (!installContainer || installContainer.length > 256 || /[\s\0]/.test(installContainer)) {
      throw new AgentError(400, 'egg.installContainer is invalid');
    }
    if (!/^[a-zA-Z0-9_./-]{1,64}$/.test(installEntrypoint)) {
      throw new AgentError(400, 'egg.installEntrypoint is invalid');
    }
    install = { script: installScript, container: installContainer, entrypoint: installEntrypoint };
  }
  const configFiles: NormalizedCreate['configFiles'] = {};
  for (const [cfgPath, rawCfg] of Object.entries(record(egg.configFiles)).slice(0, 32)) {
    const find: Record<string, string> = {};
    for (const [key, value] of Object.entries(record(record(rawCfg).find)).slice(0, 64)) {
      if (typeof value === 'string' && key.length <= 128 && value.length <= 1024) find[key] = value;
    }
    if (Object.keys(find).length) configFiles[cfgPath] = { find };
  }

  return {
    name,
    eggId: str(egg.id, 'egg').slice(0, 64),
    image,
    startup,
    env,
    resources: { cpu, ramMb: Math.round(ramMb), diskMb: Math.round(diskMb) },
    ports,
    fileDenylist,
    templates,
    stopCommand,
    install,
    configFiles,
    start: input.start !== false,
    limits: normalizeLimits(input.limits),
  };
}

/** Docker Engine container-create body for a normalized egg server. */
export function buildContainerSpec(
  n: NormalizedCreate,
  opts: { serverDir: string; networkName: string | null; diskQuota: boolean },
): Record<string, unknown> {
  const exposedPorts: Record<string, object> = {};
  const portBindings: Record<string, Array<{ HostPort: string }>> = {};
  for (const p of n.ports) {
    const key = `${p.containerPort}/${p.protocol}`;
    exposedPorts[key] = {};
    portBindings[key] = [{ HostPort: p.hostPort ? String(p.hostPort) : '' }];
  }
  const memoryBytes = n.resources.ramMb * 1024 * 1024;
  return {
    Image: n.image,
    // With an egg startup: run the substituted command via sh,
    // deterministically across images. (Yolk images also read $STARTUP,
    // which we set, but their entrypoint user-switching is bypassed; see
    // agent/README.md limitations.) Without one, keep the image default
    // entrypoint/cmd untouched.
    ...(n.startup ? { Entrypoint: ['/bin/sh', '-c'], Cmd: [n.startup] } : {}),
    Env: Object.entries(n.env).map(([k, v]) => `${k}=${v}`),
    WorkingDir: CONTAINER_HOME,
    Labels: {
      'mica.managed': 'true',
      'mica.server': n.name,
      'mica.egg': n.eggId,
      ...(n.limits?.labels ?? {}),
    },
    ...(n.limits ? { User: n.limits.user } : {}),
    ExposedPorts: exposedPorts,
    OpenStdin: true,
    AttachStdin: true,
    StdinOnce: false,
    Tty: false,
    HostConfig: {
      Memory: memoryBytes,
      MemorySwap: memoryBytes, // no swap beyond the RAM limit
      NanoCpus: Math.round((n.resources.cpu / 100) * 1e9),
      PidsLimit: n.limits?.pidsLimit ?? 512,
      CapDrop: ['ALL'],
      // Game servers: minimal set so entrypoints can chown + drop to the app
      // user and bind low ports. Code/tool containers (limits set) run as a
      // non-root user on a >1024 port, so they get zero added capabilities.
      CapAdd: n.limits ? [] : ['CHOWN', 'SETUID', 'SETGID', 'DAC_OVERRIDE', 'FOWNER', 'NET_BIND_SERVICE'],
      SecurityOpt: ['no-new-privileges:true'],
      Privileged: false,
      ...(n.limits
        ? {
            ReadonlyRootfs: n.limits.readonlyRootfs,
            Tmpfs: { '/tmp': `rw,noexec,nosuid,size=${n.limits.tmpfsMb}m` },
          }
        : {}),
      LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
      Ulimits: n.limits
        ? [
            { Name: 'nofile', Soft: n.limits.nofileSoft, Hard: n.limits.nofileSoft * 2 },
            { Name: 'nproc', Soft: n.limits.pidsLimit, Hard: n.limits.pidsLimit },
          ]
        : [{ Name: 'nofile', Soft: 4096, Hard: 8192 }],
      Binds: [`${opts.serverDir}:${CONTAINER_HOME}`],
      ...(opts.diskQuota && n.resources.diskMb > 0
        ? { StorageOpt: { size: `${n.resources.diskMb}m` } }
        : {}),
      ...(opts.networkName ? { NetworkMode: opts.networkName } : {}),
      PortBindings: portBindings,
      RestartPolicy: n.limits
        ? { Name: 'on-failure', MaximumRetryCount: n.limits.restartMaxRetry }
        : { Name: 'unless-stopped' },
    },
    ...(opts.networkName
      ? { NetworkingConfig: { EndpointsConfig: { [opts.networkName]: {} } } }
      : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Docker Engine client (unix socket; HTTP only as test override)      */
/* ------------------------------------------------------------------ */

async function docker(pathname: string, init?: RequestInit, timeoutMs = 30_000): Promise<Response> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    if (config.dockerHttp) return await fetch(`${config.dockerHttp}${pathname}`, { ...init, signal });
    return await fetch(`http://docker${pathname}`, { ...init, signal, unix: config.dockerSocket } as RequestInit);
  } catch (error) {
    throw new AgentError(502, `cannot reach Docker daemon: ${error instanceof Error ? error.message : 'unknown'}`);
  }
}

async function readCapped(res: { body: ReadableStream<Uint8Array> | null }, cap: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(), truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > cap) {
      await reader.cancel().catch(() => {});
      const merged = new Uint8Array(cap);
      let offset = 0;
      for (const chunk of [...chunks, value]) {
        const take = Math.min(chunk.length, cap - offset);
        merged.set(chunk.subarray(0, take), offset);
        offset += take;
        if (offset >= cap) break;
      }
      return { bytes: merged, truncated: true };
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return { bytes: merged, truncated: false };
}

async function dockerJson<T>(pathname: string, init?: RequestInit, timeoutMs = 30_000): Promise<T> {
  const res = await docker(pathname, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  }, timeoutMs);
  const { bytes, truncated } = await readCapped(res, 1024 * 1024);
  if (truncated) throw new AgentError(502, 'Docker daemon response too large');
  const text = new TextDecoder().decode(bytes);
  if (!res.ok) {
    let detail = `Docker API ${res.status}`;
    try {
      const parsed = JSON.parse(text) as { message?: string };
      if (parsed.message) detail = parsed.message.slice(0, 300);
    } catch { /* keep default */ }
    const status = res.status === 404 ? 404 : res.status === 409 ? 409 : 502;
    throw new AgentError(status, detail);
  }
  return (text ? JSON.parse(text) : null) as T;
}

/** Scan a Docker pull progress stream for in-stream errors without
 *  buffering it (progress for a large image exceeds any sane cap, and
 *  cancelling the reader can abort the pull itself). */
export async function scanPullStream(body: ReadableStream<Uint8Array> | null): Promise<string | null> {
  if (!body) return null;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  const checkLine = (line: string): string | null => {
    if (!line.includes('"error"')) return null;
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
    // A single progress line is small; bound the buffer against a daemon
    // streaming one endless line.
    if (pending.length > 1024 * 1024) pending = pending.slice(-4096);
  }
  pending += decoder.decode();
  return checkLine(pending);
}

/** Pull image; daemon reports pull failures inside the JSON stream with
 *  HTTP 200, so scan the stream for an error line. */
async function pullImage(image: string): Promise<void> {
  const res = await docker(
    `/images/create?fromImage=${encodeURIComponent(image)}`,
    { method: 'POST' },
    config.pullTimeoutMs,
  );
  if (!res.ok) {
    const { bytes } = await readCapped(res, 8192);
    throw new AgentError(502, `image pull failed (${res.status}): ${new TextDecoder().decode(bytes).slice(0, 200)}`);
  }
  const error = await scanPullStream(res.body);
  if (error) throw new AgentError(502, `image pull failed: ${error}`);
}

/* ------------------------------------------------------------------ */
/* Server directories + metadata                                       */
/* ------------------------------------------------------------------ */

interface ServerMeta {
  name: string;
  eggId: string;
  image: string;
  resources: NormalizedCreate['resources'];
  ports: PortSpec[];
  fileDenylist: string[];
  stopCommand?: string;
  createdAt: number;
}

const serverDir = (name: string) => path.join(config.dataDir, name);
const metaPath = (name: string) => path.join(config.dataDir, '.meta', `${name}.json`);

export function readMetaFile(file: string): ServerMeta | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<ServerMeta>;
    // M11: a torn/foreign meta must read as missing (fail closed in
    // fileOpts), never as an empty denylist / zero quota.
    if (!parsed || typeof parsed.name !== 'string' || !NAME_RE.test(parsed.name)
      || !Array.isArray(parsed.fileDenylist)
      || !parsed.resources || typeof parsed.resources.diskMb !== 'number') return null;
    return parsed as ServerMeta;
  } catch {
    return null;
  }
}

function readMeta(name: string): ServerMeta | null {
  return readMetaFile(metaPath(name));
}

/** Atomic meta write: tmp file in the same directory + fsync + rename, so
 *  a crash or concurrent update can never tear the JSON (M11). */
export function writeMetaFile(file: string, meta: ServerMeta): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(meta, null, 2));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    try {
      const dirFd = fs.openSync(path.dirname(file), 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch { /* directory fsync is best-effort (non-Linux dev) */ }
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

function writeMeta(meta: ServerMeta): void {
  writeMetaFile(metaPath(meta.name), meta);
}

/** Canonicalize `rel` to path segments inside a server directory;
 *  rejects absolute paths and any `..` that would escape. `foo/../.env`
 *  canonicalizes to `.env`, so denylist checks see the real target. */
export function canonicalSegments(rel: string): string[] {
  if (rel.includes('\0')) throw new AgentError(400, 'invalid path');
  if (rel.startsWith('/') || rel.startsWith('\\') || /^[a-zA-Z]:/.test(rel)) {
    throw new AgentError(400, 'path must be relative');
  }
  if (rel.length > 1024) throw new AgentError(400, 'path too long');
  const segments: string[] = [];
  for (const segment of rel.split('/')) {
    // M12: bound depth/segment size so mkdir/delete walks stay finite.
    if (segment.length > 255) throw new AgentError(400, 'path segment too long');
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (!segments.length) throw new AgentError(400, 'path escapes server directory');
      segments.pop();
      continue;
    }
    segments.push(segment);
    if (segments.length > 32) throw new AgentError(400, 'path too deep (max 32 segments)');
  }
  return segments;
}

/** Lexically resolve `rel` inside `base`. Symlink safety is enforced by
 *  the fd-anchored file operations below, not by this lexical join. */
export function resolveWithin(base: string, rel: string): string {
  const segments = canonicalSegments(rel);
  return segments.length ? path.join(base, ...segments) : base;
}

/* ------------------------------------------------------------------ */
/* Container resolution                                                */
/* ------------------------------------------------------------------ */

interface ManagedServer {
  id: string;
  name: string;
  dir: string;
  meta: ServerMeta | null;
  inspect: Record<string, any>;
}

/** Resolve a server by container id or name. Only containers the agent
 *  created (mica.managed label) are visible through /v1/servers/*. */
async function resolveManaged(idOrName: string): Promise<ManagedServer> {
  const candidates = idOrName.startsWith('mica-') ? [idOrName] : [idOrName, `mica-${idOrName}`];
  let inspect: Record<string, any> | null = null;
  for (const candidate of candidates) {
    try {
      inspect = await dockerJson<Record<string, any>>(`/containers/${encodeURIComponent(candidate)}/json`);
      break;
    } catch (error) {
      if (!(error instanceof AgentError) || error.status !== 404) throw error;
    }
  }
  const labels = record(record(inspect?.Config).Labels);
  const name = str(labels['mica.server']);
  if (!inspect || labels['mica.managed'] !== 'true' || labels['mica.installer'] === 'true' || !NAME_RE.test(name)) {
    throw new AgentError(404, 'server not found');
  }
  return { id: str(inspect.Id), name, dir: serverDir(name), meta: readMeta(name), inspect };
}

function parseInspectPorts(inspect: Record<string, any>): Array<PortSpec & { hostPort?: number }> {
  const ports = record(record(inspect.NetworkSettings).Ports);
  const out: Array<PortSpec & { hostPort?: number }> = [];
  for (const [key, bindings] of Object.entries(ports)) {
    const match = /^(\d+)\/(tcp|udp)$/.exec(key);
    if (!match) continue;
    const first = Array.isArray(bindings) ? record(bindings[0]) : {};
    const hostPort = Number(first.HostPort);
    out.push({
      containerPort: Number(match[1]),
      protocol: match[2] as 'tcp' | 'udp',
      hostPort: Number.isInteger(hostPort) && hostPort > 0 ? hostPort : undefined,
    });
  }
  return out.sort((a, b) => a.containerPort - b.containerPort);
}

/* ------------------------------------------------------------------ */
/* Stats + logs (pure helpers, unit-tested)                            */
/* ------------------------------------------------------------------ */

export function computeStats(raw: Record<string, any>): Record<string, unknown> {
  const cpu = record(raw.cpu_stats);
  const pre = record(raw.precpu_stats);
  const cpuUsage = record(cpu.cpu_usage);
  const preUsage = record(pre.cpu_usage);
  const cpuDelta = Number(cpuUsage.total_usage ?? 0) - Number(preUsage.total_usage ?? 0);
  const systemDelta = Number(cpu.system_cpu_usage ?? 0) - Number(pre.system_cpu_usage ?? 0);
  const onlineCpus = Number(cpu.online_cpus ?? (Array.isArray(cpuUsage.percpu_usage) ? cpuUsage.percpu_usage.length : 1)) || 1;
  const cpuPercent = cpuDelta > 0 && systemDelta > 0
    ? Math.round((cpuDelta / systemDelta) * onlineCpus * 100 * 100) / 100
    : 0;
  const memory = record(raw.memory_stats);
  const memoryDetail = record(memory.stats);
  const cache = Number(memoryDetail.inactive_file ?? memoryDetail.total_inactive_file ?? memoryDetail.cache ?? 0);
  const memoryUsed = Math.max(0, Number(memory.usage ?? 0) - (Number.isFinite(cache) ? cache : 0));
  const memoryLimit = Number(memory.limit ?? 0);
  const networksRaw = record(raw.networks);
  let rx = 0;
  let tx = 0;
  const networks: Record<string, { rxBytes: number; txBytes: number }> = {};
  for (const [iface, value] of Object.entries(networksRaw).slice(0, 8)) {
    const net = record(value);
    const rxBytes = Number(net.rx_bytes ?? 0);
    const txBytes = Number(net.tx_bytes ?? 0);
    networks[iface.slice(0, 32)] = { rxBytes, txBytes };
    rx += rxBytes;
    tx += txBytes;
  }
  return {
    cpuPercent,
    onlineCpus,
    memoryUsedBytes: memoryUsed,
    memoryLimitBytes: memoryLimit,
    memoryPercent: memoryLimit > 0 ? Math.round((memoryUsed / memoryLimit) * 100 * 100) / 100 : 0,
    networkRxBytes: rx,
    networkTxBytes: tx,
    networks,
    pids: Number(record(raw.pids_stats).current ?? 0),
  };
}

/** Docker logs with Tty=false are multiplexed: 8-byte frame headers
 *  (stream byte + 3 zero bytes + big-endian length). Strip them when the
 *  buffer is framed; pass plain text through untouched. */
export function demuxDockerLogs(buf: Uint8Array): Uint8Array {
  const framed = buf.length >= 8
    && (buf[0] === 0 || buf[0] === 1 || buf[0] === 2)
    && buf[1] === 0 && buf[2] === 0 && buf[3] === 0;
  if (!framed) return buf;
  const parts: Uint8Array[] = [];
  let offset = 0;
  let total = 0;
  while (offset + 8 <= buf.length) {
    const stream = buf[offset];
    if ((stream !== 0 && stream !== 1 && stream !== 2) || buf[offset + 1] !== 0 || buf[offset + 2] !== 0 || buf[offset + 3] !== 0) break;
    const length = (buf[offset + 4] << 24) | (buf[offset + 5] << 16) | (buf[offset + 6] << 8) | buf[offset + 7];
    if (length < 0 || offset + 8 + length > buf.length) break;
    parts.push(buf.subarray(offset + 8, offset + 8 + length));
    total += length;
    offset += 8 + length;
  }
  if (!parts.length) return buf;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Handlers                                                            */
/* ------------------------------------------------------------------ */

/** Substitute {{env.X}} / {{server.build.default.port}} in egg config
 *  values; unknown placeholders are left untouched. */
export function substituteConfigValue(value: string, env: Record<string, string>, primaryPort?: number): string {
  return value.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (whole, rawKey: string) => {
    const key = rawKey.trim();
    if (key === 'server.build.default.port') return primaryPort ? String(primaryPort) : whole;
    if (key === 'server.build.default.ip') return '0.0.0.0';
    if (key.startsWith('env.') && env[key.slice(4)] !== undefined) return env[key.slice(4)];
    if (env[key] !== undefined) return env[key];
    return whole;
  });
}

/** Apply egg configFiles `find` replacements to existing files in the
 *  server dir (properties-style `key=value` and yaml-style `key: value`
 *  lines). Missing files are skipped — the install script / first boot
 *  creates them; full PTDL parsers (json/xml) are not emulated. */
export function applyConfigFiles(n: NormalizedCreate, dir: string): void {
  const primaryPort = (n.ports.find((port) => port.protocol === 'tcp') ?? n.ports[0])?.containerPort;
  for (const [cfgPath, cfg] of Object.entries(n.configFiles)) {
    let existing: { content: Buffer };
    try {
      existing = readFileWithin(dir, cfgPath, { containWithin: path.dirname(dir) });
    } catch {
      continue;
    }
    let text = existing.content.toString('utf8');
    let changed = false;
    for (const [key, rawValue] of Object.entries(cfg.find)) {
      const value = substituteConfigValue(rawValue, n.env, primaryPort);
      // L4: a value with a newline would inject extra config lines.
      if (/[\r\n]/.test(value)) continue;
      const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const lineRe = new RegExp(`^(${escaped}\s*[:=]\s*).*$`, 'm');
      if (lineRe.test(text)) {
        // L4: function replacer — $&, $', $$ in values stay literal.
        text = text.replace(lineRe, (_m, prefix: string) => `${prefix}${value}`);
        changed = true;
      }
    }
    if (changed) {
      try {
        writeFileWithin(dir, cfgPath, new TextEncoder().encode(text), { containWithin: path.dirname(dir) });
      } catch { /* config apply must not fail provisioning */ }
    }
  }
}

/** Run the egg install script in a throwaway container (server dir bound
 *  at /mnt/server, Pterodactyl convention). Non-zero exit = provisioning
 *  failure with the tail of the installer log. */
async function runInstallScript(n: NormalizedCreate, dir: string, network: string): Promise<void> {
  const install = n.install!;
  await pullImage(install.container);
  const created = await dockerJson<{ Id: string }>(
    `/containers/create?name=${encodeURIComponent(`mica-${n.name}-install`)}`,
    {
      method: 'POST',
      body: JSON.stringify({
        Image: install.container,
        Entrypoint: [install.entrypoint, '-c'],
        Cmd: [install.script],
        Env: Object.entries(n.env).map(([k, v]) => `${k}=${v}`),
        WorkingDir: '/mnt/server',
        Labels: { 'mica.managed': 'true', 'mica.server': n.name, 'mica.installer': 'true' },
        HostConfig: {
          Memory: Math.max(256, n.resources.ramMb) * 1024 * 1024,
          MemorySwap: Math.max(256, n.resources.ramMb) * 1024 * 1024,
          NanoCpus: Math.round((n.resources.cpu / 100) * 1e9),
          PidsLimit: 512,
          CapDrop: ['ALL'],
          CapAdd: ['CHOWN', 'SETUID', 'SETGID', 'DAC_OVERRIDE', 'FOWNER'],
          SecurityOpt: ['no-new-privileges:true'],
          Privileged: false,
          Binds: [`${dir}:/mnt/server`],
          NetworkMode: network,
          LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '1' } },
        },
      }),
    },
  );
  if (!created?.Id) throw new AgentError(502, 'Docker daemon did not return an installer container id');
  try {
    await dockerJson(`/containers/${encodeURIComponent(created.Id)}/start`, { method: 'POST' });
    const waited = await dockerJson<{ StatusCode?: number }>(
      `/containers/${encodeURIComponent(created.Id)}/wait`,
      { method: 'POST' },
      config.pullTimeoutMs,
    );
    if (waited?.StatusCode !== 0) {
      const logRes = await docker(`/containers/${encodeURIComponent(created.Id)}/logs?stdout=1&stderr=1&tail=50`)
        .catch(() => null);
      let tail = '';
      if (logRes) {
        const { bytes } = await readCapped(logRes, 8192);
        tail = new TextDecoder().decode(demuxDockerLogs(bytes)).trim().slice(-500);
      }
      throw new AgentError(502, `egg install script failed (exit ${waited?.StatusCode ?? 'unknown'})${tail ? `: ${tail}` : ''}`);
    }
  } finally {
    await dockerJson(`/containers/${encodeURIComponent(created.Id)}?force=1&v=0`, { method: 'DELETE' }, 30_000)
      .catch(() => {});
  }
}

/* M3/M4: per-server async mutex. Create/delete/power/resource changes and
   file mutations for one server serialize, so a provisioning retry cannot
   race the original create (orphan cleanup deleting the winner), delete
   cannot rm -rf under a running install, and parallel uploads cannot each
   pass the disk-quota check against the same baseline. */
const serverLocks = new Map<string, Promise<unknown>>();
export function withServerLock<T>(name: string, fn: () => Promise<T> | T): Promise<T> {
  const key = name.slice(0, 64);
  const previous = serverLocks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(fn);
  const tracked = run.catch(() => {});
  serverLocks.set(key, tracked);
  void tracked.finally(() => {
    if (serverLocks.get(key) === tracked) serverLocks.delete(key);
  });
  return run;
}

async function createServer(raw: unknown): Promise<Response> {
  const n = normalizeCreateInput(raw);
  await pullImage(n.image);

  const dir = serverDir(n.name);
  try {
    const lst = fs.lstatSync(dir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new AgentError(403, 'server directory exists and is not a directory');
    }
  } catch (error) {
    if (error instanceof AgentError) throw error;
    fs.mkdirSync(dir, { recursive: true });
  }
  // Egg file templates (eula.txt, ...): create only when missing so a
  // reinstall with kept files never clobbers customer edits. Written via
  // the fd-anchored file API so a planted symlink cannot redirect them.
  for (const [tplPath, content] of Object.entries(n.templates)) {
    try {
      writeFileWithin(dir, tplPath, new TextEncoder().encode(content), {
        exclusive: true,
        containWithin: config.dataDir,
      });
    } catch { /* a bad/existing template path must not fail provisioning */ }
  }
  const existingMeta = readMeta(n.name);
  writeMeta({
    name: n.name,
    eggId: n.eggId,
    image: n.image,
    resources: n.resources,
    ports: n.ports,
    fileDenylist: n.fileDenylist,
    stopCommand: n.stopCommand,
    createdAt: existingMeta?.createdAt ?? Date.now(),
  });

  // Dedicated bridge per server so customers cannot see each other.
  // 409 = reuse the existing network; any other failure aborts instead of
  // silently falling back to the shared default bridge (isolation loss).
  const networkName = `mica-${n.name}`;
  let networkCreated = false;
  try {
    await dockerJson('/networks/create', {
      method: 'POST',
      body: JSON.stringify({ Name: networkName, Driver: 'bridge', Labels: { 'mica.managed': 'true', 'mica.server': n.name } }),
    }, 10_000);
    networkCreated = true;
  } catch (error) {
    if (!(error instanceof AgentError) || error.status !== 409) throw error;
  }
  const network = networkName;

  // Egg install script: run once (marker file) in a throwaway installer
  // container with the server dir at /mnt/server, before the main
  // container exists. A failed install fails provisioning loudly.
  if (n.install && !fs.existsSync(path.join(dir, '.mica-installed'))) {
    await runInstallScript(n, dir, network);
    try {
      writeFileWithin(dir, '.mica-installed', new TextEncoder().encode(new Date().toISOString()), {
        containWithin: config.dataDir,
      });
    } catch { /* marker is best-effort; install already succeeded */ }
  }
  applyConfigFiles(n, dir);

  let containerId: string;
  const createContainer = () => dockerJson<{ Id: string }>(
    `/containers/create?name=${encodeURIComponent(`mica-${n.name}`)}`,
    { method: 'POST', body: JSON.stringify(buildContainerSpec(n, { serverDir: dir, networkName: network, diskQuota: config.diskQuota })) },
  );
  try {
    let created: { Id: string };
    try {
      created = await createContainer();
    } catch (error) {
      // Orphan from a previous partial attempt: only remove it when it is
      // one of ours (managed label for this server), then create fresh.
      if (!(error instanceof AgentError) || error.status !== 409) throw error;
      const orphan = await resolveManaged(n.name).catch(() => null);
      if (!orphan) throw error;
      await docker(`/containers/${encodeURIComponent(orphan.id)}/stop?t=5`, { method: 'POST' }, 20_000).catch(() => {});
      await dockerJson(`/containers/${encodeURIComponent(orphan.id)}?force=1&v=0`, { method: 'DELETE' }, 30_000);
      created = await createContainer();
    }
    if (!created?.Id) throw new AgentError(502, 'Docker daemon did not return a container id');
    containerId = created.Id;
  } catch (error) {
    if (networkCreated) {
      await docker(`/networks/${encodeURIComponent(networkName)}`, { method: 'DELETE' }).catch(() => {});
    }
    throw error;
  }

  let running = false;
  if (n.start) {
    try {
      await dockerJson(`/containers/${encodeURIComponent(containerId)}/start`, { method: 'POST' });
      running = true;
    } catch (error) {
      // Container exists; hand the id back so the panel can retry/delete.
      return json({
        error: error instanceof Error ? error.message : 'container start failed',
        id: containerId,
        name: n.name,
      }, 502);
    }
  }

  const inspect = await dockerJson<Record<string, any>>(`/containers/${encodeURIComponent(containerId)}/json`)
    .catch(() => ({} as Record<string, any>));
  return json({
    id: containerId,
    name: n.name,
    egg: n.eggId,
    image: n.image,
    running,
    network,
    resources: n.resources,
    diskQuotaEnforced: config.diskQuota && n.resources.diskMb > 0,
    // Requested order (primary first), not numeric: the panel picks the
    // first published host port as the service's main port.
    ports: (() => {
      const inspected = parseInspectPorts(inspect);
      const ordered = n.ports.flatMap((spec) => {
        const found = inspected.find((port) => port.containerPort === spec.containerPort && port.protocol === spec.protocol);
        return found ? [found] : [];
      });
      return ordered.length ? ordered : inspected;
    })(),
  }, 201);
}

async function deleteServer(idOrName: string, keepFiles: boolean): Promise<Response> {
  let server: ManagedServer | null = null;
  try {
    server = await resolveManaged(idOrName);
  } catch (error) {
    // Container already gone (manual docker rm): still allow cleaning up
    // files/network when addressed by server name with known metadata.
    if (!(error instanceof AgentError) || error.status !== 404 || !NAME_RE.test(idOrName)) throw error;
    if (!readMeta(idOrName)) throw error;
  }
  const name = server?.name ?? idOrName;
  if (server) {
    await docker(`/containers/${encodeURIComponent(server.id)}/stop?t=10`, { method: 'POST' }, 20_000).catch(() => {});
    await dockerJson(`/containers/${encodeURIComponent(server.id)}?force=1&v=0`, { method: 'DELETE' })
      .catch((error: unknown) => {
        if (!(error instanceof AgentError) || error.status !== 404) throw error;
      });
  }
  await docker(`/networks/${encodeURIComponent(`mica-${name}`)}`, { method: 'DELETE' }).catch(() => {});
  if (!keepFiles) {
    fs.rmSync(serverDir(name), { recursive: true, force: true });
    fs.rmSync(metaPath(name), { force: true });
  }
  return json({ ok: true, name, filesKept: keepFiles });
}

/** Power a managed server. Stop/restart first sends the egg stopCommand
 *  to the console stdin (graceful world save) and waits up to 10s for the
 *  process to exit before falling back to Docker stop (SIGTERM). */
async function powerServer(server: ManagedServer, action: string): Promise<Response> {
  if (!['start', 'stop', 'restart', 'kill'].includes(action)) {
    throw new AgentError(400, 'action must be start|stop|restart|kill');
  }
  const stopCommand = server.meta?.stopCommand?.trim();
  if ((action === 'stop' || action === 'restart') && stopCommand
    && record(server.inspect.State).Running === true) {
    try {
      await sendCommand(server, stopCommand);
      for (let attempt = 0; attempt < 20; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        const inspect = await dockerJson<Record<string, any>>(
          `/containers/${encodeURIComponent(server.id)}/json`, undefined, 5_000,
        ).catch(() => null);
        if (!inspect || record(inspect.State).Running !== true) break;
      }
    } catch { /* fall through to Docker stop */ }
  }
  if (action === 'restart') {
    await powerContainer(server.id, 'stop').catch(() => {});
    return powerContainer(server.id, 'start');
  }
  return powerContainer(server.id, action);
}

async function powerContainer(id: string, action: string): Promise<Response> {
  if (!['start', 'stop', 'restart', 'kill'].includes(action)) {
    throw new AgentError(400, 'action must be start|stop|restart|kill');
  }
  const query = action === 'stop' || action === 'restart' ? '?t=10' : '';
  const res = await docker(`/containers/${encodeURIComponent(id)}/${action}${query}`, { method: 'POST' }, 30_000);
  if (res.status === 404) throw new AgentError(404, 'container not found');
  if (!res.ok && res.status !== 304) {
    const { bytes } = await readCapped(res, 8192);
    throw new AgentError(502, `power ${action} failed (${res.status}): ${new TextDecoder().decode(bytes).slice(0, 200)}`);
  }
  return json({ ok: true, action });
}

async function containerLogs(id: string, tailParam: string | null): Promise<Response> {
  const tail = Math.min(1000, Math.max(1, Number(tailParam ?? 200) || 200));
  const res = await docker(`/containers/${encodeURIComponent(id)}/logs?stdout=1&stderr=1&tail=${tail}`);
  if (res.status === 404) throw new AgentError(404, 'container not found');
  if (!res.ok) throw new AgentError(502, `logs failed (${res.status})`);
  // Read with headroom for frame headers, demux, then cap the tail.
  const { bytes } = await readCapped(res, MAX_LOG_BYTES * 2);
  const plain = demuxDockerLogs(bytes);
  const capped = plain.slice(Math.max(0, plain.length - MAX_LOG_BYTES));
  return new Response(capped, { headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

async function serverStats(server: ManagedServer): Promise<Response> {
  const running = record(server.inspect.State).Running === true;
  if (!running) {
    return json({
      running: false, cpuPercent: 0, onlineCpus: 0, memoryUsedBytes: 0,
      memoryLimitBytes: server.meta ? server.meta.resources.ramMb * 1024 * 1024 : 0,
      memoryPercent: 0, networkRxBytes: 0, networkTxBytes: 0, networks: {}, pids: 0,
    });
  }
  const raw = await dockerJson<Record<string, any>>(
    `/containers/${encodeURIComponent(server.id)}/stats?stream=false`, undefined, 10_000,
  );
  return json({ running: true, ...computeStats(raw) });
}


/** Send one line to the server process stdin via the Docker attach
 *  endpoint (HTTP hijack). Customer input is data on stdin, never a shell
 *  command; there is deliberately no exec endpoint. */
async function sendCommand(server: ManagedServer, rawCommand: string): Promise<Response> {
  const command = rawCommand.trim();
  if (!command || command.length > 500 || /[\u0000-\u0008\u000a-\u001f\u007f]/.test(command)) {
    throw new AgentError(400, 'command must be 1-500 characters without control characters');
  }
  const state = record(server.inspect.State);
  if (state.Running !== true) throw new AgentError(409, 'server is not running');
  const cfg = record(server.inspect.Config);
  if (!cfg.OpenStdin || !cfg.AttachStdin) {
    throw new AgentError(409, 'container was created without stdin console; recreate it to send commands');
  }
  const attachPath = `/containers/${encodeURIComponent(server.id)}/attach?stream=true&stdin=true&stdout=false&stderr=false&logs=false`;
  const headers = [
    `POST ${attachPath} HTTP/1.1`,
    'Host: docker',
    'Connection: Upgrade',
    'Upgrade: tcp',
    'Content-Type: application/octet-stream',
    '',
    '',
  ].join('\r\n');
  await new Promise<void>((resolvePromise, rejectPromise) => {
    let socket: Socket;
    let settled = false;
    const fail = (message: string, status = 502) => {
      if (settled) return;
      settled = true;
      socket?.destroy();
      rejectPromise(new AgentError(status, message));
    };
    const done = () => {
      if (settled) return;
      settled = true;
      resolvePromise();
    };
    if (config.dockerHttp) {
      const url = new URL(config.dockerHttp);
      socket = netConnect({ host: url.hostname, port: Number(url.port || 80) });
    } else {
      socket = netConnect(config.dockerSocket);
    }
    socket.setTimeout(5_000, () => fail('timed out sending console command'));
    socket.on('error', () => fail('cannot reach Docker daemon'));
    socket.on('connect', () => socket.write(headers));
    let received = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      const headerEnd = received.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        if (received.length > 16_384) fail('invalid attach response from Docker daemon');
        return;
      }
      const statusLine = received.subarray(0, headerEnd).toString('latin1').split('\r\n')[0];
      const status = Number(statusLine.match(/HTTP\/\d\.\d\s+(\d{3})/)?.[1] ?? 0);
      if (status === 101 || status === 200) {
        socket.end(`${command}\n`, () => done());
      } else {
        fail(
          status === 409
            ? 'container does not accept stdin (recreate it to enable the console)'
            : `Docker daemon refused console attach (${status || 'unknown'})`,
          status === 409 ? 409 : 502,
        );
      }
    });
    socket.on('close', () => {
      if (!settled) fail('console attach connection closed before the command was sent');
    });
  });
  return json({ ok: true });
}

/** Apply new CPU/RAM limits to the running container (Docker update API).
 *  Disk quota (StorageOpt) is create-time only in Docker, so a changed
 *  disk size is reported as diskPending instead of silently pretending. */
async function updateResources(server: ManagedServer, raw: unknown): Promise<Response> {
  const input = record(raw);
  const cpu = Number(input.cpu);
  const ramMb = Number(input.ramMb);
  const diskMb = input.diskMb === undefined ? undefined : Number(input.diskMb);
  if (!Number.isFinite(cpu) || cpu < 10 || cpu > 6400) {
    throw new AgentError(400, 'cpu must be 10..6400 (percent)');
  }
  if (!Number.isFinite(ramMb) || ramMb < 64 || ramMb > 1024 * 1024) {
    throw new AgentError(400, 'ramMb must be 64..1048576');
  }
  if (diskMb !== undefined && (!Number.isFinite(diskMb) || diskMb < 0 || diskMb > 10 * 1024 * 1024)) {
    throw new AgentError(400, 'diskMb out of range');
  }
  if (!server.meta) {
    throw new AgentError(503, 'server metadata is missing or corrupt; recreate the server');
  }
  const memoryBytes = Math.round(ramMb) * 1024 * 1024;
  await dockerJson(`/containers/${encodeURIComponent(server.id)}/update`, {
    method: 'POST',
    body: JSON.stringify({
      Memory: memoryBytes,
      MemorySwap: memoryBytes,
      NanoCpus: Math.round((cpu / 100) * 1e9),
    }),
  });
  const previousDiskMb = server.meta?.resources.diskMb ?? 0;
  const diskPending = diskMb !== undefined && Math.round(diskMb) !== previousDiskMb;
  writeMeta({
    ...server.meta,
    resources: { cpu, ramMb: Math.round(ramMb), diskMb: previousDiskMb },
  });
  return json({
    ok: true,
    resources: { cpu, ramMb: Math.round(ramMb), diskMb: previousDiskMb },
    diskPending,
    ...(diskPending ? { requestedDiskMb: Math.round(diskMb!) } : {}),
  });
}

/* File API: the server directory is a bind mount on this node, so the
 * agent reads/writes it directly — no Docker exec, no shell, and it works
 * while the container is stopped.
 *
 * Symlink-race safety: customer code inside the container can swap path
 * components for symlinks at any moment, so lexical/realpath checks done
 * before an await (or before mkdir/rename) are not enough. Instead every
 * operation anchors the parent directory with an open file descriptor and
 * addresses children through /proc/self/fd/<fd>/... (openat semantics on
 * Linux): the fd pins the directory inode, each component is opened with
 * O_NOFOLLOW|O_DIRECTORY, and temp-file creation + rename happen through
 * the anchored parent, so a swapped-in symlink can never redirect the
 * write outside the server directory. Without /proc (non-Linux dev), it
 * falls back to lstat-checked lexical paths with revalidation. */

interface AnchoredDir {
  /** Path prefix that resolves to the pinned directory. */
  path: string;
  close: () => void;
}

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_DIRECTORY = fs.constants.O_DIRECTORY ?? 0;
let procFdCache: boolean | undefined;
function hasProcFd(): boolean {
  if (procFdCache === undefined) {
    try {
      fs.accessSync('/proc/self/fd');
      procFdCache = true;
    } catch {
      procFdCache = false;
    }
  }
  return procFdCache;
}

function openDirAnchored(dirPath: string): AnchoredDir {
  if (!hasProcFd()) return { path: dirPath, close: () => {} };
  const fd = fs.openSync(dirPath, fs.constants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  return {
    path: `/proc/self/fd/${fd}`,
    close: () => { try { fs.closeSync(fd); } catch { /* already closed */ } },
  };
}

/** Anchor the server directory itself. Its realpath must stay inside the
 *  agent data dir, so a swapped server-dir symlink cannot redirect file
 *  operations to another customer's directory or a host path. */
function anchorBase(base: string, containWithin?: string): AnchoredDir {
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(base);
  } catch {
    throw new AgentError(404, 'server directory not found');
  }
  if (!lst.isDirectory()) throw new AgentError(403, 'server directory is not a directory');
  const anchored = openDirAnchored(base);
  try {
    if (containWithin) {
      const real = hasProcFd() ? fs.readlinkSync(anchored.path) : fs.realpathSync(base);
      const containerReal = fs.realpathSync(containWithin);
      if (real !== containerReal && !real.startsWith(containerReal + path.sep)) {
        throw new AgentError(403, 'server directory escapes the agent data directory');
      }
    }
  } catch (error) {
    anchored.close();
    throw error;
  }
  return anchored;
}

/** Walk `segments` from the anchored base, opening each component with
 *  O_NOFOLLOW so symlink components are refused, optionally creating
 *  missing directories one level at a time (never recursive mkdir through
 *  an unchecked path). Returns the anchored final directory. */
function anchorSegments(
  base: string,
  segments: string[],
  opts: { create?: boolean; containWithin?: string } = {},
): AnchoredDir {
  let current = anchorBase(base, opts.containWithin);
  try {
    for (const segment of segments) {
      const childPath = `${current.path}/${segment}`;
      let lst: fs.Stats | null = null;
      try {
        lst = fs.lstatSync(childPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (!lst) {
        if (!opts.create) throw new AgentError(404, 'directory not found');
        fs.mkdirSync(childPath);
        lst = fs.lstatSync(childPath);
      }
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        throw new AgentError(403, 'path escapes server directory (symlink)');
      }
      const next = openDirAnchored(childPath);
      current.close();
      current = next;
    }
    return current;
  } catch (error) {
    current.close();
    throw error;
  }
}

export interface FileOpOptions {
  denylist?: string[];
  containWithin?: string;
}

function assertNotDenied(
  denylist: string[] | undefined,
  segments: string[],
  opts: { protectAncestors?: boolean } = {},
): void {
  if (!denylist?.length) return;
  const normalized = segments.join('/');
  for (const entry of denylist) {
    let denied: string;
    try {
      denied = canonicalSegments(entry.replace(/^\/+/, '')).join('/');
    } catch {
      continue;
    }
    if (!denied) continue;
    // M2: destructive ops on a PARENT of a denylisted entry destroy/move
    // the protected file too, so ancestors are denied for those ops.
    // Listing a parent stays allowed (the entry itself is hidden).
    if (normalized === denied || normalized.startsWith(`${denied}/`)
      || (opts.protectAncestors && denied.startsWith(`${normalized}/`))) {
      throw new AgentError(403, 'path is denylisted by the egg');
    }
  }
}

function fileSegments(rel: string): string[] {
  const segments = canonicalSegments(rel);
  if (!segments.length) throw new AgentError(400, 'path is required');
  return segments;
}

export function listFilesWithin(base: string, rel: string, opts: FileOpOptions = {}) {
  const segments = canonicalSegments(rel || '.');
  assertNotDenied(opts.denylist, segments);
  const dir = anchorSegments(base, segments, { containWithin: opts.containWithin });
  try {
    // M12: stop reading a huge directory after a bounded sample instead
    // of materializing/sorting every name on the event loop.
    const names: string[] = [];
    let truncated = false;
    const handle = fs.opendirSync(dir.path);
    try {
      for (;;) {
        const entry = handle.readSync();
        if (!entry) break;
        if (names.length >= MAX_LIST_ENTRIES * 5) { truncated = true; break; }
        names.push(entry.name);
      }
    } finally {
      handle.closeSync();
    }
    names.sort((a, b) => a.localeCompare(b));
    const entries = [];
    for (const entryName of names.slice(0, MAX_LIST_ENTRIES)) {
      if (opts.denylist?.length) {
        try {
          assertNotDenied(opts.denylist, [...segments, entryName]);
        } catch {
          continue;
        }
      }
      try {
        const lst = fs.lstatSync(`${dir.path}/${entryName}`);
        entries.push({
          name: entryName,
          type: lst.isSymbolicLink() ? 'symlink' : lst.isDirectory() ? 'dir' : lst.isFile() ? 'file' : 'other',
          size: lst.isFile() ? lst.size : 0,
          modifiedAt: Math.round(lst.mtimeMs),
        });
      } catch { /* entry vanished mid-list */ }
    }
    entries.sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name));
    return { path: segments.join('/') || '.', entries, truncated: truncated || names.length > MAX_LIST_ENTRIES };
  } finally {
    dir.close();
  }
}

export function readFileWithin(base: string, rel: string, opts: FileOpOptions = {}) {
  const segments = fileSegments(rel);
  assertNotDenied(opts.denylist, segments);
  const parent = anchorSegments(base, segments.slice(0, -1), { containWithin: opts.containWithin });
  try {
    let fd: number;
    try {
      fd = fs.openSync(`${parent.path}/${segments[segments.length - 1]}`,
        fs.constants.O_RDONLY | O_NOFOLLOW);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') throw new AgentError(404, 'file not found');
      if (code === 'ELOOP' || code === 'ENOTDIR') {
        throw new AgentError(400, 'refusing to read through a symlink');
      }
      throw error;
    }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw new AgentError(400, 'path is not a file');
      if (stat.size > MAX_FILE_BYTES) throw new AgentError(413, `file exceeds ${MAX_FILE_BYTES} bytes`);
      const buf = Buffer.alloc(stat.size);
      fs.readSync(fd, buf, 0, stat.size, 0);
      return { content: buf, size: stat.size, modifiedAt: Math.round(stat.mtimeMs) };
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    parent.close();
  }
}

export function writeFileWithin(
  base: string,
  rel: string,
  body: Uint8Array,
  opts: FileOpOptions & { exclusive?: boolean; maxBytes?: number } = {},
) {
  const maxBytes = opts.maxBytes ?? MAX_FILE_BYTES;
  if (body.length > maxBytes) throw new AgentError(413, `file exceeds ${maxBytes} bytes`);
  const segments = fileSegments(rel);
  assertNotDenied(opts.denylist, segments);
  const parent = anchorSegments(base, segments.slice(0, -1), {
    create: true,
    containWithin: opts.containWithin,
  });
  const name = segments[segments.length - 1];
  const target = `${parent.path}/${name}`;
  try {
    try {
      const lst = fs.lstatSync(target);
      if (opts.exclusive) throw new AgentError(409, 'file already exists');
      if (lst.isSymbolicLink()) throw new AgentError(400, 'refusing to write through a symlink');
      if (!lst.isFile()) throw new AgentError(400, 'path exists and is not a file');
    } catch (error) {
      if (error instanceof AgentError) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      /* does not exist yet: fine */
    }
    // Atomic replace via a temp file created inside the anchored parent;
    // rename through the same anchor cannot be redirected by a symlink
    // swapped in for the parent, and rename never follows a destination
    // symlink (it replaces the link itself, inside the server dir).
    const tmp = `${parent.path}/.mica-tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
    try {
      fs.writeFileSync(tmp, body, { flag: 'wx' });
      fs.renameSync(tmp, target);
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      throw error;
    }
    return { path: segments.join('/'), size: body.length };
  } finally {
    parent.close();
  }
}

export function mkdirWithin(base: string, rel: string, opts: FileOpOptions = {}) {
  const segments = fileSegments(rel);
  assertNotDenied(opts.denylist, segments);
  const dir = anchorSegments(base, segments, { create: true, containWithin: opts.containWithin });
  dir.close();
  return { path: segments.join('/') };
}

export function renameWithin(base: string, fromRel: string, toRel: string, opts: FileOpOptions = {}) {
  const from = fileSegments(fromRel);
  const to = fileSegments(toRel);
  assertNotDenied(opts.denylist, from, { protectAncestors: true });
  assertNotDenied(opts.denylist, to, { protectAncestors: true });
  const fromParent = anchorSegments(base, from.slice(0, -1), { containWithin: opts.containWithin });
  try {
    const toParent = anchorSegments(base, to.slice(0, -1), {
      create: true,
      containWithin: opts.containWithin,
    });
    try {
      const src = `${fromParent.path}/${from[from.length - 1]}`;
      const dst = `${toParent.path}/${to[to.length - 1]}`;
      try {
        fs.lstatSync(src);
      } catch {
        throw new AgentError(404, 'file not found');
      }
      let dstExists = true;
      try {
        fs.lstatSync(dst);
      } catch {
        dstExists = false;
      }
      if (dstExists) throw new AgentError(409, 'destination already exists');
      fs.renameSync(src, dst);
      return { from: from.join('/'), to: to.join('/') };
    } finally {
      toParent.close();
    }
  } finally {
    fromParent.close();
  }
}

const MAX_DELETE_ENTRIES = 200_000;
const MAX_DELETE_DEPTH = 64;

/** Iterative, entry-budgeted recursive delete (M12): deep/wide customer
 *  trees cannot stack-overflow or stall the agent unboundedly. A counting
 *  pass refuses over-budget trees before anything is deleted; the delete
 *  pass is post-order through fd-anchored directories (symlinks are
 *  unlinked, never followed), holding one fd per depth level. */
function deleteAnchored(parent: AnchoredDir, name: string): void {
  const target = `${parent.path}/${name}`;
  const lst = fs.lstatSync(target);
  if (!lst.isDirectory() || lst.isSymbolicLink()) {
    fs.unlinkSync(target);
    return;
  }
  interface Frame {
    dir: AnchoredDir;
    parentDir: AnchoredDir;
    name: string;
    names: string[];
    index: number;
    depth: number;
  }
  const walk = (deleteEntries: boolean): void => {
    let seen = 0;
    const rootDir = openDirAnchored(target);
    const stack: Frame[] = [{
      dir: rootDir, parentDir: parent, name,
      names: fs.readdirSync(rootDir.path), index: 0, depth: 1,
    }];
    try {
      while (stack.length) {
        const frame = stack[stack.length - 1];
        if (frame.index >= frame.names.length) {
          frame.dir.close();
          stack.pop();
          if (deleteEntries) fs.rmdirSync(`${frame.parentDir.path}/${frame.name}`);
          continue;
        }
        const entryName = frame.names[frame.index++];
        if (++seen > MAX_DELETE_ENTRIES) {
          throw new AgentError(413, `directory has too many entries to delete at once (max ${MAX_DELETE_ENTRIES})`);
        }
        const childPath = `${frame.dir.path}/${entryName}`;
        const child = fs.lstatSync(childPath);
        if (child.isDirectory() && !child.isSymbolicLink()) {
          if (frame.depth >= MAX_DELETE_DEPTH) {
            throw new AgentError(413, `directory tree too deep to delete (max ${MAX_DELETE_DEPTH} levels)`);
          }
          const childDir = openDirAnchored(childPath);
          stack.push({
            dir: childDir, parentDir: frame.dir, name: entryName,
            names: fs.readdirSync(childDir.path), index: 0, depth: frame.depth + 1,
          });
        } else if (deleteEntries) {
          fs.unlinkSync(childPath);
        }
      }
    } catch (error) {
      for (const frame of stack) frame.dir.close();
      throw error;
    }
  };
  walk(false);
  walk(true);
}

export function deleteWithin(base: string, rel: string, opts: FileOpOptions = {}) {
  const segments = fileSegments(rel);
  assertNotDenied(opts.denylist, segments, { protectAncestors: true });
  const parent = anchorSegments(base, segments.slice(0, -1), { containWithin: opts.containWithin });
  try {
    try {
      deleteAnchored(parent, segments[segments.length - 1]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new AgentError(404, 'file not found');
      }
      throw error;
    }
    return { path: segments.join('/') };
  } finally {
    parent.close();
  }
}

export function chmodWithin(
  base: string,
  rel: string,
  mode: string,
  opts: FileOpOptions = {},
) {
  if (!/^[0-7]{3,4}$/.test(mode)) throw new AgentError(400, 'mode must be octal like 644 or 755');
  const segments = fileSegments(rel);
  assertNotDenied(opts.denylist, segments, { protectAncestors: true });
  const parent = anchorSegments(base, segments.slice(0, -1), { containWithin: opts.containWithin });
  try {
    const target = `${parent.path}/${segments[segments.length - 1]}`;
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(target);
    } catch {
      throw new AgentError(404, 'file not found');
    }
    if (lst.isSymbolicLink()) throw new AgentError(400, 'refusing to chmod through a symlink');
    fs.chmodSync(target, Number.parseInt(mode, 8));
    return { path: segments.join('/'), mode };
  } finally {
    parent.close();
  }
}

/** Total bytes under a server dir (bounded walk), for disk-usage quota
 *  enforcement when StorageOpt quotas are unavailable. Returns Infinity
 *  when the entry cap is exceeded (M4): an under-count would silently
 *  disable the quota exactly for the trees that abuse it. Hardlinks are
 *  counted once; sparse files count allocated blocks. */
export function directoryUsageBytes(base: string, maxEntries = 100_000): number {
  let total = 0;
  let seen = 0;
  const hardlinks = new Set<string>();
  const stack = [base];
  while (stack.length) {
    const dir = stack.pop()!;
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (++seen > maxEntries) return Number.POSITIVE_INFINITY;
      const child = `${dir}/${name}`;
      try {
        const lst = fs.lstatSync(child);
        if (lst.isDirectory() && !lst.isSymbolicLink()) stack.push(child);
        else if (lst.isFile()) {
          if (lst.nlink > 1) {
            const key = `${lst.dev}:${lst.ino}`;
            if (hardlinks.has(key)) continue;
            hardlinks.add(key);
          }
          const allocated = typeof lst.blocks === 'number' && lst.blocks > 0
            ? lst.blocks * 512
            : lst.size;
          total += Math.min(lst.size, allocated);
        }
      } catch { /* vanished mid-walk */ }
    }
  }
  return total;
}

/** Size of an existing file inside the server dir (0 when absent), for
 *  quota accounting that subtracts the file being replaced (M4). */
export function fileSizeWithin(base: string, rel: string, opts: FileOpOptions = {}): number {
  const segments = fileSegments(rel);
  assertNotDenied(opts.denylist, segments);
  let parent: AnchoredDir;
  try {
    parent = anchorSegments(base, segments.slice(0, -1), { containWithin: opts.containWithin });
  } catch (error) {
    if (error instanceof AgentError && error.status === 404) return 0;
    throw error;
  }
  try {
    try {
      const lst = fs.lstatSync(`${parent.path}/${segments[segments.length - 1]}`);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new AgentError(400, 'path exists and is not a regular file');
      }
      return lst.size;
    } catch (error) {
      if (error instanceof AgentError) throw error;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw error;
    }
  } finally {
    parent.close();
  }
}

function fileOpts(server: ManagedServer): FileOpOptions {
  // M11 fail closed: without readable meta the denylist/quota are unknown,
  // so file operations refuse instead of running unprotected. Recreate the
  // server (or restore its meta) to recover.
  if (!server.meta) {
    throw new AgentError(503, 'server metadata is missing or corrupt; file operations are disabled until the server is recreated');
  }
  return { denylist: server.meta.fileDenylist, containWithin: config.dataDir };
}

function listFiles(server: ManagedServer, rel: string): Response {
  return json(listFilesWithin(server.dir, rel, fileOpts(server)));
}

function readFile(server: ManagedServer, rel: string): Response {
  const { content, size, modifiedAt } = readFileWithin(server.dir, rel, fileOpts(server));
  return new Response(content, {
    headers: {
      'content-type': 'application/octet-stream',
      'x-file-size': String(size),
      'x-file-modified-at': String(modifiedAt),
    },
  });
}

async function writeFile(server: ManagedServer, rel: string, req: Request, upload = false): Promise<Response> {
  const maxBytes = upload ? MAX_UPLOAD_BYTES : MAX_FILE_BYTES;
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > maxBytes) throw new AgentError(413, `file exceeds ${maxBytes} bytes`);
  // Read (and cap) the body BEFORE touching the filesystem, so a slow
  // upload cannot widen a check-then-write race window.
  const { bytes, truncated } = await readCapped(req, maxBytes);
  if (truncated) throw new AgentError(413, `file exceeds ${maxBytes} bytes`);
  const opts = fileOpts(server);
  // M4: quota check + write serialize per server; replacing a file
  // subtracts its current size instead of double-counting it.
  return withServerLock(server.name, () => {
    const diskMb = server.meta?.resources.diskMb ?? 0;
    if (diskMb > 0) {
      let replacedBytes = 0;
      try {
        replacedBytes = fileSizeWithin(server.dir, rel, opts);
      } catch (error) {
        if (!(error instanceof AgentError) || error.status !== 404) throw error;
      }
      const used = directoryUsageBytes(server.dir);
      if (used - replacedBytes + bytes.length > diskMb * 1024 * 1024) {
        throw new AgentError(413, `disk quota exceeded (${diskMb}MB plan)`);
      }
    }
    const result = writeFileWithin(server.dir, rel, bytes, { ...opts, maxBytes });
    return json({ ok: true, path: result.path, size: result.size });
  });
}

/* ------------------------------------------------------------------ */
/* Backup archives (tar.gz of egg backup paths)                        */
/*                                                                     */
/* The panel owns scheduling/metadata/storage; the agent only turns    */
/* the egg's backup paths into a tar.gz stream and extracts one back.  */
/* Same fd-anchored, denylist-aware rules as the file API: symlinks    */
/* are never followed or archived, .env* secret files are always       */
/* skipped, and restore only accepts regular files/dirs whose paths    */
/* stay inside the requested backup paths. Restore validates the whole */
/* archive from a temp file BEFORE deleting the current paths, so a    */
/* corrupt upload cannot wipe a server (the panel additionally takes   */
/* a pre-restore backup and stops the container first).                */
/* ------------------------------------------------------------------ */

export const MAX_BACKUP_PATHS = 64;
export const MAX_BACKUP_ENTRIES = 200_000;
const DEFAULT_BACKUP_MAX_BYTES = 32 * 1024 * 1024 * 1024;

export function backupMaxBytes(): number {
  const raw = Number(process.env.MICA_AGENT_BACKUP_MAX_BYTES ?? 0);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : DEFAULT_BACKUP_MAX_BYTES;
}

const SECRET_FILE_RE = /^\.env($|\.(?!example$|sample$|template$))/;

/** Validate + canonicalize requested backup paths: relative, non-root,
 *  deduped, nested duplicates dropped (parent covers child). */
export function normalizeBackupPaths(raw: unknown): string[][] {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_BACKUP_PATHS) {
    throw new AgentError(400, `paths must be 1..${MAX_BACKUP_PATHS} relative paths`);
  }
  const seen = new Map<string, string[]>();
  for (const entry of raw) {
    if (typeof entry !== 'string' || entry.length > 512) {
      throw new AgentError(400, 'backup path must be a short relative path');
    }
    const segments = canonicalSegments(entry);
    if (!segments.length) throw new AgentError(400, 'backup path must not be the server root');
    seen.set(segments.join('/'), segments);
  }
  const all = [...seen.values()].sort((a, b) => a.length - b.length);
  return all.filter((segments, index) =>
    !all.slice(0, index).some((parent) =>
      parent.length < segments.length
      && parent.every((segment, i) => segment === segments[i])));
}

interface ArchiveEntry {
  segments: string[];
  type: 'file' | 'dir';
  size: number;
  mode: number;
  mtimeMs: number;
}

export interface BackupArchiveResult {
  stream: ReadableStream<Uint8Array>;
  included: string[];
  skipped: string[];
  entries: number;
  totalBytes: number;
}

function collectArchiveEntries(
  base: string,
  pathSegments: string[][],
  opts: FileOpOptions & { maxEntries?: number; maxBytes?: number },
): { entries: ArchiveEntry[]; included: string[]; skipped: string[]; totalBytes: number } {
  const maxEntries = opts.maxEntries ?? MAX_BACKUP_ENTRIES;
  const maxBytes = opts.maxBytes ?? backupMaxBytes();
  const entries: ArchiveEntry[] = [];
  const included: string[] = [];
  const skipped: string[] = [];
  let totalBytes = 0;

  const push = (entry: ArchiveEntry) => {
    entries.push(entry);
    totalBytes += entry.size;
    if (entries.length > maxEntries) throw new AgentError(413, `backup exceeds ${maxEntries} entries`);
    if (totalBytes > maxBytes) throw new AgentError(413, `backup exceeds ${maxBytes} bytes`);
  };

  const walk = (dir: AnchoredDir, segments: string[]) => {
    for (const name of fs.readdirSync(dir.path).sort((a, b) => a.localeCompare(b))) {
      const childSegments = [...segments, name];
      if (SECRET_FILE_RE.test(name)) continue;
      try {
        assertNotDenied(opts.denylist, childSegments);
      } catch {
        continue; // denylisted subtree stays out of the archive
      }
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(`${dir.path}/${name}`);
      } catch {
        continue; // vanished mid-walk (live server)
      }
      if (lst.isSymbolicLink()) continue; // never follow or archive links
      if (lst.isDirectory()) {
        push({ segments: childSegments, type: 'dir', size: 0, mode: lst.mode & 0o777, mtimeMs: lst.mtimeMs });
        const child = openDirAnchored(`${dir.path}/${name}`);
        try {
          walk(child, childSegments);
        } finally {
          child.close();
        }
      } else if (lst.isFile()) {
        push({ segments: childSegments, type: 'file', size: lst.size, mode: lst.mode & 0o777, mtimeMs: lst.mtimeMs });
      }
      // sockets/fifos/devices are not archivable; skip silently
    }
  };

  for (const segments of pathSegments) {
    assertNotDenied(opts.denylist, segments);
    if (SECRET_FILE_RE.test(segments[segments.length - 1])) {
      skipped.push(segments.join('/'));
      continue;
    }
    let parent: AnchoredDir;
    try {
      parent = anchorSegments(base, segments.slice(0, -1), { containWithin: opts.containWithin });
    } catch (error) {
      if (error instanceof AgentError && error.status === 404) {
        skipped.push(segments.join('/'));
        continue;
      }
      throw error;
    }
    try {
      const name = segments[segments.length - 1];
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(`${parent.path}/${name}`);
      } catch {
        skipped.push(segments.join('/'));
        continue;
      }
      if (lst.isSymbolicLink() || (!lst.isDirectory() && !lst.isFile())) {
        skipped.push(segments.join('/'));
        continue;
      }
      included.push(segments.join('/'));
      if (lst.isFile()) {
        push({ segments, type: 'file', size: lst.size, mode: lst.mode & 0o777, mtimeMs: lst.mtimeMs });
      } else {
        push({ segments, type: 'dir', size: 0, mode: lst.mode & 0o777, mtimeMs: lst.mtimeMs });
        const dir = openDirAnchored(`${parent.path}/${name}`);
        try {
          walk(dir, segments);
        } finally {
          dir.close();
        }
      }
    } finally {
      parent.close();
    }
  }
  return { entries, included, skipped, totalBytes };
}

/* --- minimal ustar writer (pax path for long names, base-256 size) --- */

function tarOctal(buf: Buffer, offset: number, length: number, value: number) {
  const text = Math.max(0, Math.trunc(value)).toString(8).padStart(length - 1, '0');
  buf.write(text.slice(-(length - 1)), offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function tarSize(buf: Buffer, offset: number, length: number, value: number) {
  if (value < 0o77777777777) {
    tarOctal(buf, offset, length, value);
    return;
  }
  // GNU base-256: high bit of first byte set, big-endian magnitude.
  buf.fill(0, offset, offset + length);
  buf[offset] = 0x80;
  let remaining = BigInt(value);
  for (let i = offset + length - 1; i > offset && remaining > 0n; i--) {
    buf[i] = Number(remaining & 0xffn);
    remaining >>= 8n;
  }
}

function tarHeader(name: string, size: number, mode: number, mtimeMs: number, typeflag: string): Buffer {
  const buf = Buffer.alloc(512);
  buf.write(name.slice(0, 100), 0, 100, 'utf8');
  tarOctal(buf, 100, 8, mode || 0o644);
  tarOctal(buf, 108, 8, 0); // uid
  tarOctal(buf, 116, 8, 0); // gid
  tarSize(buf, 124, 12, size);
  tarOctal(buf, 136, 12, Math.floor(mtimeMs / 1000));
  buf.fill(0x20, 148, 156); // checksum field counts as spaces
  buf.write(typeflag, 156, 1, 'ascii');
  buf.write('ustar\0', 257, 6, 'ascii');
  buf.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of buf) sum += byte;
  buf.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  buf[154] = 0;
  buf[155] = 0x20;
  return buf;
}

function paxPathHeader(name: string): Buffer[] {
  const record = ` path=${name}\n`;
  let length = record.length + String(record.length).length;
  // Length prefix includes its own digits; iterate to a fixed point.
  while (String(length).length + record.length !== length) {
    length = String(length).length + record.length;
  }
  const data = Buffer.from(`${length}${record}`, 'utf8');
  const header = tarHeader('pax-header', data.length, 0o644, 0, 'x');
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
  data.copy(padded);
  return [header, padded];
}

const tarPad = (size: number) => Buffer.alloc((512 - (size % 512)) % 512);

/**
 * Stream a tar.gz of `paths` inside `base`. Throws before streaming when
 * nothing exists (404) or caps are exceeded, so the panel never stores an
 * empty/oversized artifact.
 */
export function createBackupArchiveWithin(
  base: string,
  rawPaths: unknown,
  opts: FileOpOptions & { maxEntries?: number; maxBytes?: number } = {},
): BackupArchiveResult {
  const pathSegments = normalizeBackupPaths(rawPaths);
  const { entries, included, skipped, totalBytes } = collectArchiveEntries(base, pathSegments, opts);
  if (!included.length) {
    throw new AgentError(404, 'none of the backup paths exist on the server');
  }
  const gzip = createGzip({ level: 6 });
  const produce = async () => {
    const write = (chunk: Buffer) => new Promise<void>((resolveWrite, rejectWrite) => {
      gzip.write(chunk, (error) => (error ? rejectWrite(error) : resolveWrite()));
    });
    for (const entry of entries) {
      const name = entry.segments.join('/') + (entry.type === 'dir' ? '/' : '');
      if (Buffer.byteLength(name) > 100) {
        for (const chunk of paxPathHeader(name)) await write(chunk);
      }
      await write(tarHeader(name, entry.type === 'file' ? entry.size : 0, entry.mode, entry.mtimeMs, entry.type === 'dir' ? '5' : '0'));
      if (entry.type !== 'file') continue;
      // Re-anchor the parent and open O_NOFOLLOW: a directory swapped for
      // a symlink since the walk cannot redirect the read outside.
      const parent = anchorSegments(base, entry.segments.slice(0, -1), { containWithin: opts.containWithin });
      let fd: number;
      try {
        fd = fs.openSync(`${parent.path}/${entry.segments[entry.segments.length - 1]}`,
          fs.constants.O_RDONLY | O_NOFOLLOW);
      } finally {
        parent.close();
      }
      try {
        let remaining = entry.size;
        const chunk = Buffer.alloc(256 * 1024);
        while (remaining > 0) {
          const read = fs.readSync(fd, chunk, 0, Math.min(chunk.length, remaining), null);
          if (read === 0) break; // file shrank mid-backup; pad below
          await write(Buffer.from(chunk.subarray(0, read)));
          remaining -= read;
        }
        if (remaining > 0) await write(Buffer.alloc(remaining));
      } finally {
        fs.closeSync(fd);
      }
      const pad = tarPad(entry.size);
      if (pad.length) await write(pad);
    }
    await write(Buffer.alloc(1024)); // end-of-archive blocks
    gzip.end();
  };
  produce().catch((error) => gzip.destroy(error instanceof Error ? error : new Error(String(error))));
  return {
    stream: Readable.toWeb(gzip) as unknown as ReadableStream<Uint8Array>,
    included,
    skipped,
    entries: entries.length,
    totalBytes,
  };
}

/* --- tar.gz reader / restore --- */

interface TarEntryHead {
  name: string;
  size: number;
  mode: number;
  typeflag: string;
}

function parseTarNumber(buf: Buffer, offset: number, length: number): number {
  if (buf[offset] & 0x80) {
    let value = 0n;
    for (let i = offset; i < offset + length; i++) {
      value = (value << 8n) | BigInt(i === offset ? buf[i] & 0x7f : buf[i]);
    }
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new AgentError(400, 'archive entry too large');
    return Number(value);
  }
  const text = buf.toString('ascii', offset, offset + length).replace(/\0.*$/, '').trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) throw new AgentError(400, 'corrupt archive header');
  return Number.parseInt(text, 8);
}

/** Sequential tar reader over an already-gunzipped temp file. */
class TarReader {
  private offset = 0;
  private pendingName: string | null = null;
  constructor(private fd: number, private fileSize: number) {}

  private readExact(length: number): Buffer {
    if (this.offset + length > this.fileSize) throw new AgentError(400, 'truncated archive');
    const buf = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = fs.readSync(this.fd, buf, read, length - read, this.offset + read);
      if (n === 0) throw new AgentError(400, 'truncated archive');
      read += n;
    }
    this.offset += length;
    return buf;
  }

  /** Next entry head, or null at end-of-archive. Data follows via readData/skipData. */
  next(): TarEntryHead | null {
    for (;;) {
      if (this.offset + 512 > this.fileSize) {
        if (this.offset >= this.fileSize) return null;
        throw new AgentError(400, 'truncated archive');
      }
      const header = this.readExact(512);
      if (header.every((byte) => byte === 0)) return null;
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : header[i];
      const stored = parseTarNumber(header, 148, 8);
      if (sum !== stored) throw new AgentError(400, 'corrupt archive (bad header checksum)');
      const name = header.toString('utf8', 0, 100).replace(/\0.*$/, '');
      const prefix = header.toString('utf8', 345, 500).replace(/\0.*$/, '');
      const size = parseTarNumber(header, 124, 12);
      const mode = parseTarNumber(header, 100, 8) & 0o777;
      const typeflag = String.fromCharCode(header[156] || 0x30);
      if (typeflag === 'x' || typeflag === 'g' || typeflag === 'L') {
        const data = this.readData(size);
        if (typeflag === 'L') {
          this.pendingName = data.toString('utf8').replace(/\0.*$/, '');
        } else if (typeflag === 'x') {
          const match = /(?:^|\n)\d+ path=([^\n]*)/.exec(data.toString('utf8'));
          if (match) this.pendingName = match[1];
        }
        continue;
      }
      const fullName = this.pendingName ?? (prefix ? `${prefix}/${name}` : name);
      this.pendingName = null;
      return { name: fullName, size, mode, typeflag };
    }
  }

  readData(size: number): Buffer {
    const data = this.readExact(size);
    const pad = (512 - (size % 512)) % 512;
    if (pad) this.readExact(pad);
    return data;
  }

  /** Stream entry data to `sink` in chunks (or discard when sink is null). */
  copyData(size: number, sink: ((chunk: Buffer) => void) | null) {
    let remaining = size;
    while (remaining > 0) {
      const chunk = this.readExact(Math.min(256 * 1024, remaining));
      sink?.(chunk);
      remaining -= chunk.length;
    }
    const pad = (512 - (size % 512)) % 512;
    if (pad) this.readExact(pad);
  }
}

function gunzipToTemp(archivePath: string, maxBytes: number): Promise<string> {
  const tmp = `${archivePath}.tar`;
  return new Promise<string>((resolveGunzip, rejectGunzip) => {
    const input = fs.createReadStream(archivePath);
    const output = fs.createWriteStream(tmp, { flags: 'wx' });
    let written = 0;
    const gunzip = createGunzip();
    gunzip.on('data', (chunk: Buffer) => {
      written += chunk.length;
      if (written > maxBytes) {
        input.destroy();
        gunzip.destroy(new AgentError(413, `backup exceeds ${maxBytes} bytes`));
      }
    });
    const fail = (error: Error) => {
      output.destroy();
      fs.rmSync(tmp, { force: true });
      rejectGunzip(error);
    };
    input.on('error', fail);
    gunzip.on('error', fail);
    output.on('error', fail);
    output.on('finish', () => resolveGunzip(tmp));
    input.pipe(gunzip).pipe(output);
  });
}

export interface RestoreArchiveResult {
  files: number;
  dirs: number;
  bytes: number;
  restoredPaths: string[];
}

/**
 * Extract a tar.gz file into `base`, restricted to `rawPaths`.
 * Pass 1 validates every entry (paths, types, caps) without touching the
 * server directory; only then are the current backup paths removed and
 * pass 2 extracts, so a bad archive never destroys live data.
 */
export async function restoreBackupArchiveFileWithin(
  base: string,
  archivePath: string,
  rawPaths: unknown,
  opts: FileOpOptions & { maxEntries?: number; maxBytes?: number } = {},
): Promise<RestoreArchiveResult> {
  const allowed = normalizeBackupPaths(rawPaths);
  for (const segments of allowed) assertNotDenied(opts.denylist, segments);
  const maxEntries = opts.maxEntries ?? MAX_BACKUP_ENTRIES;
  const maxBytes = opts.maxBytes ?? backupMaxBytes();
  const tarPath = await gunzipToTemp(archivePath, maxBytes + 1024 * 1024);
  try {
    const validateEntry = (head: TarEntryHead): string[] => {
      if (head.typeflag !== '0' && head.typeflag !== '\0' && head.typeflag !== '5') {
        throw new AgentError(400, `archive entry type not allowed: ${head.name.slice(0, 80)}`);
      }
      const segments = canonicalSegments(head.name.replace(/\/$/, ''));
      if (!segments.length) throw new AgentError(400, 'archive entry has empty path');
      const inside = allowed.some((parent) =>
        parent.length <= segments.length
        && parent.every((segment, i) => segment === segments[i]));
      if (!inside) throw new AgentError(400, `archive entry outside backup paths: ${head.name.slice(0, 80)}`);
      assertNotDenied(opts.denylist, segments);
      if (SECRET_FILE_RE.test(segments[segments.length - 1])) {
        throw new AgentError(400, 'archive must not contain .env secret files');
      }
      return segments;
    };

    const tarSize = fs.statSync(tarPath).size;
    let files = 0;
    let dirs = 0;
    let bytes = 0;
    {
      const fd = fs.openSync(tarPath, fs.constants.O_RDONLY);
      try {
        const reader = new TarReader(fd, tarSize);
        let head: TarEntryHead | null;
        let count = 0;
        while ((head = reader.next()) !== null) {
          validateEntry(head);
          count += 1;
          if (count > maxEntries) throw new AgentError(413, `backup exceeds ${maxEntries} entries`);
          bytes += head.typeflag === '5' ? 0 : head.size;
          if (bytes > maxBytes) throw new AgentError(413, `backup exceeds ${maxBytes} bytes`);
          reader.copyData(head.size, null);
        }
      } finally {
        fs.closeSync(fd);
      }
    }

    // Archive is valid: clear current backup paths so files deleted since
    // the backup do not linger, then extract.
    for (const segments of allowed) {
      try {
        deleteWithin(base, segments.join('/'), opts);
      } catch (error) {
        if (!(error instanceof AgentError) || error.status !== 404) throw error;
      }
    }
    const fd = fs.openSync(tarPath, fs.constants.O_RDONLY);
    try {
      const reader = new TarReader(fd, tarSize);
      let head: TarEntryHead | null;
      while ((head = reader.next()) !== null) {
        const segments = validateEntry(head);
        if (head.typeflag === '5') {
          const dir = anchorSegments(base, segments, { create: true, containWithin: opts.containWithin });
          dir.close();
          dirs += 1;
          reader.copyData(head.size, null);
          continue;
        }
        const parent = anchorSegments(base, segments.slice(0, -1), {
          create: true,
          containWithin: opts.containWithin,
        });
        try {
          const target = `${parent.path}/${segments[segments.length - 1]}`;
          const outFd = fs.openSync(target,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | O_NOFOLLOW, 0o600);
          try {
            reader.copyData(head!.size, (chunk) => { fs.writeSync(outFd, chunk); });
            fs.fchmodSync(outFd, (head.mode & 0o777) | 0o600);
          } finally {
            fs.closeSync(outFd);
          }
        } finally {
          parent.close();
        }
        files += 1;
      }
    } finally {
      fs.closeSync(fd);
    }
    return { files, dirs, bytes, restoredPaths: allowed.map((s) => s.join('/')) };
  } finally {
    fs.rmSync(tarPath, { force: true });
  }
}

/** Buffer convenience wrapper (tests / small archives). */
export async function restoreBackupArchiveWithin(
  base: string,
  archive: Uint8Array,
  rawPaths: unknown,
  opts: FileOpOptions & { maxEntries?: number; maxBytes?: number } = {},
): Promise<RestoreArchiveResult> {
  const tmpDir = path.join(path.dirname(base), '.backup-tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const tmp = path.join(tmpDir, `restore-${process.pid}-${randomBytes(6).toString('hex')}.tar.gz`);
  try {
    fs.writeFileSync(tmp, archive, { flag: 'wx' });
    return await restoreBackupArchiveFileWithin(base, tmp, rawPaths, opts);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

async function createBackupArchive(server: ManagedServer, req: Request): Promise<Response> {
  const body = record(await readJsonBody(req));
  const result = createBackupArchiveWithin(server.dir, body.paths, fileOpts(server));
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  return new Response(result.stream, {
    headers: {
      'content-type': 'application/gzip',
      'x-mica-backup-included': encode(result.included),
      'x-mica-backup-skipped': encode(result.skipped),
      'x-mica-backup-entries': String(result.entries),
      'x-mica-backup-bytes': String(result.totalBytes),
    },
  });
}

async function restoreBackupArchive(server: ManagedServer, req: Request): Promise<Response> {
  const state = record(server.inspect.State);
  if (state.Running === true) {
    throw new AgentError(409, 'server must be stopped before restore');
  }
  const header = req.headers.get('x-mica-backup-paths') ?? '';
  let paths: unknown;
  try {
    paths = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
  } catch {
    throw new AgentError(400, 'x-mica-backup-paths header must be base64url JSON');
  }
  normalizeBackupPaths(paths); // fail fast before reading the body
  const maxCompressed = Math.floor(backupMaxBytes() * 1.05) + 1024 * 1024;
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > maxCompressed) throw new AgentError(413, 'backup archive too large');
  if (!req.body) throw new AgentError(400, 'archive body required');
  const tmpDir = path.join(config.dataDir, '.backup-tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  const tmp = path.join(tmpDir, `restore-${process.pid}-${randomBytes(6).toString('hex')}.tar.gz`);
  try {
    const out = fs.createWriteStream(tmp, { flags: 'wx' });
    let written = 0;
    const reader = req.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      written += value.length;
      if (written > maxCompressed) {
        out.destroy();
        throw new AgentError(413, 'backup archive too large');
      }
      if (!out.write(value)) await new Promise<void>((resolveDrain) => out.once('drain', resolveDrain));
    }
    await new Promise<void>((resolveEnd, rejectEnd) => {
      out.on('error', rejectEnd);
      out.end(() => resolveEnd());
    });
    const result = await restoreBackupArchiveFileWithin(server.dir, tmp, paths, fileOpts(server));
    return json({ ok: true, ...result });
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/* ------------------------------------------------------------------ */
/* HTTP plumbing                                                       */
/* ------------------------------------------------------------------ */

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

function authorized(req: Request): boolean {
  const header = req.headers.get('authorization') ?? '';
  const presented = header.startsWith('Bearer ') ? header.slice(7) : '';
  const a = Buffer.from(presented);
  const b = Buffer.from(config.token);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function readJsonBody(req: Request): Promise<unknown> {
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > MAX_BODY_BYTES) throw new AgentError(413, 'request body too large');
  // L5: chunked bodies are capped while streaming, never buffered whole.
  const { bytes: buf, truncated } = await readCapped(req, MAX_BODY_BYTES);
  if (truncated) throw new AgentError(413, 'request body too large');
  try {
    return JSON.parse(new TextDecoder().decode(buf));
  } catch {
    throw new AgentError(400, 'body must be JSON');
  }
}

async function hostStats() {
  const mem = await Bun.file('/proc/meminfo').text().catch(() => '');
  const total = Number(/MemTotal:\s+(\d+)/.exec(mem)?.[1] ?? 0) * 1024;
  const available = Number(/MemAvailable:\s+(\d+)/.exec(mem)?.[1] ?? 0) * 1024;
  const load = await Bun.file('/proc/loadavg').text().catch(() => '0');
  let diskTotalBytes = 0;
  let diskAvailableBytes = 0;
  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    const statfs = fs.statfsSync(config.dataDir);
    diskTotalBytes = statfs.blocks * statfs.bsize;
    diskAvailableBytes = statfs.bavail * statfs.bsize;
  } catch { /* data dir not ready yet */ }
  return {
    cpuCores: navigator.hardwareConcurrency,
    load1: Number(load.split(' ')[0] ?? 0),
    ramTotalBytes: total,
    ramAvailableBytes: available,
    diskTotalBytes,
    diskAvailableBytes,
  };
}

async function route(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  if (!authorized(req)) return json({ error: 'unauthorized' }, 401);

  if (pathname === '/v1/health' && req.method === 'GET') {
    const ping = await docker('/_ping').then((r) => r.ok).catch(() => false);
    return json({ ok: ping, agent: AGENT_VERSION, diskQuotaEnforced: config.diskQuota, maxUploadBytes: MAX_UPLOAD_BYTES, ...(await hostStats()) });
  }

  if (pathname === '/v1/servers' && req.method === 'POST') {
    const body = await readJsonBody(req);
    return withServerLock(str(record(body).name), () => createServer(body));
  }

  const serverRoute = /^\/v1\/servers\/([a-zA-Z0-9_.-]+)(\/.*)?$/.exec(pathname);
  if (serverRoute) {
    const [, id, rest = ''] = serverRoute;
    if (rest === '' && req.method === 'GET') {
      const server = await resolveManaged(id);
      const state = record(server.inspect.State);
      return json({
        id: server.id,
        name: server.name,
        egg: server.meta?.eggId ?? str(record(record(server.inspect.Config).Labels)['mica.egg']),
        image: str(record(server.inspect.Config).Image),
        running: state.Running === true,
        status: str(state.Status),
        ports: parseInspectPorts(server.inspect),
        resources: server.meta?.resources ?? null,
        restartCount: Number(server.inspect.RestartCount ?? 0) || 0,
      });
    }
    if (rest === '' && req.method === 'DELETE') {
      const keepFiles = ['1', 'true'].includes((url.searchParams.get('keepFiles') ?? '').toLowerCase());
      const known = await resolveManaged(id).catch(() => null);
      return withServerLock(known?.name ?? id, () => deleteServer(id, keepFiles));
    }
    if (rest === '/power' && req.method === 'POST') {
      const known = await resolveManaged(id);
      const body = record(await readJsonBody(req));
      // Re-resolve inside the lock: state may have changed while queued.
      return withServerLock(known.name, async () => powerServer(await resolveManaged(id), str(body.action)));
    }
    if (rest === '/logs' && req.method === 'GET') {
      const server = await resolveManaged(id);
      return containerLogs(server.id, url.searchParams.get('tail'));
    }
    if (rest === '/stats' && req.method === 'GET') {
      return serverStats(await resolveManaged(id));
    }
    if (rest === '/files' && req.method === 'GET') {
      return listFiles(await resolveManaged(id), url.searchParams.get('path') ?? '.');
    }
    if (rest === '/files/content' && req.method === 'GET') {
      return readFile(await resolveManaged(id), url.searchParams.get('path') ?? '');
    }
    if (rest === '/files/content' && req.method === 'PUT') {
      return writeFile(
        await resolveManaged(id),
        url.searchParams.get('path') ?? '',
        req,
        url.searchParams.get('upload') === '1',
      );
    }
    if (rest === '/files/chmod' && req.method === 'POST') {
      const server = await resolveManaged(id);
      const body = record(await readJsonBody(req));
      return withServerLock(server.name, () => json({ ok: true, ...chmodWithin(server.dir, str(body.path), str(body.mode), fileOpts(server)) }));
    }
    if (rest === '/command' && req.method === 'POST') {
      const server = await resolveManaged(id);
      const body = record(await readJsonBody(req));
      return sendCommand(server, str(body.command));
    }
    if (rest === '/resources' && req.method === 'POST') {
      const known = await resolveManaged(id);
      const body = await readJsonBody(req);
      return withServerLock(known.name, async () => updateResources(await resolveManaged(id), body));
    }
    if (rest === '/files/mkdir' && req.method === 'POST') {
      const server = await resolveManaged(id);
      const body = record(await readJsonBody(req));
      return withServerLock(server.name, () => json({ ok: true, ...mkdirWithin(server.dir, str(body.path), fileOpts(server)) }));
    }
    if (rest === '/files/rename' && req.method === 'POST') {
      const server = await resolveManaged(id);
      const body = record(await readJsonBody(req));
      return withServerLock(server.name, () => json({ ok: true, ...renameWithin(server.dir, str(body.from), str(body.to), fileOpts(server)) }));
    }
    if (rest === '/files/delete' && req.method === 'POST') {
      const server = await resolveManaged(id);
      const body = record(await readJsonBody(req));
      return withServerLock(server.name, () => json({ ok: true, ...deleteWithin(server.dir, str(body.path), fileOpts(server)) }));
    }
    if (rest === '/backup/archive' && req.method === 'POST') {
      return createBackupArchive(await resolveManaged(id), req);
    }
    if (rest === '/backup/restore' && req.method === 'POST') {
      return restoreBackupArchive(await resolveManaged(id), req);
    }
    return json({ error: 'not found' }, 404);
  }

  // Legacy container routes (pre-egg agent). Kept for compatibility, but
  // scoped to managed servers only: an unmanaged container on the node is
  // invisible here, so a compromised panel/token cannot power/log/inspect
  // arbitrary host containers.
  const power = /^\/v1\/containers\/([a-zA-Z0-9_.-]+)\/(start|stop|restart|kill)$/.exec(pathname);
  if (power && req.method === 'POST') {
    const known = await resolveManaged(power[1]);
    return withServerLock(known.name, async () => powerServer(await resolveManaged(power[1]), power[2]));
  }

  const logs = /^\/v1\/containers\/([a-zA-Z0-9_.-]+)\/logs$/.exec(pathname);
  if (logs && req.method === 'GET') {
    const server = await resolveManaged(logs[1]);
    return containerLogs(server.id, url.searchParams.get('tail'));
  }

  const inspect = /^\/v1\/containers\/([a-zA-Z0-9_.-]+)$/.exec(pathname);
  if (inspect && req.method === 'GET') {
    const server = await resolveManaged(inspect[1]);
    const state = record(server.inspect.State);
    return json({
      id: server.id,
      name: str(server.inspect.Name),
      running: state.Running === true,
      status: str(state.Status),
    });
  }

  return json({ error: 'not found' }, 404);
}

if (import.meta.main) {
  if (config.token.length < 32) {
    console.error('MICA_AGENT_TOKEN must be at least 32 characters');
    process.exit(1);
  }
  fs.mkdirSync(config.dataDir, { recursive: true });
  const server = Bun.serve({
    port: config.port,
    hostname: config.host,
    async fetch(req) {
      try {
        return await route(req);
      } catch (error) {
        if (error instanceof AgentError) return json({ error: error.message }, error.status);
        console.error('mica-agent internal error:', error);
        return json({ error: 'internal error' }, 500);
      }
    },
  });
  console.log(`mica-agent listening on ${config.host}:${server.port}, data dir ${config.dataDir}`);
}
