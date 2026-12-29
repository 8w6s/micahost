import { createHash } from 'node:crypto';
import {
  DockerEngineError,
  getDockerContainerLogs,
  inspectDockerContainer,
  removeDockerContainer,
  readResponseCapped,
  runDockerContainerPower,
  sendDockerConsoleCommand,
  type DockerContainerStatus,
} from './docker';
import type { InfraNode } from './shop';
import { validateInfraEndpoint } from './infra-endpoint';
import type { AgentContainerLimits } from './code-hosting';
import type { MicaEgg } from './mica-egg';
import { agentPushRefusal, agentSupportsFeature, assessAgentVersion, parseAgentFeatures, type AgentSkew } from './agent-version';
import { signedAgentHeaders } from './agent-signing';
import { assertProvisionImageAllowed } from './image-pinning';
import { isDangerousEnvKey, stripDangerousEnv } from './dangerous-env';
import { isMetadataOrLinkLocalHost, isPlainHttpPrivateHost } from './ip-ranges';
import {
  KNOWN_PLACEHOLDER_SECRET_PREFIX, generateEggSecret, isPlaceholderSecretVariable,
} from './egg-secrets';
export type { AgentContainerLimits };

/**
 * Panel-side client for Mica Agent nodes (agent/agent.ts). The agent is
 * the only thing the panel talks to on such a node: Docker stays on the
 * node's unix socket, and file operations go through the agent's
 * fd-anchored, denylist-aware file API instead of Docker exec/archive.
 */

const AGENT_JSON_CAP_BYTES = 2 * 1024 * 1024;
/* Round9 stampede: panel resources/logs poll per tab, and Docker
   stats (stream=false) takes ~1s on the node — N tabs/users on one
   service meant N concurrent stats/log reads against the agent for
   the same bytes. Join identical in-flight telemetry reads only
   (no TTL: sequential polls still read fresh, and status/power
   paths are never joined). Capped like the modpack JSON join. */
const agentTelemetryInFlight = new Map<string, Promise<unknown>>();
const AGENT_TELEMETRY_IN_FLIGHT_CAP = 512;
function joinAgentTelemetry<T>(key: string, run: () => Promise<T>): Promise<T> {
  const joined = agentTelemetryInFlight.get(key) as Promise<T> | undefined;
  if (joined) return joined;
  const promise = run();
  if (agentTelemetryInFlight.size < AGENT_TELEMETRY_IN_FLIGHT_CAP) {
    agentTelemetryInFlight.set(key, promise);
    const settle = () => {
      if (agentTelemetryInFlight.get(key) === promise) {
        agentTelemetryInFlight.delete(key);
      }
    };
    promise.then(settle, settle);
  }
  return promise;
}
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

/** Validate an agent endpoint before any bearer token is sent.
 *  Delegates to the shared infra-endpoint law (same rules as
 *  saveInfraEndpoint/dockerFetch/wake push): no userinfo/path/query,
 *  never cloud metadata, plain http only for private/loopback/
 *  internal hosts. */
export function validateAgentEndpoint(endpointRaw: string): string {
  try {
    return validateInfraEndpoint('mica-agent', endpointRaw);
  } catch (error) {
    // Preserve the historical agent-facing messages where they differ.
    const message = error instanceof Error ? error.message : '';
    throw new DockerEngineError(
      message.includes('requires https://')
        ? 'Endpoint Mica Agent phải dùng https:// (http chỉ cho địa chỉ nội bộ).'
        : 'Endpoint Mica Agent không hợp lệ.',
      500,
    );
  }
}

/** Agent-supplied error text is untrusted: one line, capped, secrets
 *  redacted, before it reaches DB/logs/customer surfaces. */
export function sanitizeAgentError(detail: string): string {
  return detail
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/\b(token|secret|password|passwd|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .trim()
    .slice(0, 300) || 'Mica Agent trả về lỗi.';
}

async function agentFetch(
  node: InfraNode,
  path: string,
  init: RequestInit = {},
  timeoutMs = 30_000,
): Promise<Response> {
  const endpoint = validateAgentEndpoint(node.endpoint);
  // Fail closed: never send provision payloads/secrets unauthenticated
  // because a legacy/manual DB row has a missing or short token.
  if (!node.auth_token || node.auth_token.length < 32) {
    throw new DockerEngineError('Node Mica Agent chưa có auth token hợp lệ (tối thiểu 32 ký tự).', 500);
  }
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${node.auth_token}`);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  // Anti-replay signature over method/path/timestamp/nonce/body
  // hash (server/agent-signing.ts). Bearer stays for now; agents
  // verify the signature whenever present and can require it via
  // MICA_AGENT_REQUIRE_SIGNING=1 once every node is updated.
  for (const [name, value] of Object.entries(
    signedAgentHeaders(node.auth_token, init.method ?? 'GET', path, init.body, headers),
  )) headers.set(name, value);
  try {
    return await fetch(`${endpoint}${path}`, {
      ...init,
      headers,
      // M7: never follow a redirect with the agent bearer token.
      redirect: 'error',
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
    const detail = sanitizeAgentError(parsed && typeof parsed === 'object' && 'error' in parsed
      ? String((parsed as { error: unknown }).error)
      : `Mica Agent trả về mã ${response.status}.`);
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

export interface AgentHealthProbe {
  /** Agent answered and its Docker ping succeeded. */
  ok: boolean;
  version: string | null;
  latencyMs: number;
  /** Capability list from /v1/health (absent on pre-0.5 agents). */
  features?: string[];
  protocol?: number | null;
  /** Panel/agent version skew assessment. */
  skew?: AgentSkew;
}

/** Live liveness probe for the agent-health scheduler: GET /v1/health
 *  with a short timeout. Throws (DockerEngineError) when unreachable /
 *  unauthorized; `ok:false` means the agent answered but Docker is down
 *  on the node (degraded, not dead). */
export async function probeAgentHealth(
  node: InfraNode,
  timeoutMs = 5_000,
): Promise<AgentHealthProbe> {
  const started = performance.now();
  const body = await agentJson<{
    ok?: unknown; agent?: unknown; features?: unknown; protocol?: unknown;
  }>(node, '/v1/health', {}, timeoutMs);
  const version = typeof body?.agent === 'string'
    ? body.agent.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 64) || null
    : null;
  const features = Array.isArray(body?.features)
    ? body.features.filter((f): f is string => typeof f === 'string')
      .map((f) => f.replace(/[^a-z0-9-]/gi, '').slice(0, 40)).filter(Boolean).slice(0, 32)
    : undefined;
  const protocol = typeof body?.protocol === 'number' ? body.protocol : null;
  return {
    ok: body?.ok === true,
    version,
    latencyMs: Math.max(0, Math.round(performance.now() - started)),
    features,
    protocol,
    skew: assessAgentVersion(version, protocol),
  };
}


/* ------------------------------------------------------------------ */
/* Egg provisioning payload (bughunt4 H3)                              */
/* ------------------------------------------------------------------ */

export interface AgentPortSpec {
  containerPort: number;
  protocol: 'tcp' | 'udp';
}

/** Admin-only ports (RCON/telnet/txAdmin/REST/web dashboard) are never
 *  published: several eggs ship placeholder admin passwords, and Docker
 *  port bindings listen on all interfaces. */
const ADMIN_ONLY_PORT = /rcon|telnet|txadmin|rest api|web dashboard/i;
const ADMIN_ONLY_DESCRIPTION = /chỉ admin|hạn chế ip/i;

/** Container ports declared by an egg's named ports. Numbers live in the
 *  port description ("Mặc định 28015/udp", ranges "26901–26903/udp");
 *  code/worker eggs declare none and fall back to their PORT variable. */
export function eggPortSpecs(egg: MicaEgg): AgentPortSpec[] {
  const specs: Array<AgentPortSpec & { primary: boolean }> = [];
  for (const port of egg.mica.ports) {
    if (ADMIN_ONLY_PORT.test(port.name) || ADMIN_ONLY_DESCRIPTION.test(port.description ?? '')) {
      continue;
    }
    const description = port.description ?? '';
    const numbers: number[] = [];
    const range = description.match(/(\d{2,5})\s*[–-]\s*(\d{2,5})/);
    if (range) {
      const [from, to] = [Number(range[1]), Number(range[2])];
      if (to >= from && to - from <= 8) {
        for (let n = from; n <= to; n++) numbers.push(n);
      }
      // Additional singles after the range ("2303–2304, 2306/udp").
      const rest = description.slice((range.index ?? 0) + range[0].length);
      for (const m of rest.matchAll(/(\d{2,5})\s*\/(?:tcp|udp)/g)) numbers.push(Number(m[1]));
    } else {
      const single = description.match(/(\d{2,5})\s*\/(?:tcp|udp)/);
      if (single) numbers.push(Number(single[1]));
    }
    const protocols: Array<'tcp' | 'udp'> = port.protocol === 'both' ? ['tcp', 'udp'] : [port.protocol];
    for (const containerPort of numbers) {
      if (containerPort < 1 || containerPort > 65535) continue;
      for (const protocol of protocols) {
        specs.push({ containerPort, protocol, primary: Boolean(port.primary) });
      }
    }
  }
  if (!specs.length) {
    const declared = Number(egg.variables.find((v) => v.envVariable === 'PORT')?.defaultValue);
    if (Number.isInteger(declared) && declared >= 1 && declared <= 65535) {
      specs.push({ containerPort: declared, protocol: 'tcp', primary: true });
    }
  }
  // Primary first (hostPort selection + {{server.build.default.port}}),
  // then declaration order; dedupe identical bindings.
  const seen = new Set<string>();
  return specs
    .sort((a, b) => Number(b.primary) - Number(a.primary))
    .filter((spec) => {
      const key = `${spec.containerPort}/${spec.protocol}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map(({ containerPort, protocol }) => ({ containerPort, protocol }))
    .slice(0, 16);
}

export interface AgentEggProvision {
  egg: Record<string, unknown>;
  env: Record<string, string>;
  ports: AgentPortSpec[];
}

/**
 * Build the agent create payload from the FULL egg (install script,
 * variables, config files, templates, denylist, stop command) instead of
 * a synthesized stub (H3). Admin image/startup overrides from the product
 * config win; env is seeded from variable defaults, then caller env;
 * every publishable egg port is bound, remapped when *_PORT env overrides
 * move the listen port.
 */
export function buildAgentEggProvision(input: {
  fullEgg: MicaEgg | null;
  fallback: { id: string; name: string; image: string; startup: string };
  image: string;
  startupOverride?: string;
  env: Record<string, string>;
  exposedPort?: number;
  allowInbound?: boolean;
}): AgentEggProvision {
  const { fullEgg } = input;
  if (!fullEgg) {
    return {
      egg: {
        schema: 'mica-egg/1',
        id: input.fallback.id,
        name: input.fallback.name,
        dockerImages: { default: input.image },
        startup: input.startupOverride ?? input.fallback.startup,
        variables: [],
        fileDenylist: [],
      },
      env: stripDangerousEnv({ ...input.env }),
      ports: input.exposedPort && input.allowInbound !== false
        ? [{ containerPort: input.exposedPort, protocol: 'tcp' }]
        : [],
    };
  }
  const dockerImages = { ...fullEgg.dockerImages };
  if (!Object.values(dockerImages).includes(input.image)) {
    dockerImages.admin = input.image;
  }
  const env: Record<string, string> = {};
  for (const variable of fullEgg.variables) {
    if (/^[A-Z][A-Z0-9_]*$/.test(variable.envVariable)
      && !isDangerousEnvKey(variable.envVariable)) {
      env[variable.envVariable] = variable.defaultValue;
    }
  }
  Object.assign(env, stripDangerousEnv(input.env));
  /* Security round5: a known placeholder admin password must never
     reach a container (legacy egg payloads); shop provisioning
     resolves/persists the per-service secret first. */
  for (const variable of fullEgg.variables) {
    if (!isPlaceholderSecretVariable(variable)) continue;
    const current = env[variable.envVariable];
    if (!current || current.startsWith(KNOWN_PLACEHOLDER_SECRET_PREFIX)) {
      env[variable.envVariable] = generateEggSecret();
    }
  }

  let ports = input.allowInbound === false ? [] : eggPortSpecs(fullEgg);
  // *_PORT env overrides move the listen port; publish where it listens.
  for (const variable of fullEgg.variables) {
    if (!variable.envVariable.endsWith('_PORT') && variable.envVariable !== 'PORT') continue;
    const declared = Number(variable.defaultValue);
    const effective = Number(env[variable.envVariable]);
    if (!Number.isInteger(declared) || !Number.isInteger(effective)
      || effective < 1 || effective > 65535 || declared === effective) continue;
    ports = ports.map((spec) => spec.containerPort === declared
      ? { ...spec, containerPort: effective }
      : spec);
  }
  // Admin-chosen primary container port (product config) wins when the
  // env does not already pin SERVER_PORT/PORT.
  if (input.exposedPort && ports.length
    && !input.env.SERVER_PORT && !input.env.PORT
    && ports[0].containerPort !== input.exposedPort) {
    const oldPrimary = ports[0].containerPort;
    ports = ports.map((spec) => spec.containerPort === oldPrimary
      ? { ...spec, containerPort: input.exposedPort! }
      : spec);
    if (fullEgg.variables.some((v) => v.envVariable === 'SERVER_PORT')) {
      env.SERVER_PORT = String(input.exposedPort);
    } else if (fullEgg.variables.some((v) => v.envVariable === 'PORT')) {
      env.PORT = String(input.exposedPort);
    }
  }
  // Remapping must never publish an admin-only port: drop any spec
  // whose (possibly remapped) container port is an egg admin port.
  const adminPortNumbers = new Set<number>();
  for (const port of fullEgg.mica.ports) {
    if (!ADMIN_ONLY_PORT.test(port.name) && !ADMIN_ONLY_DESCRIPTION.test(port.description ?? '')) continue;
    for (const m of (port.description ?? '').matchAll(/(\d{2,5})/g)) adminPortNumbers.add(Number(m[1]));
  }
  if (adminPortNumbers.size) {
    ports = ports.filter((spec) => !adminPortNumbers.has(spec.containerPort));
  }
  const seen = new Set<string>();
  ports = ports.filter((spec) => {
    const key = `${spec.containerPort}/${spec.protocol}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, 16);

  return {
    egg: {
      ...fullEgg,
      dockerImages,
      startup: input.startupOverride?.trim() ? input.startupOverride : fullEgg.startup,
      // 'required' is enforced by the shop code-env layer, not at first
      // provision: a bot service is created before the customer pastes
      // its token, and the agent rejecting the create would strand it in
      // provisioning_failed. Defaults/rules otherwise pass through.
      variables: fullEgg.variables.map((variable) => ({
        ...variable,
        /* Placeholder secret defaults are replaced by the resolved
           per-service value so no layer downstream can fall back to
           the known password. */
        ...(isPlaceholderSecretVariable(variable)
          ? { defaultValue: env[variable.envVariable] }
          : {}),
        rules: variable.rules.split('|').filter((rule) => rule !== 'required').join('|'),
      })),
    } as unknown as Record<string, unknown>,
    env,
    ports,
  };
}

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
): Promise<{ containerId: string; hostPort?: number; ports: AgentServerStatus['ports']; diskQuotaEnforced: boolean; limitsEnforced: boolean }> {
  // Supply-chain gate before anything reaches the node: game/code
  // (egg category minecraft/game/bot, or code limits) digest-pinned,
  // registry allowlisted. The agent re-checks as last line.
  const eggCategory = String(
    (input.egg.mica as Record<string, unknown> | undefined)?.category ?? '',
  ).toLowerCase();
  const requireDigest = ['minecraft', 'game', 'bot'].includes(eggCategory)
    || Boolean(input.limits);
  const gateImage = input.image
    ?? Object.values((input.egg.dockerImages as Record<string, unknown>) ?? {})
      .find((v): v is string => typeof v === 'string');
  if (gateImage) {
    try {
      assertProvisionImageAllowed(gateImage, { requireDigest });
    } catch (error) {
      throw new DockerEngineError(
        error instanceof Error ? error.message : 'Docker image bị chặn.', 400);
    }
  }
  // Image pull on a fresh node can take minutes; match the agent's own
  // pull timeout instead of failing provisioning early.
  const created = await agentJson<{
    id: string;
    name?: string;
    ports?: AgentServerStatus['ports'];
    diskQuotaEnforced?: boolean;
    limitsEnforced?: boolean;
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
  // Bind the response to the request: a fake/MITM agent must not be
  // able to attach another customer's container to this service.
  // Legit ids are a Docker 64-hex id or the youki id mica-<name>.
  if (!created?.id || typeof created.id !== 'string'
    || !(/^[a-f0-9]{64}$/.test(created.id) || created.id === `mica-${input.name}`)
    || (created.name !== undefined && created.name !== input.name)) {
    throw new DockerEngineError('Phản hồi tạo server của Mica Agent không khớp yêu cầu.', 502);
  }
  const requested = new Set((input.ports ?? []).map((spec) => `${spec.containerPort}/${spec.protocol ?? 'tcp'}`));
  const rawPorts = created.ports ?? [];
  if (!Array.isArray(rawPorts) || rawPorts.some((port) => !port
    || !Number.isInteger(port.containerPort) || port.containerPort < 1 || port.containerPort > 65535
    || (port.protocol !== 'tcp' && port.protocol !== 'udp')
    || (port.hostPort !== undefined && (!Number.isInteger(port.hostPort) || port.hostPort < 1 || port.hostPort > 65535))
    || (requested.size > 0 && !requested.has(`${port.containerPort}/${port.protocol}`)))) {
    throw new DockerEngineError('Phản hồi cổng của Mica Agent không hợp lệ.', 502);
  }
  const ports = rawPorts;
  const hostPort = ports.find((p) => p.hostPort)?.hostPort;
  // Bughunt50: a youki node that cannot enforce cgroup limits
  // reports limitsEnforced=false; surface it instead of silently
  // selling an unlimited container under a quota/RAM-limit promise.
  // Absent field = Docker backend / older agent (limits applied).
  return { containerId: created.id, hostPort, ports, diskQuotaEnforced: created.diskQuotaEnforced === true, limitsEnforced: created.limitsEnforced !== false };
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
  return joinAgentTelemetry(`stats:${node.id}:${containerId}`, () =>
    agentJson<AgentServerStats>(node, serverPath(containerId, '/stats'), {}, 15_000));
}

export interface AgentEgressShaping {
  applied: boolean;
  method: string | null;
  rateMbps: number | null;
  reason: string;
  veth: string | null;
  ifb: string | null;
  updatedAt: number;
}

/** Agent-side monthly egress accounting + shaping status
 *  (agent/agent.ts egress section). txBytesPeriod is accumulated on the
 *  node, so it survives panel outages and container recreates. */
export interface AgentEgressReport {
  name: string;
  mbps: number;
  quotaGb: number;
  cycleAnchorDay: number;
  periodKey: string;
  periodStart: number;
  periodEnd: number;
  txBytesPeriod: number;
  rxBytesPeriod: number;
  quotaBytes: number;
  percent: number;
  verdict: 'ok' | 'warn' | 'exceeded';
  throttledMbps: number | null;
  shaping: AgentEgressShaping;
  lastSampleAt: number | null;
  updatedAt: number;
}

export async function getAgentEgress(
  node: InfraNode,
  containerId: string,
): Promise<AgentEgressReport> {
  return agentJson<AgentEgressReport>(node, serverPath(containerId, '/egress'), {}, 15_000);
}

/** Push quota policy to the node: throttle to `mbps` or restore the tier
 *  rate. The report's shaping.applied tells the panel whether the cap is
 *  really enforced (false = shaping off/unavailable, fall back to the
 *  reactive sampler's stop). */
export async function setAgentEgressThrottle(
  node: InfraNode,
  containerId: string,
  action: { mbps: number } | { action: 'restore' },
): Promise<AgentEgressReport> {
  // Version-skew gate: an agent below the supported floor (or without
  // egress) gets a clear refusal, not an opaque node-side failure.
  const refusal = agentPushRefusal(
    node.agent_version, parseAgentFeatures(node.agent_features), 'egress', node.agent_protocol);
  if (refusal) throw new DockerEngineError(`Không đẩy được cấu hình egress: ${refusal}.`, 502);
  return agentJson<AgentEgressReport>(node, serverPath(containerId, '/egress'), {
    method: 'POST',
    body: JSON.stringify(action),
  }, 20_000);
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
  return joinAgentTelemetry(`logs:${node.id}:${containerId}:${safeTail}`, async () => {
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
  });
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
): Promise<{ path: string; content: string; version: string }> {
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
      if (parsed.error) detail = sanitizeAgentError(String(parsed.error));
    } catch { /* keep default */ }
    throw new DockerEngineError(detail, response.status >= 500 ? 502 : response.status);
  }
  const { bytes, truncated } = await readResponseCapped(response, AGENT_FILE_CAP_BYTES);
  if (truncated) throw new DockerEngineError('Tệp vượt quá 1MB, không mở được trong editor.', 413);
  // Round8 editor version token. New agents report it; older agents
  // do not, so compute it panel-side from the exact bytes either way
  // (and verify the header when present — a mismatch means the body
  // was altered in transit).
  const version = createHash('sha256').update(bytes).digest('hex');
  const reported = response.headers.get('x-file-sha256');
  if (reported && reported !== version) {
    throw new DockerEngineError('Nội dung tệp từ node không khớp checksum.', 502);
  }
  return { path: relPath, content: new TextDecoder().decode(bytes), version };
}

export interface AgentFileWriteOptions {
  /** Round8 editor stale-overwrite guard (see agent writeFileWithin). */
  expectedVersion?: string;
  /** Round8 create-only: refuse instead of truncating an existing file. */
  createOnly?: boolean;
}

export async function writeAgentFile(
  node: InfraNode,
  containerId: string,
  relPath: string,
  content: string,
  opts: AgentFileWriteOptions = {},
): Promise<{ path: string; version: string }> {
  const bytes = new TextEncoder().encode(content);
  if (bytes.length > AGENT_FILE_CAP_BYTES) {
    throw new DockerEngineError('Tệp vượt quá 1MB.', 413);
  }
  if (opts.expectedVersion !== undefined
    && !/^[a-f0-9]{64}$/.test(opts.expectedVersion)) {
    throw new DockerEngineError('Phiên bản tệp kỳ vọng không hợp lệ.', 400);
  }
  if ((opts.expectedVersion || opts.createOnly)
    && !agentSupportsFeature(
      node.agent_version, parseAgentFeatures(node.agent_features), 'file-version')) {
    /* Agent too old to enforce the precondition itself (it would
       ignore the query params): check panel-side right before the
       write. The window shrinks from "tab open for hours" to one
       round trip, and the query params still ride along so an
       agent that was upgraded since its last health probe enforces
       atomically. */
    let current: { version: string } | null = null;
    try {
      current = await readAgentFile(node, containerId, relPath);
    } catch (error) {
      if (!(error instanceof DockerEngineError) || error.status !== 404) throw error;
    }
    if (opts.createOnly && current) {
      throw new DockerEngineError('Tệp đã tồn tại.', 409);
    }
    if (opts.expectedVersion
      && (!current || current.version !== opts.expectedVersion)) {
      throw new DockerEngineError(
        'Tệp đã thay đổi kể từ lúc mở. Hãy tải lại tệp trước khi lưu.', 409);
    }
  }
  const query = new URLSearchParams({ path: relPath });
  if (opts.expectedVersion) query.set('expectedSha256', opts.expectedVersion);
  if (opts.createOnly) query.set('createOnly', '1');
  const result = await agentJson<{ path: string; sha256?: string }>(
    node,
    serverPath(containerId, `/files/content?${query.toString()}`),
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: bytes as BodyInit,
    },
    30_000,
  );
  return {
    path: result.path ?? relPath,
    version: result.sha256 && /^[a-f0-9]{64}$/.test(result.sha256)
      ? result.sha256
      : createHash('sha256').update(bytes).digest('hex'),
  };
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
  opts: { replace?: boolean } = {},
): Promise<{ renamed: true }> {
  await agentJson(node, serverPath(containerId, '/files/rename'), {
    method: 'POST',
    body: JSON.stringify({ from: fromRel, to: toRel, replace: opts.replace === true }),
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
      if (parsed.error) detail = sanitizeAgentError(String(parsed.error));
    } catch { /* keep default */ }
    throw new DockerEngineError(detail, response.status >= 500 ? 502 : response.status);
  }
  return {
    stream: response.body as ReadableStream<Uint8Array>,
    included: decodePathList(response.headers.get('x-mica-backup-included')),
    skipped: decodePathList(response.headers.get('x-mica-backup-skipped')),
    entries: Math.max(0, Math.floor(Number(response.headers.get('x-mica-backup-entries') ?? 0)) || 0),
    totalBytes: Math.max(0, Math.floor(Number(response.headers.get('x-mica-backup-bytes') ?? 0)) || 0),
  };
}

export interface RestoreArchiveOptions {
  /* Rollback-only paths absent from the archive (they did not exist
     when the safety backup was taken) that the agent must still clear
     to undo a failed import. See agent restoreBackupArchiveFileWithin. */
  clearPaths?: string[];
  /* Đợt 24: sha256 of the archive bytes being streamed. Sent as
     x-mica-backup-sha256 (bound into the signed stream hash) only
     when the node agent advertises 'restore-sha256' — an old agent
     would reject the v2 signature, so it keeps legacy behaviour
     until upgraded. The agent refuses pre-extract on mismatch. */
  sha256?: string | null;
}

export async function restoreAgentBackupArchive(
  node: InfraNode,
  containerId: string,
  paths: string[],
  archive: Uint8Array | ReadableStream<Uint8Array>,
  maxBytes?: number,
  options?: RestoreArchiveOptions,
): Promise<{ files: number; dirs: number; bytes: number }> {
  const result = await agentJson<{ files: number; dirs: number; bytes: number }>(
    node,
    serverPath(containerId, '/backup/restore'),
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/gzip',
        'x-mica-backup-paths': Buffer.from(JSON.stringify(paths), 'utf8').toString('base64url'),
        ...(maxBytes && Number.isSafeInteger(maxBytes) && maxBytes > 0
          ? { 'x-mica-backup-max-bytes': String(maxBytes) } : {}),
        ...(options?.clearPaths?.length
          ? {
            'x-mica-backup-clear-paths': Buffer.from(
              JSON.stringify(options.clearPaths), 'utf8').toString('base64url'),
          } : {}),
        ...(options?.sha256 && /^[a-f0-9]{64}$/i.test(options.sha256)
          && agentSupportsFeature(node.agent_version, parseAgentFeatures(node.agent_features), 'restore-sha256')
          ? { 'x-mica-backup-sha256': options.sha256.toLowerCase() } : {}),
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

export interface PublishedPort {
  containerPort: number;
  protocol: 'tcp' | 'udp';
  hostPort: number;
}

export interface PrimaryPortHints {
  /** Host port persisted at provisioning (the assigned main port). */
  publishedHostPort?: number | null;
  /** Egg primary container port, for when the persisted host port is
   *  stale (container recreated outside the shop). */
  primaryContainerPort?: number | null;
}

/**
 * Bughunt58: inspect port order is NOT primary-first. Docker returns a
 * map (Go marshals keys sorted, so "19132/udp" precedes "25565/tcp")
 * and the agent sorted by container port — a Paper+Geyser server's
 * main address became the Geyser UDP mapping, and the wake resolver
 * then persisted that wrong port as published_host_port. Order by
 * the persisted assigned port first, then the egg primary container
 * port (TCP before UDP for both-protocol primaries), keeping the
 * remaining mappings in their incoming order.
 */
export function orderPublishedPorts<T extends PublishedPort>(
  ports: T[],
  hints: PrimaryPortHints = {},
): T[] {
  const published = hints.publishedHostPort;
  const primaryContainer = hints.primaryContainerPort;
  const rank = (port: T): number => {
    if (published && port.hostPort === published) return 0;
    if (primaryContainer && port.containerPort === primaryContainer) {
      return port.protocol === 'tcp' ? 1 : 2;
    }
    return 3;
  };
  return ports
    .map((port, index) => ({ port, index }))
    .sort((a, b) => rank(a.port) - rank(b.port) || a.index - b.index)
    .map(({ port }) => port);
}

function withPrimaryPort(
  status: DockerContainerStatus,
  hints: PrimaryPortHints,
): DockerContainerStatus {
  const ports = orderPublishedPorts(status.ports ?? [], hints);
  return {
    ...status,
    ports,
    hostPort: ports[0]?.hostPort,
    containerPort: ports[0]?.containerPort ?? status.containerPort,
  };
}

/** Driver-dispatching facade so panel/shop code routes by node driver
 *  instead of always speaking Docker Engine directly. */
export async function inspectContainerCore(
  node: InfraNode,
  containerId: string,
  hints: PrimaryPortHints = {},
): Promise<DockerContainerStatus> {
  if (node.driver !== 'mica-agent') {
    return withPrimaryPort(await inspectDockerContainer(node, containerId), hints);
  }
  const [status, stats] = await Promise.all([
    getAgentServerStatus(node, containerId),
    getAgentServerStats(node, containerId).catch(() => null),
  ]);
  const publishedPorts = orderPublishedPorts(
    status.ports
      .filter((p) => p.hostPort)
      .map((p) => ({ containerPort: p.containerPort, protocol: p.protocol, hostPort: p.hostPort! })),
    hints,
  );
  const primaryPort = publishedPorts[0] ?? status.ports[0];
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
    // Hunt72: running but stats read failed -> zeros are unknown.
    statsAvailable: !status.running || stats !== null,
    hostPort: primaryPort?.hostPort,
    containerPort: primaryPort?.containerPort,
    // Bughunt46: every published mapping so the panel can list the
    // egg extra ports (query/Geyser/Dynmap) instead of hiding them.
    // Bughunt58: primary first (see orderPublishedPorts).
    ports: publishedPorts,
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

/** Bughunt58: logs/command facades so auto-sleep routes by driver too
 *  (it spoke Docker Engine directly, which agent nodes do not expose). */
export async function getContainerCoreLogs(
  node: InfraNode,
  containerId: string,
  tail = 300,
): Promise<string> {
  if (node.driver === 'mica-agent') return getAgentLogs(node, containerId, tail);
  return getDockerContainerLogs(node, containerId, tail);
}

export async function sendContainerCoreCommand(
  node: InfraNode,
  containerId: string,
  command: string,
): Promise<void> {
  if (node.driver === 'mica-agent') return sendAgentConsoleCommand(node, containerId, command);
  return sendDockerConsoleCommand(node, containerId, command);
}
