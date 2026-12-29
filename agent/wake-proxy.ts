/**
 * Node-side wake-on-join proxy (auto-sleep, lazymc pattern) — runs beside
 * Mica Agent on the game node so Minecraft traffic no longer hairpins
 * through the panel host (the panel-host proxy in server/shop/wake-proxy.ts
 * remains as fallback mode).
 *
 * Authority split (the whole point of the design):
 *   - The PANEL owns sleep state, billing and every wake guard. It pushes
 *     a full config snapshot to the agent (POST /v1/wake/config, bearer
 *     token): which hostnames route where, each service's sleep state,
 *     MOTD and backend (loopback) port.
 *   - The AGENT only serves the sleeping MOTD locally and, on a login to a
 *     sleeping service, asks the panel to wake it via a signed callback
 *     (HMAC-SHA256 keyed from the per-node agent token, timestamp + nonce
 *     replay protection). The agent NEVER starts a container on its own
 *     authority: no panel answer = no wake (fail closed, player gets a
 *     clear kick message; the MOTD keeps being served from the last
 *     pushed config so the server list still looks alive).
 *   - After the panel accepts, the agent holds the login (<=25s), polls
 *     the backend port, replays the buffered handshake+login bytes and
 *     splices — same behaviour/caps as the panel-host proxy (H12/M13
 *     hardening parity: global/per-IP/held-per-service connection caps,
 *     bounded handshake + hold buffers, never connect to a guessed port).
 *
 * Routing: one listener per listenPort (default a single shared 25565),
 * multiplexed by the handshake hostname (SRV records point each service
 * hostname at the node). A service may instead carry its own listenPort,
 * in which case it is the sole entry on that port and IP:port joins work
 * without a hostname.
 *
 * Standalone like agent.ts: no imports from ../server. The MC framing and
 * proxy core intentionally mirror server/shop/wake-proxy.ts — keep the
 * caps and messages in sync when either side changes.
 */
import { createHmac, createHash, randomBytes } from 'node:crypto';
import { createServer, connect, type Server, type Socket } from 'node:net';

export const WAKE_DEFAULT_LISTEN_PORT = 25565;
export const WAKE_HOLD_MS = 25_000;
export const WAKE_MAX_HOLD_BYTES = 64 * 1024;
export const WAKE_MAX_SERVICES = 512;
export const WAKE_CALLBACK_TIMEOUT_MS = 20_000;

export type WakeServiceState = 'awake' | 'sleeping' | 'unavailable';

export interface WakeServiceConfig {
  serviceId: string;
  hostname: string;
  productName: string;
  motd: string;
  /** Loopback/private only (validated) — the container's published port
   *  on this node. Null = unknown; never guessed (M13). */
  backendHost: string;
  backendPort: number | null;
  state: WakeServiceState;
  maxPlayers: number;
  versionName: string;
  /** Per-service listener port; absent = shared config listenPort. */
  listenPort?: number;
}

export interface WakeConfig {
  /** Monotonic panel-side version; stale pushes are rejected. */
  version: number;
  nodeId: string;
  /** Panel callback endpoint (https, or http on loopback for dev). */
  panelCallbackUrl: string;
  listenPort: number;
  services: WakeServiceConfig[];
}

export interface WakeDecision {
  accepted: boolean;
  reason: string | null;
}

export type WakeRequester = (
  service: WakeServiceConfig,
  ctx: { playerIp: string; hostname: string },
) => Promise<WakeDecision>;

export class WakeConfigError extends Error {}

const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const str = (v: unknown, fallback = '') => (typeof v === 'string' ? v : fallback);

const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const SERVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

function validPort(value: unknown): number | null {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 65_535 ? n : null;
}

/** Bughunt19: wake listen/backend ports must never target host services
 *  (SSH, panel, docker, the agent API itself) or privileged ports. */
function validWakePort(value: unknown): number | null {
  const n = validPort(value);
  if (n === null || n < 1024 || [2375, 2376, 3001, 4321, 9710].includes(n)) return null;
  return n;
}

/** Backend must stay node-local: loopback or RFC1918. A public backend
 *  would turn the agent into an open TCP relay for whoever can push
 *  config, and wake-on-join only ever splices to this node's containers. */
export function isLocalBackendHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/\.$/, '');
  if (h === 'localhost' || h === '::1') return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (m.slice(1).some((part) => Number(part) > 255)) return false;
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** Callback URL: https anywhere, http only to loopback (dev/tests). The
 *  signed body carries no secret, but a plaintext callback could be
 *  MITM'd into fake denials/acceptances — acceptance without a real wake
 *  only makes the agent poll a stopped backend, still fail-closed, yet
 *  TLS is required off-loopback on principle. */
export function validPanelCallbackUrl(raw: string): boolean {
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  const host = url.hostname.toLowerCase();
  return host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
}

export interface WakeRejectedService {
  serviceId: string;
  reason: string;
}

export interface NormalizedWakeConfig {
  config: WakeConfig;
  /** Per-service entries dropped by validation (bughunt6 M4). */
  rejected: WakeRejectedService[];
}

/**
 * Validate + normalize a panel-pushed config snapshot.
 *
 * Snapshot-level fields (version/nodeId/callback URL/listen port) are
 * all-or-nothing: malformed means throw WakeConfigError and the caller
 * keeps the previous config. Per-service entries are isolated
 * (bughunt6 M4): one bad hostname, a duplicate route, or the 513th
 * service must not freeze wake routing for every other tenant on the
 * node, so invalid entries are dropped and reported in `rejected`
 * while the valid remainder applies. Duplicate serviceId/route keeps
 * the first entry and rejects later claimants (never guess a tenant:
 * the panel excludes duplicate hostnames entirely before pushing, so a
 * duplicate here is already a panel bug worth surfacing loudly).
 */
export function normalizeWakeConfigWithReport(raw: unknown): NormalizedWakeConfig {
  const input = record(raw);
  const version = Number(input.version);
  if (!Number.isFinite(version) || version < 0) throw new WakeConfigError('version must be a non-negative number');
  const nodeId = str(input.nodeId).trim();
  if (!SERVICE_ID_RE.test(nodeId)) throw new WakeConfigError('nodeId is invalid');
  const panelCallbackUrl = str(input.panelCallbackUrl).trim();
  if (!validPanelCallbackUrl(panelCallbackUrl)) {
    throw new WakeConfigError('panelCallbackUrl must be https (or http on loopback)');
  }
  const listenPort = input.listenPort === undefined ? WAKE_DEFAULT_LISTEN_PORT : validWakePort(input.listenPort);
  if (!listenPort) throw new WakeConfigError('listenPort is invalid');
  if (!Array.isArray(input.services)) throw new WakeConfigError('services must be an array');
  const services: WakeServiceConfig[] = [];
  const rejected: WakeRejectedService[] = [];
  /* Round5: one service legitimately owns TWO hostnames (legacy
     service hostname + claimed free-subdomain fqdn; panel pushes both
     and docs promise both route). Rejecting the second entry as a
     duplicate serviceId left whichever hostname sorted later dead on
     the node and made every push report a rejection. Allow repeats
     only when every routing-relevant field is identical; conflicting
     duplicates still reject (never guess a tenant/backend). */
  const seenService = new Map<string, string>();
  const seenRoute = new Set<string>();
  for (const item of input.services) {
    const svc = record(item);
    const serviceId = str(svc.serviceId).trim();
    const reject = (reason: string) => {
      // Cap the report too: a pathological snapshot cannot make the
      // agent echo an unbounded rejection list back to the panel.
      if (rejected.length < WAKE_MAX_SERVICES) {
        rejected.push({ serviceId: serviceId.slice(0, 128) || '(missing)', reason });
      }
    };
    if (services.length >= WAKE_MAX_SERVICES) {
      reject(`over the ${WAKE_MAX_SERVICES}-service cap for one node`);
      continue;
    }
    if (!SERVICE_ID_RE.test(serviceId)) { reject(`invalid serviceId: ${serviceId.slice(0, 40)}`); continue; }
    const priorFingerprint = seenService.get(serviceId);
    const hostname = str(svc.hostname).trim().toLowerCase().replace(/\.$/, '');
    if (!hostname || hostname.length > 253 || hostname.includes('..') || !HOSTNAME_RE.test(hostname)) {
      reject(`invalid hostname for ${serviceId}`);
      continue;
    }
    const svcListenPort = svc.listenPort === undefined || svc.listenPort === null
      ? undefined
      : validWakePort(svc.listenPort) ?? undefined;
    if (svc.listenPort !== undefined && svc.listenPort !== null && !svcListenPort) {
      reject(`invalid listenPort for ${serviceId}`);
      continue;
    }
    const routeKey = `${svcListenPort ?? listenPort}:${hostname}`;
    if (seenRoute.has(routeKey)) { reject(`duplicate hostname route: ${hostname}`); continue; }
    const backendHost = str(svc.backendHost, '127.0.0.1').trim();
    if (!isLocalBackendHost(backendHost)) {
      reject(`backendHost for ${serviceId} must be loopback/private`);
      continue;
    }
    const backendPort = svc.backendPort === null || svc.backendPort === undefined
      ? null
      : validWakePort(svc.backendPort);
    if (svc.backendPort !== null && svc.backendPort !== undefined && !backendPort) {
      reject(`invalid backendPort for ${serviceId}`);
      continue;
    }
    const state = str(svc.state);
    if (state !== 'awake' && state !== 'sleeping' && state !== 'unavailable') {
      reject(`invalid state for ${serviceId}`);
      continue;
    }
    const fingerprint = JSON.stringify([
      str(svc.backendHost, '127.0.0.1').trim(),
      svc.backendPort ?? null, state,
      str(svc.productName, 'Micahost').slice(0, 128),
      str(svc.motd).slice(0, 512),
      Number(svc.maxPlayers ?? 20),
      str(svc.versionName, 'Micahost · tự ngủ').slice(0, 64),
    ]);
    if (priorFingerprint !== undefined && priorFingerprint !== fingerprint) {
      reject(`duplicate serviceId with conflicting route fields: ${serviceId}`);
      continue;
    }
    // Claim id/route only once the entry is known valid, so a broken
    // first claimant cannot block a later valid entry for the route.
    seenService.set(serviceId, fingerprint);
    seenRoute.add(routeKey);
    const maxPlayersRaw = Number(svc.maxPlayers ?? 20);
    services.push({
      serviceId,
      hostname,
      productName: str(svc.productName, 'Micahost').slice(0, 128),
      motd: str(svc.motd).slice(0, 512),
      backendHost,
      backendPort,
      state,
      maxPlayers: Number.isInteger(maxPlayersRaw) && maxPlayersRaw >= 1 && maxPlayersRaw <= 10_000
        ? maxPlayersRaw : 20,
      versionName: str(svc.versionName, 'Micahost · tự ngủ').slice(0, 64),
      ...(svcListenPort ? { listenPort: svcListenPort } : {}),
    });
  }
  return {
    config: { version, nodeId, panelCallbackUrl, listenPort, services },
    rejected,
  };
}

/** Config only (persisted-config restore, tests). Per-service rejects
 *  are dropped; snapshot-level malformation still throws. */
export function normalizeWakeConfig(raw: unknown): WakeConfig {
  return normalizeWakeConfigWithReport(raw).config;
}

/* ------------------------------------------------------------------ */
/* Signed agent -> panel wake callback                                 */
/* ------------------------------------------------------------------ */

/**
 * Signing scheme (panel verifier: server/shop/wake-node.ts — keep in sync):
 *   key       = SHA256("mica-wake-callback-v1\0" + agentToken)
 *   canonical = "mica-wake-v1\n<timestampMs>\n<nonce>\n<sha256hex(body)>"
 *   signature = hex(HMAC-SHA256(key, canonical))
 * Headers: x-mica-node-id, x-mica-timestamp, x-mica-nonce,
 * x-mica-signature. The panel additionally enforces a ±120s timestamp
 * window and a per-node nonce replay cache, and checks the service
 * actually belongs to the signing node.
 */
export function signWakeCallback(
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

export function buildWakeCallbackRequest(opts: {
  agentToken: string;
  nodeId: string;
  serviceId: string;
  playerIp: string;
  hostname: string;
  now?: number;
  nonce?: string;
}): { body: string; headers: Record<string, string> } {
  const timestampMs = opts.now ?? Date.now();
  const nonce = opts.nonce ?? randomBytes(16).toString('hex');
  const body = JSON.stringify({
    v: 1,
    nodeId: opts.nodeId,
    serviceId: opts.serviceId,
    playerIp: opts.playerIp.slice(0, 64),
    hostname: opts.hostname.slice(0, 253),
    requestedAt: timestampMs,
  });
  return {
    body,
    headers: {
      'content-type': 'application/json',
      'x-mica-node-id': opts.nodeId,
      'x-mica-timestamp': String(timestampMs),
      'x-mica-nonce': nonce,
      'x-mica-signature': signWakeCallback(opts.agentToken, body, timestampMs, nonce),
    },
  };
}

const CALLBACK_RESPONSE_CAP = 16 * 1024;

/**
 * WakeRequester that asks the panel. Throws on transport/protocol
 * failure (caller kicks fail-closed); returns the panel's decision
 * otherwise, including explicit denials (409) and rate limits (429).
 */
export function createPanelWakeRequester(opts: {
  agentToken: string;
  getConfig: () => WakeConfig | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): WakeRequester {
  const fetchImpl = opts.fetchImpl ?? fetch;
  return async (service, ctx) => {
    const config = opts.getConfig();
    if (!config) throw new Error('no wake config from panel yet');
    const { body, headers } = buildWakeCallbackRequest({
      agentToken: opts.agentToken,
      nodeId: config.nodeId,
      serviceId: service.serviceId,
      playerIp: ctx.playerIp,
      hostname: ctx.hostname,
    });
    const res = await fetchImpl(config.panelCallbackUrl, {
      method: 'POST',
      headers,
      body,
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(opts.timeoutMs ?? WAKE_CALLBACK_TIMEOUT_MS),
    });
    // Cap the response: a broken/compromised panel endpoint must not be
    // able to stream unbounded bytes into the agent.
    let text = '';
    if (res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let total = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > CALLBACK_RESPONSE_CAP) {
          await reader.cancel().catch(() => {});
          throw new Error('panel wake response too large');
        }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    }
    let parsed: Record<string, unknown> = {};
    try { parsed = record(JSON.parse(text)); } catch { /* handled below */ }
    if (typeof parsed.accepted === 'boolean') {
      return {
        accepted: parsed.accepted,
        reason: typeof parsed.reason === 'string' ? parsed.reason.slice(0, 300) : null,
      };
    }
    if (res.status === 429) {
      return { accepted: false, reason: 'Server đang được đánh thức quá nhiều lần. Thử lại sau ít phút nhé.' };
    }
    throw new Error(`panel wake callback failed (${res.status})`);
  };
}

/* ------------------------------------------------------------------ */
/* Minecraft VarInt packet framing (mirror of panel proxy)             */
/* ------------------------------------------------------------------ */

export function encodeVarInt(value: number): Buffer {
  const bytes: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v) byte |= 0x80;
    bytes.push(byte);
  } while (v);
  return Buffer.from(bytes);
}

export function decodeVarInt(buf: Buffer, offset = 0): { value: number; bytes: number } | null {
  let value = 0;
  for (let i = 0; i < 5; i++) {
    if (offset + i >= buf.length) return null;
    const byte = buf[offset + i];
    value |= (byte & 0x7f) << (7 * i);
    if (!(byte & 0x80)) return { value, bytes: i + 1 };
  }
  throw new Error('VarInt too long');
}

export function encodePacket(id: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const body = Buffer.concat([encodeVarInt(id), payload]);
  return Buffer.concat([encodeVarInt(body.length), body]);
}

export function encodeMcString(text: string): Buffer {
  const utf8 = Buffer.from(text, 'utf8');
  return Buffer.concat([encodeVarInt(utf8.length), utf8]);
}

export interface WakeHandshake {
  protocolVersion: number;
  address: string;
  port: number;
  nextState: number;
  packetBytes: number;
}

export function parseWakeHandshake(buf: Buffer): WakeHandshake | null {
  const len = decodeVarInt(buf, 0);
  if (!len) return null;
  if (len.value < 1 || len.value > 65_535) throw new Error('invalid handshake length');
  if (buf.length < len.bytes + len.value) return null;
  let offset = len.bytes;
  const id = decodeVarInt(buf, offset);
  if (!id || id.value !== 0x00) throw new Error('first packet is not a handshake');
  offset += id.bytes;
  const protocol = decodeVarInt(buf, offset);
  if (!protocol) throw new Error('truncated handshake');
  offset += protocol.bytes;
  const addrLen = decodeVarInt(buf, offset);
  if (!addrLen || addrLen.value < 0 || addrLen.value > 1024) throw new Error('invalid address');
  offset += addrLen.bytes;
  if (offset + addrLen.value + 2 > len.bytes + len.value) throw new Error('truncated handshake');
  const address = buf.subarray(offset, offset + addrLen.value).toString('utf8').split('\0')[0];
  offset += addrLen.value;
  const port = buf.readUInt16BE(offset);
  offset += 2;
  const nextState = decodeVarInt(buf, offset);
  if (!nextState) throw new Error('truncated handshake');
  return {
    protocolVersion: protocol.value,
    address,
    port,
    nextState: nextState.value,
    packetBytes: len.bytes + len.value,
  };
}

export function parseWakePacket(buf: Buffer): { id: number; payload: Buffer; packetBytes: number } | null {
  const len = decodeVarInt(buf, 0);
  if (!len) return null;
  if (len.value < 1 || len.value > 2_097_151) throw new Error('invalid packet length');
  if (buf.length < len.bytes + len.value) return null;
  const id = decodeVarInt(buf, len.bytes);
  if (!id) throw new Error('truncated packet');
  return {
    id: id.value,
    payload: buf.subarray(len.bytes + id.bytes, len.bytes + len.value),
    packetBytes: len.bytes + len.value,
  };
}

export function buildWakeStatusPacket(opts: {
  motd: string;
  protocolVersion: number;
  versionName: string;
  maxPlayers: number;
}): Buffer {
  const json = JSON.stringify({
    version: { name: opts.versionName, protocol: opts.protocolVersion },
    players: { max: opts.maxPlayers, online: 0, sample: [] },
    description: { text: opts.motd },
  });
  return encodePacket(0x00, encodeMcString(json));
}

export function buildWakePongPacket(payload: Buffer): Buffer {
  return encodePacket(0x01, payload.subarray(0, 8));
}

export function buildWakeDisconnectPacket(reason: string): Buffer {
  return encodePacket(0x00, encodeMcString(JSON.stringify({ text: reason })));
}

/** Normalize a handshake address for routing: lowercase, strip trailing
 *  dot and an explicit :port suffix some clients include. */
export function normalizeHandshakeHost(address: string): string {
  let host = address.trim().toLowerCase().replace(/\.$/, '');
  const portSuffix = /:(\d{1,5})$/.exec(host);
  if (portSuffix && !host.startsWith('[')) host = host.slice(0, -portSuffix[0].length);
  return host.replace(/\.$/, '');
}

/* ------------------------------------------------------------------ */
/* Proxy manager: listeners reconciled from panel config snapshots     */
/* ------------------------------------------------------------------ */

export interface WakeProxyManagerOptions {
  requestWake: WakeRequester;
  listenHost?: string;
  holdTimeoutMs?: number;
  pollMs?: number;
  handshakeTimeoutMs?: number;
  maxConnections?: number;
  maxPerIp?: number;
  maxHeldPerService?: number;
  maxHoldBytes?: number;
  /** Reuse an accepted decision for concurrent/nearby logins. */
  acceptedCooldownMs?: number;
  /** Reuse a denial briefly so login floods cannot hammer the panel. */
  deniedCooldownMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

export interface WakeListenerStatus {
  port: number;
  services: number;
  error: string | null;
}

export interface WakeProxyStatus {
  enabled: boolean;
  configVersion: number | null;
  configAgeMs: number | null;
  nodeId: string | null;
  listeners: WakeListenerStatus[];
  services: number;
  sleeping: number;
  activeConnections: number;
  heldLogins: number;
  wakeRequests: number;
  wakeAccepted: number;
  wakeDenied: number;
  wakeErrors: number;
  lastWakeAt: number | null;
  lastError: string | null;
}

interface ListenerEntry {
  server: Server;
  error: string | null;
}

const KICK_PANEL_UNREACHABLE =
  'Server đang ngủ nhưng chưa liên lạc được với hệ thống Micahost để đánh thức. Thử lại sau ít phút hoặc liên hệ chủ server.';
const KICK_UNAVAILABLE = 'Server hiện không khả dụng. Thử lại sau hoặc liên hệ chủ server.';
const KICK_WAKING = 'Server đang thức dậy, chờ vài giây rồi vào lại nhé.';
const KICK_DENIED_DEFAULT =
  'Server đang ngủ và chưa đánh thức được. Thử lại sau ít phút hoặc liên hệ chủ server.';

/** Geometric-growth byte accumulator for pre-splice buffering.
 *  Buffer.concat([buf, chunk]) per TCP segment is quadratic: a client
 *  dribbling 1-byte segments up to the 64KiB handshake/hold cap forces
 *  ~2GiB of copying (~280ms CPU measured) per connection, so a few MB
 *  of attacker traffic saturates a core. Doubling capacity makes
 *  appends amortized O(1); memory stays within 2x the cap. */
export class WakeByteAccumulator {
  private buf = Buffer.alloc(0);
  private len = 0;
  constructor(private readonly cap: number) {}
  get length(): number { return this.len; }
  /** Append; false (nothing appended) when the cap would be exceeded. */
  push(chunk: Buffer): boolean {
    if (this.len + chunk.length > this.cap) return false;
    if (this.len + chunk.length > this.buf.length) {
      let next = Math.max(1024, this.buf.length * 2);
      while (next < this.len + chunk.length) next *= 2;
      const grown = Buffer.alloc(Math.min(next, Math.max(this.cap, 1024)));
      this.buf.copy(grown, 0, 0, this.len);
      this.buf = grown;
    }
    chunk.copy(this.buf, this.len);
    this.len += chunk.length;
    return true;
  }
  view(): Buffer { return this.buf.subarray(0, this.len); }
  consume(n: number): void {
    if (n <= 0) return;
    this.buf.copyWithin(0, n, this.len);
    this.len = Math.max(0, this.len - n);
  }
}

function splice(client: Socket, backend: Socket, initial: Buffer) {
  if (initial.length) backend.write(initial);
  client.pipe(backend);
  backend.pipe(client);
  const destroyBoth = () => { client.destroy(); backend.destroy(); };
  client.on('error', destroyBoth);
  backend.on('error', destroyBoth);
  client.on('close', () => backend.destroy());
  backend.on('close', () => client.destroy());
}

function tryConnect(host: string, port: number, timeoutMs: number): Promise<Socket | null> {
  return new Promise((resolve) => {
    const socket = connect(port, host);
    const timer = setTimeout(() => { socket.destroy(); resolve(null); }, timeoutMs);
    socket.once('connect', () => { clearTimeout(timer); resolve(socket); });
    socket.once('error', () => { clearTimeout(timer); resolve(null); });
  });
}

/** Key-order-insensitive JSON for same-version snapshot comparison. */
function canonicalConfigJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalConfigJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalConfigJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export class WakeProxyManager {
  private readonly opts: Required<Omit<WakeProxyManagerOptions, 'log'>> & Pick<WakeProxyManagerOptions, 'log'>;
  private config: WakeConfig | null = null;
  private configAppliedAt = 0;
  private listeners = new Map<number, ListenerEntry>();
  private perIp = new Map<string, number>();
  private heldByService = new Map<string, number>();
  private active = 0;
  private wakeInFlight = new Map<string, Promise<WakeDecision>>();
  private wakeCache = new Map<string, { decision: WakeDecision; until: number }>();
  private stats = {
    wakeRequests: 0, wakeAccepted: 0, wakeDenied: 0, wakeErrors: 0,
    lastWakeAt: null as number | null, lastError: null as string | null,
  };

  constructor(options: WakeProxyManagerOptions) {
    this.opts = {
      listenHost: '0.0.0.0',
      holdTimeoutMs: WAKE_HOLD_MS,
      pollMs: 500,
      handshakeTimeoutMs: 10_000,
      maxConnections: 512,
      maxPerIp: 32,
      maxHeldPerService: 64,
      maxHoldBytes: WAKE_MAX_HOLD_BYTES,
      acceptedCooldownMs: 30_000,
      deniedCooldownMs: 10_000,
      now: Date.now,
      ...options,
    };
  }

  currentConfig(): WakeConfig | null {
    return this.config;
  }

  /** Apply a validated snapshot. Stale versions are ignored (a delayed
   *  retry must not resurrect a removed service), and a same-version
   *  snapshot with different content is rejected too (bughunt6 L8: the
   *  version is monotonic, so equal-but-different can only be a replay
   *  or a panel clock collision). An identical same-version re-push is
   *  accepted so listener retries below still run. Listener bind
   *  failures are reported in status, never thrown into the agent's
   *  HTTP path, and errored listeners are retried on every apply
   *  (bughunt6 M3: a port briefly held during rollout must heal on the
   *  next 60s push, not stay dead until agent restart). */
  async applyConfig(config: WakeConfig): Promise<{ applied: boolean; reason?: string; status: WakeProxyStatus }> {
    if (this.config && config.version < this.config.version) {
      return { applied: false, reason: 'stale version', status: this.status() };
    }
    if (this.config && config.version === this.config.version
      && canonicalConfigJson(config) !== canonicalConfigJson(this.config)) {
      return { applied: false, reason: 'stale version (same version, different content)', status: this.status() };
    }
    this.config = config;
    this.configAppliedAt = this.opts.now();
    // A fresh snapshot supersedes cached decisions for services whose
    // state the panel just re-asserted (e.g. wallet topped up -> denial
    // must not stick; service now awake -> no wake needed at all).
    for (const svc of config.services) {
      if (svc.state !== 'sleeping') this.wakeCache.delete(svc.serviceId);
    }
    const wantedPorts = new Set(config.services.map((s) => s.listenPort ?? config.listenPort));
    // Open new listeners first so a port move never drops the service.
    // Errored entries are closed and re-bound (M3 retry).
    for (const port of wantedPorts) {
      const existing = this.listeners.get(port);
      if (!existing || existing.error) {
        if (existing) {
          this.listeners.delete(port);
          try { existing.server.close(); } catch { /* never listened */ }
        }
        await this.openListener(port);
      }
    }
    for (const [port, entry] of [...this.listeners]) {
      if (!wantedPorts.has(port)) {
        this.listeners.delete(port);
        entry.server.close();
      }
    }
    return { applied: true, status: this.status() };
  }

  private openListener(port: number): Promise<void> {
    return new Promise((resolve) => {
      const server = createServer((client) => this.onConnection(client, port));
      const entry: ListenerEntry = { server, error: null };
      this.listeners.set(port, entry);
      server.once('error', (error) => {
        entry.error = error instanceof Error ? error.message : String(error);
        this.stats.lastError = `wake listener :${port}: ${entry.error}`;
        this.opts.log?.(this.stats.lastError);
        resolve();
      });
      server.listen(port, this.opts.listenHost, () => {
        entry.error = null;
        this.opts.log?.(`wake proxy listening on ${this.opts.listenHost}:${port}`);
        resolve();
      });
    });
  }

  async close(): Promise<void> {
    const entries = [...this.listeners.values()];
    this.listeners.clear();
    await Promise.all(entries.map((entry) => new Promise<void>((done) => {
      entry.server.close(() => done());
      // Held/idle sockets would otherwise keep close() pending forever.
      setTimeout(done, 250).unref?.();
    })));
  }

  status(): WakeProxyStatus {
    const services = this.config?.services ?? [];
    return {
      enabled: true,
      configVersion: this.config?.version ?? null,
      configAgeMs: this.config ? Math.max(0, this.opts.now() - this.configAppliedAt) : null,
      nodeId: this.config?.nodeId ?? null,
      listeners: [...this.listeners.entries()].map(([port, entry]) => ({
        port,
        services: services.filter((s) => (s.listenPort ?? this.config!.listenPort) === port).length,
        error: entry.error,
      })).sort((a, b) => a.port - b.port),
      services: services.length,
      sleeping: services.filter((s) => s.state === 'sleeping').length,
      activeConnections: this.active,
      heldLogins: [...this.heldByService.values()].reduce((a, b) => a + b, 0),
      ...this.stats,
    };
  }

  /** Live entry lookup so state/port pushes take effect mid-hold. */
  private liveService(serviceId: string): WakeServiceConfig | null {
    return this.config?.services.find((s) => s.serviceId === serviceId) ?? null;
  }

  private route(port: number, address: string): WakeServiceConfig | null {
    if (!this.config) return null;
    const entries = this.config.services.filter(
      (s) => (s.listenPort ?? this.config!.listenPort) === port,
    );
    if (!entries.length) return null;
    // Sole entry on a dedicated port: IP:port joins need no hostname.
    if (entries.length === 1 && entries[0].listenPort) return entries[0];
    const host = normalizeHandshakeHost(address);
    return entries.find((s) => s.hostname === host) ?? null;
  }

  /** Dedupe concurrent logins into ONE panel callback; cache the outcome
   *  briefly (accepted longer than denied). Errors are never cached and
   *  never converted into an acceptance — fail closed. */
  private requestWakeDeduped(
    service: WakeServiceConfig,
    ctx: { playerIp: string; hostname: string },
  ): Promise<WakeDecision> {
    const now = this.opts.now();
    const cached = this.wakeCache.get(service.serviceId);
    if (cached && cached.until > now) return Promise.resolve(cached.decision);
    const inFlight = this.wakeInFlight.get(service.serviceId);
    if (inFlight) return inFlight;
    this.stats.wakeRequests++;
    this.stats.lastWakeAt = now;
    const promise = (async (): Promise<WakeDecision> => {
      try {
        const decision = await this.opts.requestWake(service, ctx);
        if (decision.accepted) this.stats.wakeAccepted++;
        else this.stats.wakeDenied++;
        this.wakeCache.set(service.serviceId, {
          decision,
          until: this.opts.now() + (decision.accepted
            ? this.opts.acceptedCooldownMs
            : this.opts.deniedCooldownMs),
        });
        return decision;
      } catch (error) {
        this.stats.wakeErrors++;
        this.stats.lastError = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        this.wakeInFlight.delete(service.serviceId);
      }
    })();
    this.wakeInFlight.set(service.serviceId, promise);
    return promise;
  }

  private onConnection(client: Socket, port: number) {
    // H12 parity: global + per-IP concurrent connection caps.
    const ip = client.remoteAddress ?? 'unknown';
    const ipCount = (this.perIp.get(ip) ?? 0) + 1;
    if (this.active >= this.opts.maxConnections || ipCount > this.opts.maxPerIp) {
      client.destroy();
      return;
    }
    this.active++;
    this.perIp.set(ip, ipCount);
    client.once('close', () => {
      this.active--;
      const n = (this.perIp.get(ip) ?? 1) - 1;
      if (n <= 0) this.perIp.delete(ip); else this.perIp.set(ip, n);
    });
    void this.handleConnection(client, port, ip).catch(() => client.destroy());
  }

  private async handleConnection(client: Socket, port: number, playerIp: string) {
    client.setNoDelay(true);
    const buffer = new WakeByteAccumulator(Math.max(65_536, this.opts.maxHoldBytes));
    const hs = await new Promise<WakeHandshake | null>((resolve) => {
      const timer = setTimeout(() => resolve(null), this.opts.handshakeTimeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        client.off('data', onData);
        client.off('close', onClose);
        client.off('error', onClose);
      };
      const onData = (chunk: Buffer) => {
        if (!buffer.push(chunk)) { cleanup(); resolve(null); return; }
        try {
          const parsed = parseWakeHandshake(buffer.view());
          if (parsed) { cleanup(); resolve(parsed); }
        } catch { cleanup(); resolve(null); }
      };
      const onClose = () => { cleanup(); resolve(null); };
      client.on('data', onData);
      client.on('close', onClose);
      client.on('error', onClose);
    });
    if (!hs || client.destroyed) { client.destroy(); return; }

    const service = this.route(port, hs.address);
    if (!service) { client.destroy(); return; }

    if (hs.nextState === 1) {
      await this.handleStatus(client, service, hs, buffer);
      return;
    }
    if (hs.nextState !== 2) { client.destroy(); return; }
    await this.handleLogin(client, service, hs, playerIp, buffer);
  }

  private async handleStatus(
    client: Socket,
    service: WakeServiceConfig,
    hs: WakeHandshake,
    initial: WakeByteAccumulator,
  ) {
    // Awake servers answer themselves (real player count); sleeping and
    // unavailable ones are answered locally so pings never wake, bill,
    // or leak a suspended/expired backend that is still up (M5). Panel
    // unreachable changes nothing here: MOTD comes from the last config.
    if (service.state === 'awake' && service.backendPort) {
      const backend = await tryConnect(service.backendHost, service.backendPort, 3_000);
      if (backend) { splice(client, backend, initial.view()); return; }
    }
    initial.consume(hs.packetBytes);
    const rest = initial;
    const deadline = Date.now() + this.opts.handshakeTimeoutMs;
    const waitPacket = (): Promise<{ id: number; payload: Buffer; packetBytes: number } | null> =>
      new Promise((resolve) => {
        const check = () => {
          try {
            const packet = parseWakePacket(rest.view());
            // Copy payload before consume() shifts the shared buffer.
            if (packet) { const copy = { ...packet, payload: Buffer.from(packet.payload) }; rest.consume(packet.packetBytes); resolve(copy); return true; }
          } catch { resolve(null); return true; }
          return false;
        };
        if (check()) return;
        const timer = setTimeout(() => { cleanup(); resolve(null); }, Math.max(0, deadline - Date.now()));
        const onData = (chunk: Buffer) => {
          if (rest.length + chunk.length > WAKE_MAX_HOLD_BYTES || !rest.push(chunk)) { cleanup(); client.destroy(); resolve(null); return; }
          if (check()) cleanup();
        };
        const onClose = () => { cleanup(); resolve(null); };
        const cleanup = () => {
          clearTimeout(timer);
          client.off('data', onData);
          client.off('close', onClose);
          client.off('error', onClose);
        };
        client.on('data', onData);
        client.on('close', onClose);
        client.on('error', onClose);
      });
    const request = await waitPacket();
    if (!request || request.id !== 0x00 || client.destroyed) { client.destroy(); return; }
    client.write(buildWakeStatusPacket({
      motd: service.motd || `§e${service.productName} đang ngủ\n§7Vào game để đánh thức (chờ vài giây)`,
      protocolVersion: hs.protocolVersion,
      versionName: service.versionName,
      maxPlayers: service.maxPlayers,
    }));
    const ping = await waitPacket();
    if (ping && ping.id === 0x01 && !client.destroyed) client.write(buildWakePongPacket(ping.payload));
    client.end();
  }

  private async handleLogin(
    client: Socket,
    service: WakeServiceConfig,
    hs: WakeHandshake,
    playerIp: string,
    buffer: WakeByteAccumulator,
  ) {
    const held = (this.heldByService.get(service.serviceId) ?? 0) + 1;
    if (held > this.opts.maxHeldPerService) { client.destroy(); return; }
    this.heldByService.set(service.serviceId, held);
    // Bughunt19: the held cap is for the wake/hold phase only. Counting
    // spliced players until disconnect capped the server at
    // maxHeldPerService concurrent players regardless of maxPlayers.
    let released = false;
    const releaseHeld = () => {
      if (released) return;
      released = true;
      const n = (this.heldByService.get(service.serviceId) ?? 1) - 1;
      if (n <= 0) this.heldByService.delete(service.serviceId);
      else this.heldByService.set(service.serviceId, n);
    };
    client.once('close', releaseHeld);

    // Buffer login bytes while holding; never unbounded (H12).
    const onHoldData = (chunk: Buffer) => {
      if (buffer.length + chunk.length > this.opts.maxHoldBytes || !buffer.push(chunk)) client.destroy();
    };
    client.on('data', onHoldData);
    const kick = (reason: string) => {
      client.off('data', onHoldData);
      if (!client.destroyed) client.end(buildWakeDisconnectPacket(reason));
    };

    if (service.state === 'unavailable') {
      // M5: the panel only pushes sleep-enabled services, so
      // 'unavailable' means suspended/expired/failed — never splice,
      // even if the container is still accepting TCP (failed stop,
      // suspend race, manual docker start). The panel guard is
      // authoritative; enforcement must not rest on the stop having
      // succeeded. Kick always.
      kick(KICK_UNAVAILABLE);
      return;
    }

    if (service.state === 'sleeping') {
      let decision: WakeDecision;
      try {
        decision = await this.requestWakeDeduped(service, {
          playerIp,
          hostname: normalizeHandshakeHost(hs.address),
        });
      } catch {
        // Fail closed: panel unreachable/unauthorized = no wake, ever.
        kick(KICK_PANEL_UNREACHABLE);
        return;
      }
      if (!decision.accepted) {
        kick(decision.reason ?? KICK_DENIED_DEFAULT);
        return;
      }
    }

    // Accepted (or already awake): poll the backend until it accepts TCP.
    // Re-read the live entry each round — a config push during the hold
    // may carry the refreshed backend port / state, and a removed
    // service must not be spliced to a stale port (M13).
    const deadline = Date.now() + this.opts.holdTimeoutMs;
    let backend: Socket | null = null;
    let becameUnavailable = false;
    while (!client.destroyed && Date.now() < deadline) {
      const live = this.liveService(service.serviceId);
      // Removed or newly suspended/expired mid-hold: never splice (M5).
      if (!live || live.state === 'unavailable') {
        becameUnavailable = live?.state === 'unavailable';
        break;
      }
      if (live.backendPort) {
        backend = await tryConnect(live.backendHost, live.backendPort, 2_000);
        if (backend) break;
      }
      await new Promise((r) => setTimeout(r, this.opts.pollMs));
    }
    client.off('data', onHoldData);
    if (!backend) {
      kick(becameUnavailable ? KICK_UNAVAILABLE : KICK_WAKING);
      return;
    }
    releaseHeld();
    splice(client, backend, buffer.view());
  }
}
