import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { database } from '../accounts';
import { createLogger } from '../logger';
import { RateLimiter } from '../rate-limit';
import { getInfraNodeWithToken, listInfraNodesWithToken, type InfraNode } from '../shop';
import { validateInfraEndpoint } from '../infra-endpoint';
import { ensureSleepSchema, parseProductBilling, requestWakeOnJoin, sleepingMotd } from './sleep';
import { wakeMode } from './wake-proxy';
import { ensureSubdomainSchema } from './subdomain';
import { agentPushRefusal, parseAgentFeatures } from '../agent-version';
import { wakeGraceToken } from '../agent-rotation';
import { signedAgentHeaders } from '../agent-signing';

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
/** Mirror of agent WAKE_MAX_SERVICES: panel caps before pushing so the
 *  513th service is excluded loudly here, not rejected node-wide (M4). */
export const WAKE_MAX_SERVICES_PER_NODE = 512;
/** Mirrors of the agent's per-service validation (agent/wake-proxy.ts):
 *  panel filters with a loud log per excluded service so one legacy bad
 *  hostname cannot freeze the whole node snapshot (M4). */
const WAKE_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const WAKE_SERVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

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
 * sleep-enabled services by legacy hostname, plus every service with a
 * claimed free subdomain by its fqdn (SRV points at this proxy, so a
 * claimed address routes even when auto-sleep is off — state 'awake').
 * Duplicate hostnames excluded entirely (M13); invalid hostname/id and
 * any beyond the 512-per-node cap excluded per-service with a log (M4).
 * Non-active and expired-monthly services are 'unavailable' (agent
 * kicks, never splices — M5) or dropped when terminated.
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
    subdomain_fqdn: string | null; expires_at: number;
    billing_type: string | null; provision_config: string | null;
    created_at: number;
  }, [string]>(`
    SELECT s.id, s.product_name, s.display_name, s.hostname, s.status, s.created_at,
      s.published_host_port, ss.state, ss.enabled AS sleep_enabled,
      g.fqdn AS subdomain_fqdn, s.expires_at, ss.billing_type,
      cp.provision_config
    FROM services s
    LEFT JOIN service_sleep_settings ss ON ss.service_id = s.id
    LEFT JOIN game_subdomains g
      ON g.service_id = s.id AND g.status = 'active'
    LEFT JOIN orders o ON o.id = s.order_id
    LEFT JOIN catalog_products cp ON cp.id = o.product_id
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
  /* M7 cap fairness: when routes exceed the per-node cap, keep
     sleep-enabled services first, then oldest services — alphabetical
     hostname order let early-alphabet squatted names evict legitimate
     hostnames. Output is re-sorted by hostname below. */
  const orderedRoutes = [...byHostname].sort(([aHost, a], [bHost, b]) => {
    const aSleep = a.some((r) => r.row.sleep_enabled === 1) ? 0 : 1;
    const bSleep = b.some((r) => r.row.sleep_enabled === 1) ? 0 : 1;
    if (aSleep !== bSleep) return aSleep - bSleep;
    const aCreated = Math.min(...a.map((r) => r.row.created_at ?? 0));
    const bCreated = Math.min(...b.map((r) => r.row.created_at ?? 0));
    if (aCreated !== bCreated) return aCreated - bCreated;
    return aHost.localeCompare(bHost);
  });
  for (const [hostname, group] of orderedRoutes) {
    if (new Set(group.map((route) => route.row.id)).size !== 1) {
      log.warn('wake_node.duplicate_hostname_excluded', { nodeId, hostname, count: group.length });
      continue;
    }
    const row = group[0].row;
    // M4 isolation: exclude (loudly, per service) anything the agent
    // would reject, and cap the snapshot at the agent's limit.
    if (!WAKE_SERVICE_ID_RE.test(row.id)) {
      log.warn('wake_node.service_excluded', { nodeId, serviceId: row.id, hostname, reason: 'invalid serviceId' });
      continue;
    }
    if (!hostname || hostname.length > 253 || hostname.includes('..') || !WAKE_HOSTNAME_RE.test(hostname)) {
      log.warn('wake_node.service_excluded', { nodeId, serviceId: row.id, hostname, reason: 'invalid hostname' });
      continue;
    }
    if (services.length >= WAKE_MAX_SERVICES_PER_NODE) {
      log.warn('wake_node.service_excluded', {
        nodeId, serviceId: row.id, hostname,
        reason: `over the ${WAKE_MAX_SERVICES_PER_NODE}-service cap for one node`,
      });
      continue;
    }
    const productName = row.display_name?.trim() || row.product_name;
    // M5 panel guard is authoritative: suspended/failed AND
    // expired-monthly services are 'unavailable' (agent kicks, never
    // splices), even if their container is still up. Pay-by-play has
    // no monthly expiry (H4), so it is exempt from the expiry check.
    const payByPlay = row.billing_type === 'pay_by_play'
      || parseProductBilling(row.provision_config).billingType === 'pay_by_play';
    const expiredMonthly = !payByPlay && row.expires_at <= now;
    const state = row.status !== 'active' || expiredMonthly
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
export interface WakePushResult {
  ok: boolean;
  error: string | null;
  services: number;
  /** Services the agent dropped in per-service validation (M4). */
  rejected?: Array<{ serviceId: string; reason: string }>;
}

export async function pushWakeConfigToNode(
  node: InfraNode,
  opts: { fetchImpl?: typeof fetch; now?: number; env?: Record<string, string | undefined> } = {},
): Promise<WakePushResult> {
  // M2: only node mode may push snapshots. In off/panel mode a stale
  // agent config must age out, not be refreshed forever by callbacks
  // or a stray sync call.
  const mode = wakeMode(opts.env);
  if (mode !== 'node') {
    return { ok: false, error: `wake mode is ${mode}, not node (config push disabled)`, services: 0 };
  }
  if (node.driver !== 'mica-agent' || !node.enabled) {
    return { ok: false, error: 'not an enabled mica-agent node', services: 0 };
  }
  // Version-skew gate: refuse clearly instead of pushing wake config
  // at an agent too old to understand it (stale config ages out).
  const refusal = agentPushRefusal(
    node.agent_version, parseAgentFeatures(node.agent_features), 'wake', node.agent_protocol);
  if (refusal) return { ok: false, error: refusal, services: 0 };
  const config = buildWakeConfigForNode(node.id, opts);
  if (!config) {
    return { ok: false, error: 'MICAHOST_ORIGIN missing/invalid for wake callback', services: 0 };
  }
  // Same endpoint law as save/agentFetch: metadata literals and
  // plain-http public hosts must never receive the bearer token,
  // even if a legacy/manual DB row bypassed saveInfraNode.
  let endpoint: string;
  try {
    endpoint = validateInfraEndpoint('mica-agent', node.endpoint);
  } catch {
    return { ok: false, error: 'invalid agent endpoint', services: config.services.length };
  }
  try {
    const pushBody = JSON.stringify(config);
    const pushHeaders = new Headers({
      'content-type': 'application/json',
      ...(node.auth_token ? { authorization: `Bearer ${node.auth_token}` } : {}),
    });
    // Same anti-replay signature as agentFetch (server/agent-signing.ts);
    // this push bypasses mica-agent.ts, so sign here too.
    if (node.auth_token) {
      for (const [name, value] of Object.entries(
        signedAgentHeaders(node.auth_token, 'POST', '/v1/wake/config', pushBody, pushHeaders),
      )) pushHeaders.set(name, value);
    }
    const res = await (opts.fetchImpl ?? fetch)(`${endpoint}/v1/wake/config`, {
      method: 'POST',
      headers: pushHeaders,
      body: pushBody,
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
    });
    // Read with a cap so a broken agent cannot stream into the panel,
    // and PARSE the body (M3): the agent answers 200 with
    // {ok:false, reason, rejected, wake:{listeners:[{error}]}} for
    // stale-version rejections and listener bind failures — checking
    // only res.ok logged those as successful syncs while wake routing
    // was dead or frozen (e.g. panel clock behind the persisted
    // config version after a restart).
    let text = '';
    let oversized = false;
    if (res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > PUSH_RESPONSE_CAP) {
          oversized = true;
          await reader.cancel().catch(() => {});
          break;
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    }
    if (!res.ok) {
      // 409 = wake proxy disabled on the node (operator has not opted
      // in). Expected during rollout; log once per sync at warn level.
      let detail = '';
      try {
        const parsed = JSON.parse(text) as { error?: unknown };
        if (typeof parsed.error === 'string') detail = `: ${parsed.error.slice(0, 200)}`;
      } catch { /* non-JSON error body */ }
      return {
        ok: false,
        error: res.status === 409
          ? 'wake proxy disabled on node (MICA_AGENT_WAKE_PROXY)'
          : `agent returned ${res.status}${detail}`,
        services: config.services.length,
      };
    }
    if (oversized) {
      return { ok: false, error: 'agent wake config response too large', services: config.services.length };
    }
    let parsed: {
      ok?: unknown; reason?: unknown; rejected?: unknown;
      wake?: { listeners?: Array<{ port?: unknown; error?: unknown }> };
    };
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch {
      return { ok: false, error: 'agent wake config response was not JSON', services: config.services.length };
    }
    const rejected = Array.isArray(parsed.rejected)
      ? parsed.rejected
        .filter((r): r is { serviceId: string; reason: string } =>
          Boolean(r) && typeof r === 'object'
          && typeof (r as { serviceId?: unknown }).serviceId === 'string'
          && typeof (r as { reason?: unknown }).reason === 'string')
        .slice(0, WAKE_MAX_SERVICES_PER_NODE)
        .map((r) => ({ serviceId: r.serviceId.slice(0, 128), reason: r.reason.slice(0, 200) }))
      : [];
    for (const entry of rejected) {
      log.warn('wake_node.service_rejected_by_agent', {
        nodeId: node.id, serviceId: entry.serviceId, reason: entry.reason,
      });
    }
    const listenerErrors = (parsed.wake?.listeners ?? [])
      .filter((l) => typeof l?.error === 'string' && l.error)
      .map((l) => `:${String(l.port ?? '?')} ${String(l.error).slice(0, 160)}`);
    if (parsed.ok !== true) {
      const reason = typeof parsed.reason === 'string' && parsed.reason
        ? parsed.reason.slice(0, 300)
        : 'agent reported ok:false';
      return {
        ok: false,
        error: reason.includes('stale version')
          ? `agent rejected config as stale version (${reason}); check panel/agent clocks`
          : `agent did not apply wake config: ${reason}`,
        services: config.services.length,
        ...(rejected.length ? { rejected } : {}),
      };
    }
    if (listenerErrors.length) {
      return {
        ok: false,
        error: `wake listener failed on node: ${listenerErrors.join('; ')}`,
        services: config.services.length,
        ...(rejected.length ? { rejected } : {}),
      };
    }
    if (rejected.length) {
      return {
        ok: false,
        error: `agent rejected ${rejected.length} service(s): `
          + rejected.slice(0, 3).map((r) => `${r.serviceId} (${r.reason})`).join('; '),
        services: config.services.length,
        rejected,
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
): Promise<Array<{ nodeId: string } & WakePushResult>> {
  if (wakeMode(opts.env) !== 'node') return [];
  const nodes = listInfraNodesWithToken()
    .filter((node) => node.driver === 'mica-agent' && node.enabled);
  /* Round9: pushes were sequential, so one slow/dead node (push
     timeout) head-of-line blocked config sync for every node behind
     it on the 60s tick. Nodes are independent; bounded pool, result
     order preserved. */
  const results: Array<{ nodeId: string } & WakePushResult> = new Array(nodes.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(4, nodes.length) }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= nodes.length) return;
      const node = nodes[index];
      const result = await pushWakeConfigToNode(node, opts);
      if (!result.ok) {
        log.warn('wake_node.push_failed', { nodeId: node.id, error: result.error });
      }
      results[index] = { nodeId: node.id, ...result };
    }
  });
  await Promise.all(workers);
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
  const node = getInfraNodeWithToken(nodeId);
  if (!node || node.driver !== 'mica-agent' || !node.enabled) return fail(401, 'unknown node');
  if (!node.auth_token || node.auth_token.length < 32) return fail(401, 'node token not configured');
  const presented = Buffer.from(signature.toLowerCase());
  // During token rotation grace the node still signs wake callbacks
  // with its primary (old) token; accept current or grace token.
  // Both candidates are always compared (no timing oracle).
  const candidates = [node.auth_token, wakeGraceToken(nodeId, now)].filter(
    (token): token is string => Boolean(token && token.length >= 32),
  );
  let signatureOk = false;
  for (const token of candidates) {
    const wanted = Buffer.from(expectedWakeSignature(token, rawBody, timestampMs, nonce));
    if (presented.length === wanted.length && timingSafeEqual(presented, wanted)) {
      signatureOk = true;
    }
  }
  if (!signatureOk) return fail(401, 'bad signature');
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
    env?: Record<string, string | undefined>;
    wake?: typeof requestWakeOnJoin;
    pushConfig?: (node: InfraNode) => Promise<unknown>;
  } = {},
): Promise<AgentWakeResponse> {
  // M2: mode gate first — in off/panel mode a node holding a stale
  // persisted config must not wake anything (or get a fresh snapshot
  // pushed back perpetuating it), however valid its signature is.
  // Denial shape matches a normal refusal so the agent kicks with a
  // clear reason and briefly caches it instead of hammering.
  const mode = wakeMode(deps.env);
  if (mode !== 'node') {
    return {
      status: 409,
      body: {
        accepted: false,
        reason: 'Tính năng đánh thức khi vào game đang tắt trên hệ thống. Thử lại sau hoặc liên hệ chủ server.',
        error: `wake mode is ${mode}, not node`,
      },
    };
  }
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
  const push = deps.pushConfig ?? ((n: InfraNode) => pushWakeConfigToNode(n, { env: deps.env }));
  void Promise.resolve(push(node)).catch(() => {});
  return {
    status: result.accepted ? 200 : 409,
    body: {
      accepted: result.accepted,
      state: result.state,
      etaSeconds: result.etaSeconds,
      // Bughunt14: never leak the owner's financial denial reason
      // (wallet balance / budget cap / suspension) to a joining player.
      reason: result.accepted ? result.reason
        : 'Server đang ngủ và chưa đánh thức được. Thử lại sau ít phút hoặc liên hệ chủ server.',
    },
  };
}
