import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { database } from '../accounts';
import { createLogger } from '../logger';
import { RateLimiter } from '../rate-limit';
import { listInfraNodes, type InfraNode } from '../shop';
import { ensureSleepSchema, requestWakeOnJoin, sleepingMotd } from './sleep';
import { wakeMode } from './wake-proxy';
import { ensureSubdomainSchema } from './subdomain';

/**
 * Node-side wake-on-join (MICAHOST_WAKE_MODE=node): the Minecraft proxy
 * runs beside Mica Agent on each game node (agent/wake-proxy.ts) instead
 * of hairpinning through the panel host. The panel remains the only wake
 * authority:
 *
 *   panel -> agent  POST /v1/wake/config (per-node bearer token)
 *                   full snapshot: hostname routes, sleep state, MOTD,
 *                   backend loopback port. Pushed every minute and after
 *                   every agent-requested wake.
 *   agent -> panel  POST /api/agent/wake (signed callback, below)
 *                   "a player is joining sleeping service X" — the panel
 *                   runs requestWakeOnJoin with every billing guard and
 *                   answers accepted/denied. The agent never starts a
 *                   container on its own authority and fails closed
 *                   (kick + MOTD from last config) when the panel is
 *                   unreachable.
 *
 * Callback authentication: HMAC-SHA256 keyed from the per-node agent
 * token (domain-separated), over timestamp + nonce + body hash; ±120s
 * window, per-node nonce replay cache, service-must-belong-to-node
 * check, and rate limits per node/service/player-IP. Signing scheme is
 * mirrored in agent/wake-proxy.ts — keep in sync.
 */

const log = createLogger({ component: 'wake-node' });

export const WAKE_NODE_DEFAULT_PORT = 25565;
export const WAKE_CALLBACK_MAX_SKEW_MS = 120_000;
const NONCE_CACHE_MAX = 10_000;
const PUSH_TIMEOUT_MS = 10_000;
const PUSH_RESPONSE_CAP = 64 * 1024;

export interface WakeNodeServiceConfig {
  serviceId: string;
  hostname: string;
  productName: string;
  motd: string;
  backendHost: string;
  backendPort: number | null;
  state: 'awake' | 'sleeping' | 'unavailable';
  maxPlayers: number;
  versionName: string;
}

export interface WakeNodeConfig {
  version: number;
  nodeId: string;
  panelCallbackUrl: string;
  listenPort: number;
  services: WakeNodeServiceConfig[];
}

/** Public panel origin the agent calls back to. MICAHOST_ORIGIN in
 *  production (https); loopback http is accepted for dev because the
 *  agent enforces the same rule on its side. */
export function wakePanelCallbackUrl(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const origin = env.MICAHOST_ORIGIN?.trim().replace(/\/+$/, '');
  if (!origin) return null;
  try {
    const url = new URL(origin);
    if (url.username || url.password || url.pathname !== '/') return null;
    const loopback = url.hostname === 'localhost' || url.hostname === '::1'
      || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(url.hostname);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return null;
    return `${origin}/api/agent/wake`;
  } catch {
    return null;
  }
}

export function wakeNodeListenPort(
  env: Record<string, string | undefined> = process.env,
): number {
  const port = Number(env.MICAHOST_WAKE_NODE_PORT ?? WAKE_NODE_DEFAULT_PORT);
  return Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : WAKE_NODE_DEFAULT_PORT;
}

/* Monotonic per-node config version: wall clock, but never going
 * backwards within this process (agent rejects stale pushes). */
const lastVersionByNode = new Map<string, number>();
function nextConfigVersion(nodeId: string, now: number): number {
  const version = Math.max(now, (lastVersionByNode.get(nodeId) ?? 0) + 1);
  lastVersionByNode.set(nodeId, version);
  return version;
}

/**
 * Build the config snapshot for one node from the panel DB. Routed:
 * sleep-enabled services by their legacy hostname, plus every service
 * with a claimed free subdomain by its fqdn (the SRV record points at
 * this proxy, so a claimed address must route even when auto-sleep is
 * off — state 'awake', plain splice). Duplicate hostnames on the node
 * are excluded entirely (M13: never guess a tenant).
 * Suspended services are pushed as 'unavailable'; terminated dropped.
 */
export function buildWakeConfigForNode(
  nodeId: string,
  opts: { now?: number; env?: Record<string, string | undefined> } = {},
): WakeNodeConfig | null {
  const callbackUrl = wakePanelCallbackUrl(opts.env);
  if (!callbackUrl) return null;
  const now = opts.now ?? Date.now();
  const db = database();
  ensureSleepSchema(db);
  ensureSubdomainSchema(db);
  const rows = db.query<{
    id: string; product_name: string; display_name: string | null;
    hostname: string | null; status: string; published_host_port: number | null;
    state: string | null; sleep_enabled: number | null;
    subdomain_fqdn: string | null;
  }, [string]>(`
    SELECT s.id, s.product_name, s.display_name, s.hostname, s.status,
      s.published_host_port, ss.state, ss.enabled AS sleep_enabled,
      g.fqdn AS subdomain_fqdn
    FROM services s
    LEFT JOIN service_sleep_settings ss ON ss.service_id = s.id
    LEFT JOIN game_subdomains g
      ON g.service_id = s.id AND g.status = 'active'
    WHERE s.infra_node_id = ?
      AND s.docker_container_id IS NOT NULL
      AND s.status <> 'terminated'
      AND ((ss.enabled = 1 AND s.hostname IS NOT NULL AND s.hostname <> '')
        OR g.fqdn IS NOT NULL)
    ORDER BY s.id`).all(nodeId);
  type Route = { hostname: string; row: (typeof rows)[number] };
  const byHostname = new Map<string, Route[]>();
  for (const row of rows) {
    const hostnames = new Set<string>();
    if (row.sleep_enabled === 1 && row.hostname?.trim()) {
      hostnames.add(row.hostname.trim().toLowerCase().replace(/\.$/, ''));
    }
    if (row.subdomain_fqdn?.trim()) {
      hostnames.add(row.subdomain_fqdn.trim().toLowerCase().replace(/\.$/, ''));
    }
    for (const hostname of hostnames) {
      const group = byHostname.get(hostname) ?? [];
      group.push({ hostname, row });
      byHostname.set(hostname, group);
    }
  }
  const services: WakeNodeServiceConfig[] = [];
  for (const [hostname, group] of byHostname) {
    if (new Set(group.map((route) => route.row.id)).size !== 1) {
      log.warn('wake_node.duplicate_hostname_excluded', { nodeId, hostname, count: group.length });
      continue;
    }
    const row = group[0].row;
    const productName = row.display_name?.trim() || row.product_name;
    const state = row.status !== 'active'
      ? 'unavailable' as const
      : row.sleep_enabled !== 1
        ? 'awake' as const
        : row.state === 'awake' || row.state === 'idle_warning'
          ? 'awake' as const
          : 'sleeping' as const;
    services.push({
      serviceId: row.id,
      hostname,
      productName,
      motd: sleepingMotd(productName),
      // The agent splices to the container's published port on its own
      // loopback; the public game port stays reachable while awake
      // (joining it directly cannot wake or bypass billing — see
      // docs/auto-sleep.md residuals).
      backendHost: '127.0.0.1',
      backendPort: row.published_host_port
        && row.published_host_port >= 1 && row.published_host_port <= 65_535
        ? row.published_host_port
        : null,
      state,
      maxPlayers: 20,
      versionName: 'Micahost · tự ngủ',
    });
  }
  services.sort((a, b) => a.hostname.localeCompare(b.hostname));
  return {
    version: nextConfigVersion(nodeId, now),
    nodeId,
    panelCallbackUrl: callbackUrl,
    listenPort: wakeNodeListenPort(opts.env),
    services,
  };
}

/** Push one snapshot to a node. Never throws: sync is best-effort and
 *  the next tick retries; the agent keeps serving the last config. */
export async function pushWakeConfigToNode(
  node: InfraNode,
  opts: { fetchImpl?: typeof fetch; now?: number; env?: Record<string, string | undefined> } = {},
): Promise<{ ok: boolean; error: string | null; services: number }> {
  if (node.driver !== 'mica-agent' || !node.enabled) {
    return { ok: false, error: 'not an enabled mica-agent node', services: 0 };
  }
  const config = buildWakeConfigForNode(node.id, opts);
  if (!config) {
    return { ok: false, error: 'MICAHOST_ORIGIN missing/invalid for wake callback', services: 0 };
  }
  const endpoint = node.endpoint.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^/?#]+$/i.test(endpoint)) {
    return { ok: false, error: 'invalid agent endpoint', services: config.services.length };
  }
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${endpoint}/v1/wake/config`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(node.auth_token ? { authorization: `Bearer ${node.auth_token}` } : {}),
      },
      body: JSON.stringify(config),
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    });
    // Drain with a cap so a broken agent cannot stream into the panel.
    if (res.body) {
      const reader = res.body.getReader();
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > PUSH_RESPONSE_CAP) {
          await reader.cancel().catch(() => {});
          break;
        }
      }
    }
    if (!res.ok) {
      // 409 = wake proxy disabled on the node (operator has not opted
      // in). Expected during rollout; log once per sync at warn level.
      return {
        ok: false,
        error: res.status === 409
          ? 'wake proxy disabled on node (MICA_AGENT_WAKE_PROXY)'
          : `agent returned ${res.status}`,
        services: config.services.length,
      };
    }
    return { ok: true, error: null, services: config.services.length };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'push failed',
      services: config.services.length,
    };
  }
}

/** Push fresh snapshots to every enabled Mica Agent node. */
export async function syncWakeConfigs(
  opts: { fetchImpl?: typeof fetch; now?: number; env?: Record<string, string | undefined> } = {},
): Promise<Array<{ nodeId: string; ok: boolean; error: string | null; services: number }>> {
  const results = [];
  for (const node of listInfraNodes()) {
    if (node.driver !== 'mica-agent' || !node.enabled) continue;
    const result = await pushWakeConfigToNode(node, opts);
    if (!result.ok) {
      log.warn('wake_node.push_failed', { nodeId: node.id, error: result.error });
    }
    results.push({ nodeId: node.id, ...result });
  }
  return results;
}

let syncTimer: ReturnType<typeof setInterval> | undefined;

/** Minute sync in node mode (state/port changes reach agents within a
 *  tick; wake callbacks additionally push immediately). No-op otherwise. */
export function startWakeNodeSync(): boolean {
  if (syncTimer || wakeMode() !== 'node') return false;
  if (!wakePanelCallbackUrl()) {
    log.error('wake_node.no_callback_origin', {
      hint: 'MICAHOST_WAKE_MODE=node needs a valid https MICAHOST_ORIGIN',
    });
    return false;
  }
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await syncWakeConfigs();
    } catch (error) {
      log.warn('wake_node.sync_failed', { err: error });
    } finally {
      running = false;
    }
  };
  void run();
  syncTimer = setInterval(() => void run(), 60_000);
  log.info('wake_node.sync_started', { listenPort: wakeNodeListenPort() });
  return true;
}

/* ------------------------------------------------------------------ */
/* Signed agent -> panel wake callback (verifier + handler)            */
/* ------------------------------------------------------------------ */

/** Mirror of agent/wake-proxy.ts signWakeCallback — keep in sync. */
export function expectedWakeSignature(
  agentToken: string,
  rawBody: string,
  timestampMs: number,
  nonce: string,
): string {
  const key = createHash('sha256').update(`mica-wake-callback-v1\0${agentToken}`).digest();
  const bodyHash = createHash('sha256').update(rawBody).digest('hex');
  return createHmac('sha256', key)
    .update(`mica-wake-v1\n${timestampMs}\n${nonce}\n${bodyHash}`)
    .digest('hex');
}

/* Per-node nonce replay cache. Bounded; expired entries evicted first,
 * and a full cache of live nonces fails closed rather than forgetting. */
const seenNonces = new Map<string, number>();
function claimNonce(nodeId: string, nonce: string, now: number): boolean {
  for (const [key, expiresAt] of seenNonces) {
    if (expiresAt <= now) seenNonces.delete(key);
    else break; // insertion order ~ expiry order
  }
  const key = `${nodeId}:${nonce}`;
  if (seenNonces.has(key)) return false;
  if (seenNonces.size >= NONCE_CACHE_MAX) return false;
  seenNonces.set(key, now + WAKE_CALLBACK_MAX_SKEW_MS * 2);
  return true;
}

/** Test hook: forget replay state between cases. */
export function resetWakeCallbackReplayCache(): void {
  seenNonces.clear();
}

export interface AgentWakeHeaders {
  nodeId: string | null;
  timestamp: string | null;
  nonce: string | null;
  signature: string | null;
}

export type AgentWakeVerifyResult =
  | { ok: true; node: InfraNode; serviceId: string; playerIp: string; hostname: string }
  | { ok: false; status: number; error: string };

/**
 * Verify a signed wake callback. Order matters: shape -> node lookup ->
 * timestamp window -> HMAC (constant-time) -> nonce claim -> body/service
 * binding. The nonce is only claimed after the signature verifies, so an
 * attacker cannot burn a legitimate agent's nonces.
 */
export function verifyAgentWakeRequest(
  rawBody: string,
  headers: AgentWakeHeaders,
  now = Date.now(),
): AgentWakeVerifyResult {
  const fail = (status: number, error: string): AgentWakeVerifyResult => ({ ok: false, status, error });
  const { nodeId, timestamp, nonce, signature } = headers;
  if (!nodeId || !timestamp || !nonce || !signature) return fail(401, 'missing signature headers');
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(nodeId)) return fail(401, 'invalid node');
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(nonce)) return fail(401, 'invalid nonce');
  if (!/^[a-f0-9]{64}$/i.test(signature)) return fail(401, 'invalid signature');
  const timestampMs = Number(timestamp);
  if (!Number.isInteger(timestampMs) || Math.abs(now - timestampMs) > WAKE_CALLBACK_MAX_SKEW_MS) {
    return fail(401, 'stale timestamp');
  }
  const node = database()
    .query<InfraNode, [string]>('SELECT * FROM infra_nodes WHERE id = ?')
    .get(nodeId) ?? null;
  if (!node || node.driver !== 'mica-agent' || !node.enabled) return fail(401, 'unknown node');
  if (!node.auth_token || node.auth_token.length < 32) return fail(401, 'node token not configured');
  const expected = expectedWakeSignature(node.auth_token, rawBody, timestampMs, nonce);
  const presented = Buffer.from(signature.toLowerCase());
  const wanted = Buffer.from(expected);
  if (presented.length !== wanted.length || !timingSafeEqual(presented, wanted)) {
    return fail(401, 'bad signature');
  }
  if (!claimNonce(nodeId, nonce, now)) return fail(401, 'replayed nonce');
  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawBody) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
    body = parsed as Record<string, unknown>;
  } catch {
    return fail(400, 'body must be JSON');
  }
  if (body.v !== 1 || body.nodeId !== nodeId || typeof body.serviceId !== 'string') {
    return fail(400, 'invalid wake request body');
  }
  const service = database()
    .query<{ infra_node_id: string | null }, [string]>(
      'SELECT infra_node_id FROM services WHERE id = ?',
    )
    .get(body.serviceId) ?? null;
  // A node may only request wakes for its own services, even with a
  // valid signature for itself.
  if (!service || service.infra_node_id !== nodeId) return fail(403, 'service not on this node');
  return {
    ok: true,
    node,
    serviceId: body.serviceId,
    playerIp: typeof body.playerIp === 'string' ? body.playerIp.slice(0, 64) : 'unknown',
    hostname: typeof body.hostname === 'string' ? body.hostname.slice(0, 253) : '',
  };
}

const wakeLimiter = new RateLimiter();

export interface AgentWakeResponse {
  status: number;
  body: {
    accepted: boolean;
    state?: string;
    etaSeconds?: number;
    reason: string | null;
    error?: string;
  };
}

/**
 * Full callback handling: verify, rate-limit, run the guarded wake,
 * then push the refreshed snapshot back to the node (state flip reaches
 * the agent immediately instead of next tick). deps are injectable for
 * tests; production uses requestWakeOnJoin + a real config push.
 */
export async function handleAgentWakeRequest(
  rawBody: string,
  headers: AgentWakeHeaders,
  deps: {
    now?: number;
    wake?: typeof requestWakeOnJoin;
    pushConfig?: (node: InfraNode) => Promise<unknown>;
  } = {},
): Promise<AgentWakeResponse> {
  const now = deps.now ?? Date.now();
  const verified = verifyAgentWakeRequest(rawBody, headers, now);
  if (!verified.ok) {
    return { status: verified.status, body: { accepted: false, reason: null, error: verified.error } };
  }
  const { node, serviceId, playerIp } = verified;
  if (!wakeLimiter.allow(`agent-wake:node:${node.id}`, 60, 60_000, now)
    || !wakeLimiter.allow(`agent-wake:svc:${serviceId}`, 20, 60_000, now)
    || !wakeLimiter.allow(`agent-wake:svc-ip:${serviceId}:${playerIp}`, 10, 60_000, now)) {
    return { status: 429, body: { accepted: false, reason: null, error: 'wake rate limited' } };
  }
  const result = await (deps.wake ?? requestWakeOnJoin)(serviceId, 'agent_proxy', now);
  // Refresh the node's snapshot regardless of outcome (denial may mean
  // state changed panel-side, e.g. suspended). Fire-and-forget: the
  // player is being held, do not add a round-trip to their join.
  const push = deps.pushConfig ?? ((n: InfraNode) => pushWakeConfigToNode(n));
  void Promise.resolve(push(node)).catch(() => {});
  return {
    status: result.accepted ? 200 : 409,
    body: {
      accepted: result.accepted,
      state: result.state,
      etaSeconds: result.etaSeconds,
      reason: result.reason,
    },
  };
}
