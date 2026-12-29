import { createServer, connect, type Server, type Socket } from 'node:net';
import { database } from '../accounts';
import { inspectContainerCore } from '../mica-agent';
import { getInfraNodeWithToken, primaryContainerPortForService, syncPublishedHostPort } from '../shop';
import { getSleepStatus, requestWakeOnJoin, sleepingMotd } from './sleep';
import { ensureSubdomainSchema } from './subdomain';

/**
 * Wake-on-join TCP proxy (lazymc pattern, auto-sleep round 2).
 *
 * Sits on the public Minecraft port in front of sleeping containers:
 *   - Status ping (server list) while sleeping: answered locally with a
 *     "đang ngủ, vào game để đánh thức" MOTD, 0 players — the container
 *     stays stopped and no play time is billed for pings.
 *   - Login while sleeping: the connection is held (default up to 25s,
 *     inside the client's connect timeout) while requestWakeOnJoin starts
 *     the container; once the backend accepts TCP, the buffered handshake +
 *     login bytes are replayed and the sockets are spliced. The player
 *     joins without reconnecting.
 *   - Already awake: handshake is parsed only to route, then spliced.
 *   - Suspended/expired/empty-wallet/cap: requestWakeOnJoin refuses and the
 *     player gets a login disconnect packet with the reason — the proxy
 *     never bypasses billing guards.
 *
 * Routing is by the handshake server-address (hostname), resolved through
 * an injectable resolver. The default resolver maps services.hostname and
 * claimed free-subdomain fqdns (game_subdomains) to
 * the Docker container's published host port. The proxy is opt-in via
 * MICAHOST_WAKE_PROXY_PORT (see startWakeProxyFromEnv) because in
 * production it belongs on the node next to Mica Agent, one public port
 * per service or hostname-routed behind SRV records.
 *
 * Protocol scope: Java edition handshake/status/login framing (VarInt
 * packets, protocol >= 1.7). Bedrock (UDP/RakNet) is out of scope.
 */

export interface WakeTarget {
  serviceId: string;
  productName: string;
  backendHost: string;
  /** Null = unknown; never guessed (M13). */
  backendPort: number | null;
}

export interface WakeProxyOptions {
  port: number;
  host?: string;
  resolve: (address: string, port: number) => Promise<WakeTarget | null> | WakeTarget | null;
  /** 'awake' splices; 'sleeping' goes through wake(); 'unavailable'
   *  (sleep-disabled) splices if the backend is up; 'blocked'
   *  (suspended/expired, bughunt6 M5) kicks and never splices. */
  getState: (serviceId: string) => Promise<'awake' | 'sleeping' | 'unavailable' | 'blocked'> | 'awake' | 'sleeping' | 'unavailable' | 'blocked';
  wake: (serviceId: string) => Promise<{ accepted: boolean; reason: string | null }>;
  motd?: (target: WakeTarget) => string;
  maxPlayers?: number;
  versionName?: string;
  holdTimeoutMs?: number;
  pollMs?: number;
  handshakeTimeoutMs?: number;
  /** H12 connection limits. */
  maxConnections?: number;
  maxPerIp?: number;
  maxHeldPerService?: number;
  maxHoldBytes?: number;
}

export const WAKE_PROXY_DEFAULT_HOLD_MS = 25_000;
export const WAKE_PROXY_MAX_HOLD_BYTES = 64 * 1024;

/* ------------------------------------------------------------------ */
/* Minecraft VarInt packet framing                                     */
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

/** Returns { value, bytes } or null when the buffer is incomplete. */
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

export interface Handshake {
  protocolVersion: number;
  address: string;
  port: number;
  nextState: number; // 1 = status, 2 = login
  /** Bytes of the handshake packet inside the buffer. */
  packetBytes: number;
}

/** Parse the first packet as a handshake. Null = need more bytes. */
export function parseHandshake(buf: Buffer): Handshake | null {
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
  // Forge clients append "\0FML\0..." markers to the address; strip them.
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

/** Parse one framed packet from the front of buf. Null = incomplete. */
export function parsePacket(buf: Buffer): { id: number; payload: Buffer; packetBytes: number } | null {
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

export function buildStatusResponsePacket(opts: {
  motd: string;
  protocolVersion: number;
  versionName?: string;
  maxPlayers?: number;
}): Buffer {
  const json = JSON.stringify({
    version: { name: opts.versionName ?? 'Micahost · tự ngủ', protocol: opts.protocolVersion },
    players: { max: opts.maxPlayers ?? 20, online: 0, sample: [] },
    description: { text: opts.motd },
  });
  return encodePacket(0x00, encodeMcString(json));
}

export function buildPongPacket(payload: Buffer): Buffer {
  return encodePacket(0x01, payload.subarray(0, 8));
}

export function buildLoginDisconnectPacket(reason: string): Buffer {
  return encodePacket(0x00, encodeMcString(JSON.stringify({ text: reason })));
}

/* ------------------------------------------------------------------ */
/* Proxy server                                                        */
/* ------------------------------------------------------------------ */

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

async function handleConnection(client: Socket, opts: Required<Omit<WakeProxyOptions, 'host' | 'motd'>> & Pick<WakeProxyOptions, 'motd'> & { heldByService: Map<string, number> }) {
  client.setNoDelay(true);
  const buffer = new WakeByteAccumulator(Math.max(65_536, opts.maxHoldBytes));
  let handshake: Handshake | null = null;

  const readHandshake = (): Promise<Handshake | null> => new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), opts.handshakeTimeoutMs);
    const onData = (chunk: Buffer) => {
      if (!buffer.push(chunk)) { cleanup(); resolve(null); return; }
      try {
        handshake = parseHandshake(buffer.view());
      } catch { cleanup(); resolve(null); return; }
      if (handshake) { cleanup(); resolve(handshake); }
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

  const hs = await readHandshake();
  if (!hs || client.destroyed) { client.destroy(); return; }

  let target: WakeTarget | null = null;
  try { target = await opts.resolve(hs.address, hs.port); } catch { target = null; }
  if (!target) { client.destroy(); return; }

  const state = await Promise.resolve(opts.getState(target.serviceId)).catch(() => 'blocked' as const);

  if (hs.nextState === 1) {
    // Status ping: awake (and sleep-disabled) servers answer themselves
    // (real player count); sleeping/blocked ones are answered locally so
    // pings never wake, bill, or leak a suspended backend (M5).
    if (state !== 'sleeping' && state !== 'blocked' && target.backendPort) {
      const backend = await tryConnect(target.backendHost, target.backendPort, 3_000);
      if (backend) {
        // Round5: state may have flipped to blocked/sleeping during
        // the connect; never splice a now-suspended backend (M5).
        const nowState = await Promise.resolve(opts.getState(target.serviceId)).catch(() => 'blocked' as const);
        if (nowState === 'blocked' || nowState === 'sleeping') backend.destroy();
        else { splice(client, backend, buffer.view()); return; }
      }
    }
    const motd = opts.motd ? opts.motd(target) : sleepingMotd(target.productName);
    buffer.consume(hs.packetBytes);
    const rest = buffer;
    const deadline = Date.now() + opts.handshakeTimeoutMs;
    const waitPacket = (): Promise<{ id: number; payload: Buffer; packetBytes: number } | null> =>
      new Promise((resolve) => {
        const check = () => {
          try {
            const packet = parsePacket(rest.view());
            // Copy payload before consume() shifts the shared buffer.
            if (packet) { const copy = { ...packet, payload: Buffer.from(packet.payload) }; rest.consume(packet.packetBytes); resolve(copy); return true; }
          } catch { resolve(null); return true; }
          return false;
        };
        if (check()) return;
        const timer = setTimeout(() => { cleanup(); resolve(null); }, Math.max(0, deadline - Date.now()));
        const onData = (chunk: Buffer) => {
          if (rest.length + chunk.length > WAKE_PROXY_MAX_HOLD_BYTES || !rest.push(chunk)) { cleanup(); client.destroy(); resolve(null); return; }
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
    client.write(buildStatusResponsePacket({
      motd, protocolVersion: hs.protocolVersion,
      versionName: opts.versionName, maxPlayers: opts.maxPlayers,
    }));
    const ping = await waitPacket();
    if (ping && ping.id === 0x01 && !client.destroyed) client.write(buildPongPacket(ping.payload));
    client.end();
    return;
  }

  if (hs.nextState !== 2) { client.destroy(); return; }
  const held = (opts.heldByService.get(target.serviceId) ?? 0) + 1;
  if (held > opts.maxHeldPerService) { client.destroy(); return; }
  opts.heldByService.set(target.serviceId, held);
  client.once('close', () => {
    const n = (opts.heldByService.get(target!.serviceId) ?? 1) - 1;
    if (n <= 0) opts.heldByService.delete(target!.serviceId);
    else opts.heldByService.set(target!.serviceId, n);
  });

  // Login: hold the connection while the container wakes, buffering any
  // further login bytes the client sends meanwhile.
  const onHoldData = (chunk: Buffer) => {
    // H12: never buffer unbounded login bytes while holding.
    if (buffer.length + chunk.length > opts.maxHoldBytes || !buffer.push(chunk)) client.destroy();
  };
  client.on('data', onHoldData);

  if (state === 'blocked') {
    // M5: suspended/expired — kick always, never splice, even if the
    // container still accepts TCP (failed stop / suspend race).
    client.off('data', onHoldData);
    if (!client.destroyed) {
      client.end(buildLoginDisconnectPacket('Server hiện không khả dụng. Thử lại sau hoặc liên hệ chủ server.'));
    }
    return;
  }

  if (state === 'unavailable') {
    // H12: sleep-disabled (or unknown) service whose backend is up must
    // be proxied, not disconnected.
    const backend = target.backendPort
      ? await tryConnect(target.backendHost, target.backendPort, 3_000)
      : null;
    client.off('data', onHoldData);
    if (backend && !client.destroyed) {
      const nowState = await Promise.resolve(opts.getState(target.serviceId)).catch(() => 'blocked' as const);
      if (nowState === 'blocked' || nowState === 'sleeping') backend.destroy();
      else { splice(client, backend, buffer.view()); return; }
    }
    if (!client.destroyed) {
      client.end(buildLoginDisconnectPacket('Server hiện không khả dụng. Thử lại sau hoặc liên hệ chủ server.'));
    }
    return;
  }

  if (state !== 'awake') {
    const result = await opts.wake(target.serviceId).catch(() => ({ accepted: false, reason: null }));
    if (!result.accepted) {
      client.off('data', onHoldData);
      if (!client.destroyed) {
        client.end(buildLoginDisconnectPacket(
          // Bughunt14: generic kick text — result.reason can carry the
          // owner's wallet/budget/suspension details.
          'Server đang ngủ và chưa đánh thức được. Thử lại sau ít phút hoặc liên hệ chủ server.'));
      }
      return;
    }
  }

  const deadline = Date.now() + opts.holdTimeoutMs;
  let backend: Socket | null = null;
  let becameBlocked = false;
  const initialServiceId = target.serviceId;
  const wasSleeping = state !== 'awake';
  /* getState/resolve are DB + container-inspect work in production;
     throttle both to ~2s per held login (the pre-splice final state
     check below stays unconditional). Unthrottled, 64 held logins
     polled the agent inspect endpoint ~128x/s for one service. */
  let lastStateCheckAt = 0;
  let lastResolveAt = 0;
  const reResolve = async () => {
    if (Date.now() - lastResolveAt < 2_000) return;
    lastResolveAt = Date.now();
    try {
      const fresh = await opts.resolve(hs.address, hs.port);
      if (fresh && fresh.serviceId === initialServiceId) target = fresh;
    } catch { /* keep previous target / retry after throttle */ }
  };
  while (!client.destroyed && Date.now() < deadline) {
    /* Round5: re-check state every round (agent parity). A service
       suspended/expired mid-hold must never be spliced when its
       backend comes up, and an awake service that fell asleep must
       not be joined around the wake/billing guard. A service that
       started sleeping and was wake-accepted may still report
       'sleeping' while its container boots. */
    if (Date.now() - lastStateCheckAt >= 2_000) {
      lastStateCheckAt = Date.now();
      const nowState = await Promise.resolve(opts.getState(initialServiceId)).catch(() => 'blocked' as const);
      if (nowState === 'blocked' || (!wasSleeping && nowState === 'sleeping')) {
        becameBlocked = nowState === 'blocked';
        break;
      }
    }
    // M13: never connect to a guessed port (another tenant may own it).
    // Re-resolve until the published host port is known. Round5: a
    // re-resolve that now names a DIFFERENT service (hostname
    // transferred/renamed mid-hold) is never adopted — that service
    // was never wake/billing-checked for this login.
    if (!target.backendPort) await reResolve();
    if (target.backendPort) {
      backend = await tryConnect(target.backendHost, target.backendPort, 2_000);
      if (backend) {
        const finalState = await Promise.resolve(opts.getState(initialServiceId)).catch(() => 'blocked' as const);
        if (finalState === 'blocked' || (!wasSleeping && finalState === 'sleeping')) {
          backend.destroy();
          backend = null;
          becameBlocked = finalState === 'blocked';
        }
        break;
      }
      await reResolve();
    }
    await new Promise((r) => setTimeout(r, opts.pollMs));
  }
  client.off('data', onHoldData);
  if (!backend) {
    if (!client.destroyed) {
      client.end(buildLoginDisconnectPacket(becameBlocked
        ? 'Server hiện không khả dụng. Thử lại sau hoặc liên hệ chủ server.'
        : 'Server đang thức dậy, chờ vài giây rồi vào lại nhé.'));
    }
    return;
  }
  splice(client, backend, buffer.view());
}

export function startWakeProxy(options: WakeProxyOptions): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  const opts = {
    maxPlayers: 20,
    versionName: 'Micahost · tự ngủ',
    holdTimeoutMs: WAKE_PROXY_DEFAULT_HOLD_MS,
    pollMs: 500,
    handshakeTimeoutMs: 10_000,
    maxConnections: 512,
    maxPerIp: 32,
    maxHeldPerService: 64,
    maxHoldBytes: WAKE_PROXY_MAX_HOLD_BYTES,
    ...options,
  };
  const heldByService = new Map<string, number>();
  const perIp = new Map<string, number>();
  let active = 0;
  const server = createServer((client) => {
    // H12: global + per-IP concurrent connection caps.
    const ip = client.remoteAddress ?? 'unknown';
    const ipCount = (perIp.get(ip) ?? 0) + 1;
    if (active >= opts.maxConnections || ipCount > opts.maxPerIp) {
      client.destroy();
      return;
    }
    active++;
    perIp.set(ip, ipCount);
    client.once('close', () => {
      active--;
      const n = (perIp.get(ip) ?? 1) - 1;
      if (n <= 0) perIp.delete(ip); else perIp.set(ip, n);
    });
    void handleConnection(client, { ...opts, heldByService }).catch(() => client.destroy());
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host ?? '0.0.0.0', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : options.port;
      resolve({
        server,
        port,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

/* ------------------------------------------------------------------ */
/* Default DB-backed resolver + env opt-in                             */
/* ------------------------------------------------------------------ */

const PLAIN_HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
function plainBackendHost(value: string | null | undefined): string | null {
  const host = (value ?? '').trim().replace(/\.$/, '');
  if (!host || host.includes('..') || !PLAIN_HOST_RE.test(host)) return null;
  return host;
}

let hostnameIndexReadyFor: ReturnType<typeof database> | null = null;
export function ensureHostnameIndex(db: ReturnType<typeof database>): void {
  if (hostnameIndexReadyFor === db) return;
  // Best-effort uniqueness for live services; existing duplicates keep the
  // resolver fail-closed (below) until an admin resolves them.
  try {
    db.run(`CREATE UNIQUE INDEX IF NOT EXISTS services_hostname_live_unique
      ON services(lower(hostname))
      WHERE hostname IS NOT NULL AND hostname <> '' AND status <> 'terminated'`);
  } catch { /* duplicates exist */ }
  try {
    const columns = db.query<{ name: string }, []>('PRAGMA table_info(services)').all().map((r) => r.name);
    if (!columns.includes('published_host_port')) {
      db.run('ALTER TABLE services ADD COLUMN published_host_port INTEGER');
    }
  } catch { /* migration in accounts.ts also adds it */ }
  // Đợt 17: only cache success — if duplicates blocked the unique
  // index, retry on a later call so resolving them actually heals.
  const index = db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'services_hostname_live_unique'",
  ).get();
  if (index) hostnameIndexReadyFor = db;
}

/** Normalize a handshake address for routing (mirror of the agent's
 *  normalizeHandshakeHost): lowercase, strip trailing dot and an
 *  explicit :port suffix some clients include. Round5: panel mode
 *  lacked the :port strip, so the same join routed on a node but
 *  failed closed on the panel proxy. */
export function normalizeWakeHostname(address: string): string {
  let host = address.trim().toLowerCase().replace(/\.$/, '');
  const portSuffix = /:(\d{1,5})$/.exec(host);
  if (portSuffix && !host.startsWith('[')) host = host.slice(0, -portSuffix[0].length);
  return host.replace(/\.$/, '');
}

/** Resolve a handshake hostname to a service + its container host port. */
export async function resolveWakeTargetByHostname(address: string): Promise<WakeTarget | null> {
  const hostname = normalizeWakeHostname(address);
  if (!hostname) return null;
  const db = database();
  ensureHostnameIndex(db);
  ensureSubdomainSchema(db);
  const rows = db.query<{
    id: string; product_name: string; docker_container_id: string | null;
    infra_node_id: string | null; ip_address: string | null; nat_public_host: string | null;
    published_host_port: number | null;
  }, [string, string]>(`
    SELECT s.id, s.product_name, s.docker_container_id, s.infra_node_id,
      s.ip_address, s.nat_public_host, s.published_host_port
    FROM services s
    LEFT JOIN game_subdomains g
      ON g.service_id = s.id AND g.status = 'active'
    WHERE (lower(s.hostname) = ? OR lower(g.fqdn) = ?)
      AND s.docker_container_id IS NOT NULL
      AND s.status <> 'terminated'
    LIMIT 2`).all(hostname, hostname);
  // M13: duplicate hostname across tenants fails closed, never LIMIT 1 guess.
  if (rows.length !== 1) return null;
  const row = rows[0];
  if (!row.docker_container_id || !row.infra_node_id) return null;
  const node = getInfraNodeWithToken(row.infra_node_id);
  if (!node) return null;
  let backendPort: number | null =
    row.published_host_port && row.published_host_port >= 1 && row.published_host_port <= 65_535
      ? row.published_host_port
      : null;
  try {
    /* inspectContainerCore routes Docker vs Mica Agent by node driver.
       Bughunt58: pass primary hints — inspect order alone picked the
       smallest extra port (Geyser 19132) as the backend and persisted
       it over the real assigned port. */
    const inspect = await inspectContainerCore(node, row.docker_container_id, {
      publishedHostPort: backendPort,
      primaryContainerPort: primaryContainerPortForService(row.id),
    });
    if (inspect.hostPort) {
      backendPort = inspect.hostPort;
      syncPublishedHostPort(row.id, inspect.hostPort);
    }
  } catch { /* stopped container: keep persisted port, or null if unknown */ }
  const backendHost = plainBackendHost(node.nat_public_host)
    ?? plainBackendHost(row.nat_public_host)
    ?? plainBackendHost(row.ip_address)
    ?? '127.0.0.1';
  return { serviceId: row.id, productName: row.product_name, backendHost, backendPort };
}

let envProxy: { close: () => Promise<void> } | null = null;

export type WakeMode = 'node' | 'panel' | 'off';

/**
 * Where the wake-on-join proxy runs (MICAHOST_WAKE_MODE):
 *   node  — on each game node beside Mica Agent (agent/wake-proxy.ts);
 *           the panel pushes config and authorizes wakes via signed
 *           callback (server/shop/wake-node.ts). Preferred: Minecraft
 *           traffic stays on the node.
 *   panel — this process/host, reading the panel DB directly (fallback;
 *           traffic hairpins through the panel host).
 *   off   — no wake proxy anywhere (panel button + wake link still work).
 * Unset keeps the legacy behaviour: panel mode iff
 * MICAHOST_WAKE_PROXY_PORT is set, otherwise off.
 */
export function wakeMode(env: Record<string, string | undefined> = process.env): WakeMode {
  const raw = env.MICAHOST_WAKE_MODE?.trim().toLowerCase();
  if (raw === 'node' || raw === 'panel' || raw === 'off') return raw;
  if (raw) return 'off'; // typo must fail closed, not silently pick a mode
  return env.MICAHOST_WAKE_PROXY_PORT?.trim() ? 'panel' : 'off';
}

/**
 * Start the panel-host proxy in panel mode. In node mode the proxy runs
 * on the node instead and this is a no-op (config sync is started
 * separately, see startWakeNodeSync in wake-node.ts).
 *
 * Đợt 24: the API process no longer embeds the proxy by default —
 * deploy also enables the standalone micahost-wake-proxy unit, and
 * both raced for the same port (the loser swallowed EADDRINUSE and
 * looked healthy). Embedded hosting is now explicit opt-in
 * (MICAHOST_WAKE_PROXY_EMBEDDED=1, and then the unit must stay off);
 * the standalone main passes { standalone: true }. Bind failures
 * REJECT instead of being swallowed, so systemd sees the failure.
 */
export async function startWakeProxyFromEnv(
  opts: { standalone?: boolean } = {},
): Promise<boolean> {
  if (wakeMode() !== 'panel') return false;
  if (!opts.standalone && process.env.MICAHOST_WAKE_PROXY_EMBEDDED?.trim() !== '1') {
    return false;
  }
  const raw = process.env.MICAHOST_WAKE_PROXY_PORT?.trim();
  if (!raw || envProxy) return false;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return false;
  const proxy = await startWakeProxy({
    port,
    resolve: (address) => resolveWakeTargetByHostname(address),
    getState: (serviceId) => {
      const status = getSleepStatus(serviceId);
      if (!status) return 'blocked';
      // M5: panel guard authoritative — suspended/failed and
      // expired-monthly never splice, sleep-enabled or not.
      // Pay-by-play has no monthly expiry (H4).
      if (status.serviceStatus !== 'active') return 'blocked';
      if (status.billingType === 'monthly' && status.expiresAt <= Date.now()) return 'blocked';
      // Claimed-subdomain SRV points at this proxy even when auto-sleep
      // is off: active services splice straight through.
      if (!status.enabled) return 'awake';
      return status.state === 'awake' || status.state === 'idle_warning' ? 'awake' : 'sleeping';
    },
    wake: async (serviceId) => {
      const result = await requestWakeOnJoin(serviceId, 'proxy');
      return { accepted: result.accepted, reason: result.reason };
    },
  });
  envProxy = proxy;
  console.info(`sleep: wake-on-join proxy listening on :${proxy.port}`);
  return true;
}

/** Stop the env-started proxy (shutdown / tests). */
export async function stopWakeProxyFromEnv(): Promise<void> {
  const proxy = envProxy;
  envProxy = null;
  await proxy?.close();
}
