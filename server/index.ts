import { Elysia } from 'elysia';
import { publicCatalogProduct } from './catalog-public';
import { getProxmoxVncUpstreamConfig, verifyVncWsToken } from './proxmox';
import { database, isFullAdmin, sessionAccount, sessionCanAccessAdmin } from './accounts';
import { isAllowedVncOrigin, nextVncRecheckFailures, RfbAuthBridge, vncRecheckExhausted } from './vnc-bridge';
import { isCatalogProductOrderable, listCatalogProducts, startProxmoxProvisionScheduler, startShopScheduler, startSleepScheduler, startSubdomainScheduler, startWakeNodeSync, startWakeProxyFromEnv, stopShopScheduler, stopSleepScheduler } from './shop';
import { sweepRentalSessionsAsync, syncSessionSharePayments } from './session-rental';
import { assertProductionEnv } from './env-validation';
import { startCodeAbuseScheduler } from './code-abuse';
import { startBackupScheduler, stopBackupScheduler } from './service-backups';
import { startSnapshotScheduler, stopSnapshotScheduler } from './micasnap';
import { collectHealthCached, healthHttpStatus, healthTokenMatches, publicHealthReport } from './health';
import { RateLimiter } from './rate-limit';
import { recordHeartbeat, recordHeartbeatError } from './heartbeat';
import { createLogger, currentRequestId, enterRequestId, resolveRequestId } from './logger';
import { resolveClientIp } from './client-ip';
import { metricsTokenMatches, normalizeRoute, recordHttpRequest, recordSchedulerRun } from './metrics';
import { renderMetrics } from './observability';
import { startAgentHealthScheduler } from './agent-health';
import { startCardTopupScheduler } from './card-topup';
import { rotateAllStoredSecrets } from './secret-box';
import { checkpointAndCloseDatabase, drainWithBudget, emailDrainTask } from './shutdown';

const log = createLogger({ component: 'api' });

/* Fail fast on broken production config (missing origin/keys, demo flags,
   half-configured payment groups) instead of booting insecure. The web
   unit gets the same check via systemd ExecStartPre (bun run env:check). */
for (const warning of assertProductionEnv()) {
  log.warn('env-check.warning', { warning });
}

/* M7 (bughunt11): when a config-key rotation is in flight (PREVIOUS
   set), re-encrypt every stored secret under the current key at boot
   so PREVIOUS can then be removed safely. Failures are logged with
   labels only and left untouched (never blanked). */
if ((process.env.MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS ?? '').trim()) {
  try {
    const report = rotateAllStoredSecrets();
    log.warn('secret-rotation.sweep', { ...report });
    if (report.failed === 0) {
      log.warn('secret-rotation.complete', { note: 'All stored secrets re-encrypted; MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS can be removed.' });
    } else {
      log.error('secret-rotation.incomplete', { failed: report.failed, note: 'DO NOT remove MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS: some secrets still need it to decrypt.' });
    }
  } catch (error) {
    log.error('secret-rotation.failed', { err: error instanceof Error ? error.message : String(error) });
  }
}


const apiHost = process.env.MICAHOST_API_HOST || '127.0.0.1';
const apiPort = Number(process.env.MICAHOST_API_PORT ?? 3001);
if (!Number.isInteger(apiPort) || apiPort < 1 || apiPort > 65535) {
  throw new Error('invalid MICAHOST_API_PORT');
}

type VncBridgeState = {
  upstream?: WebSocket;
  bridge?: RfbAuthBridge;
  pending: Buffer[];
  pendingBytes: number;
  accountId: number;
  serviceId?: string;
  node?: string;
  vmid?: number;
  client?: { close: (code?: number, reason?: string) => void };
  /** Client input only — upstream framebuffer frames must not keep an
      abandoned console alive forever (index review I2). */
  lastActivityAt: number;
  openedAt: number;
  sessionToken?: string;
  handshakeTimer?: ReturnType<typeof setTimeout>;
  /** Consecutive recheck DB failures (round11 budget). */
  recheckFailures?: number;
};

const VNC_PENDING_CAP_BYTES = 256 * 1024;
const VNC_PENDING_CAP_MESSAGES = 100;
// L8: concurrency/timeout/backpressure limits for VNC bridges.
const VNC_MAX_PER_ACCOUNT = 3;
const VNC_MAX_TOTAL = 50;
const VNC_HANDSHAKE_TIMEOUT_MS = 15_000;
const VNC_IDLE_TIMEOUT_MS = 2 * 60 * 60_000;
const VNC_MAX_AGE_MS = 60 * 60_000;
const VNC_BACKPRESSURE_CAP_BYTES = 4 * 1024 * 1024;

const vncBridges = new Map<string, VncBridgeState>();

/* Release buffered frames + bridge refs as soon as a bridge ends, not
   whenever GC gets to the state object (external review, index bug 5). */
function clearVncState(state: VncBridgeState): void {
  if (state.handshakeTimer) clearTimeout(state.handshakeTimer);
  state.pending.length = 0;
  state.pendingBytes = 0;
  state.bridge = undefined;
  state.sessionToken = undefined;
}

/** Idempotent teardown: free the concurrency slot immediately instead
 *  of waiting for a close event the peer may never ack. */
function teardownVnc(wsId: string, state: VncBridgeState, code: number, reason: string): void {
  vncBridges.delete(wsId);
  clearVncState(state);
  try { state.client?.close(code, reason); } catch { /* closed */ }
  try { state.upstream?.close(); } catch { /* closed */ }
}

function headerValue(headers: unknown, name: string): string | null {
  if (!headers) return null;
  if (headers instanceof Headers) return headers.get(name);
  if (typeof headers === 'object') {
    const record = headers as Record<string, unknown>;
    const value = record[name] ?? record[name.toLowerCase()];
    return typeof value === 'string' ? value : null;
  }
  return null;
}

function sessionCookieValue(cookieHeader: string | null): string | undefined {
  if (!cookieHeader) return undefined;
  // I14: a planted garbage cookie first in the header must not shadow
  // the real session; prefer __Host-, try every candidate.
  const candidates: Array<{ host: boolean; value: string }> = [];
  for (const part of cookieHeader.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === '__Host-micahost_session' || name === 'micahost_session') {
      candidates.push({ host: name.startsWith('__Host-'), value: rest.join('=') });
    }
  }
  candidates.sort((a, b) => Number(b.host) - Number(a.host));
  for (const candidate of candidates) {
    try {
      const decoded = decodeURIComponent(candidate.value);
      if (decoded) return decoded;
    } catch { /* try next candidate */ }
  }
  return undefined;
}

const startedAt = Date.now();
/* L7: the API process rate-limits health/catalog per client IP too
   (the web health route already did); catalog hits SQLite per request. */
// One limiter per flow: a flood filling one flow's key table must
// not fail-close the others (RateLimiter caps keys).
const metricsLimiter = new RateLimiter();
const healthLimiter = new RateLimiter();
const catalogLimiter = new RateLimiter();
const vncLimiter = new RateLimiter();
const clientIp = (request: Request, server: { requestIP?: (req: Request) => { address: string } | null } | null | undefined) => {
  // B1: same resolution as the web process (cf / x-real-ip from the
  // trusted local proxy). Ignoring x-real-ip collapsed every bucket
  // into 127.0.0.1 behind Caddy — 120 catalog req/min for everyone.
  let socket = '';
  try { socket = server?.requestIP?.(request)?.address ?? ''; } catch { socket = ''; }
  return resolveClientIp(socket, request.headers);
};
/* Keyed by request id, not the Request object: Elysia may hand hooks a
   different Request instance after body parsing, which silently lost
   metrics/logs (review bug 8). TTL sweep covers hooks that never fire. */
const requestStartedAt = new Map<string, number>();
setInterval(() => {
  const cutoff = performance.now() - 5 * 60_000;
  for (const [id, started] of requestStartedAt) {
    if (started < cutoff) requestStartedAt.delete(id);
  }
}, 60_000).unref?.();
const app = new Elysia({
  websocket: {
    // Bun-level limits (the only WS route is /ws/vnc): reject oversized
    // client messages before the handler copies them, and close slow
    // consumers instead of silently dropping RFB frames at 16MB.
    maxPayloadLength: VNC_PENDING_CAP_BYTES,
    backpressureLimit: VNC_BACKPRESSURE_CAP_BYTES,
    closeOnBackpressureLimit: true,
  },
})
  .onRequest(({ request, set }) => {
    const requestId = resolveRequestId(request.headers.get('x-request-id'));
    enterRequestId(requestId);
    // I7: client-chosen ids are unbounded; cap the map so a flood of
    // unique x-request-id values cannot grow it without limit.
    if (requestStartedAt.size < 10_000) requestStartedAt.set(requestId, performance.now());
    set.headers['x-request-id'] = requestId;
    // Baseline headers on every API response too (this process
    // bypasses the Astro middleware; Caddy may not be in front).
    set.headers['content-security-policy'] = "default-src 'none'; sandbox";
    set.headers['x-content-type-options'] = 'nosniff';
    set.headers['x-frame-options'] = 'DENY';
    set.headers['referrer-policy'] = 'strict-origin-when-cross-origin';
    set.headers['permissions-policy'] = 'accelerometer=(), camera=(), geolocation=(), '
      + 'gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=(), interest-cohort=()';
    if (process.env.MICAHOST_ORIGIN?.startsWith('https://')) {
      set.headers['strict-transport-security'] = 'max-age=86400';
    }
  })
  .onError(({ error, set }) => {
    // I21: Elysia's default 500 body is error.message verbatim —
    // DB paths/table names would leak on public routes. Log the
    // detail server-side, answer generic.
    log.error('http.unhandled', { err: error });
    if (typeof set.status !== 'number' || set.status < 400) set.status = 500;
    return { error: 'internal error' };
  })
  .onAfterResponse(({ request, set }) => {
    const requestId = currentRequestId();
    const started = requestId ? requestStartedAt.get(requestId) : undefined;
    if (started === undefined) return;
    requestStartedAt.delete(requestId!);
    const pathname = new URL(request.url).pathname;
    const status = typeof set.status === 'number' ? set.status : 200;
    const durationMs = performance.now() - started;
    recordHttpRequest('api', pathname, request.method, status, durationMs / 1000);
    const fields = {
      method: request.method, route: normalizeRoute(pathname), status,
      durationMs: Math.round(durationMs),
    };
    if (status >= 500) log.error('http.request', fields);
    else if (status >= 400) log.warn('http.request', fields);
    else if (pathname === '/health' || pathname === '/metrics') log.debug('http.request', fields);
    else log.info('http.request', fields);
  })
  .get('/metrics', ({ set, headers, request, server }) => {
    // Never public: Prometheus token or a signed-in FULL admin session
    // that has passed the mandatory admin OTP (this process bypasses
    // the Astro middleware gate, so check the session proof here too;
    // bughunt5 L4: limited staff must not read route labels).
    // Hunt64: rate-limit before auth like the web route — auth-first
    // left unauthenticated token guessing and session DB lookups
    // unlimited per IP.
    if (!metricsLimiter.allow(`metrics:${clientIp(request, server)}`, 60, 60_000)) {
      set.status = 429;
      return 'rate limited\n';
    }
    const presented = (headers.authorization || headers['x-metrics-token'] || '').trim() || undefined;
    const account = sessionAccount(sessionCookieValue(headers.cookie ?? null));
    const hasAdminSession = !!(account && sessionCanAccessAdmin(account) && isFullAdmin(account.id));
    if (!hasAdminSession && !metricsTokenMatches(presented)) {
      set.status = 401;
      set.headers['www-authenticate'] = 'Bearer';
      return 'unauthorized\n';
    }
    set.headers['content-type'] = 'text/plain; version=0.0.4; charset=utf-8';
    set.headers['cache-control'] = 'no-store';
    return renderMetrics('api', startedAt);
  })
  .get('/health', ({ set, headers, request, server }) => {
    if (!healthLimiter.allow(`health:${clientIp(request, server)}`, 60, 60_000)) {
      set.status = 429;
      return { ok: false, status: 'error' };
    }
    // L10: coarse public status; full report only with monitor token.
    const report = collectHealthCached({ startedAt });
    set.status = healthHttpStatus(report);
    set.headers['cache-control'] = 'no-store';
    const token = process.env.MICAHOST_HEALTH_TOKEN?.trim();
    const presented = headers['x-health-token']?.trim();
    return healthTokenMatches(presented, token) ? report : publicHealthReport(report);
  })
  .get('/api/catalog', ({ set, request, server }) => {
    if (!catalogLimiter.allow(`catalog:${clientIp(request, server)}`, 120, 60_000)) {
      set.status = 429;
      return { error: 'rate limited' };
    }
    // Bughunt24: public catalog must not advertise licensing-held (or
    // otherwise unorderable) legacy plans with a price.
    // Round-3: explicit no-store — without it a shared cache in front
    // of the API port could pin stale prices/orderability.
    set.headers['cache-control'] = 'no-store';
    return { products: listCatalogProducts(true).filter(isCatalogProductOrderable).map(publicCatalogProduct) };
  })
  .ws('/ws/vnc', {
    open(ws) {
     try {
      const data = ws.data as unknown as {
        query?: Record<string, unknown>;
        headers?: unknown;
        request?: Request;
      };
      const headers = data.request?.headers ?? data.headers;
      // I4: rate-limit connection opens per IP before any DB/token work,
      // so open/close churn cannot burn CPU or squat all 50 bridge slots.
      const remoteIp = resolveClientIp(
        (ws as unknown as { remoteAddress?: string }).remoteAddress,
        { get: (name) => headerValue(headers, name) },
      );
      if (!vncLimiter.allow(`vnc-open:${remoteIp}`, 10, 60_000)) {
        ws.close(4029, 'Mở console quá nhanh. Hãy đợi một phút.');
        return;
      }
      // M11: origin check (CSWSH) before consuming the single-use token.
      if (!isAllowedVncOrigin(headerValue(headers, 'origin'), headerValue(headers, 'host'))) {
        ws.close(4003, 'Origin không hợp lệ.');
        return;
      }
      // M11: bind the token to the signed-in session account.
      const account = sessionAccount(sessionCookieValue(headerValue(headers, 'cookie')));
      if (!account) {
        ws.close(4001, 'Cần đăng nhập lại.');
        return;
      }
      if (!vncLimiter.allow(`vnc-open-account:${account.id}`, 10, 60_000)) {
        ws.close(4029, 'Mở console quá nhanh. Hãy đợi một phút.');
        return;
      }
      const rawToken = typeof data.query?.token === 'string' ? data.query.token : '';
      // L8: peek first — only consume the single-use token after upstream
      // config and concurrency checks pass, so a transient failure does
      // not burn the 30s token.
      const peeked = verifyVncWsToken(rawToken, { accountId: account.id, consume: false });
      if (!peeked) {
        ws.close(4001, 'Token VNC không hợp lệ hoặc đã hết hạn.');
        return;
      }
      const cfg = getProxmoxVncUpstreamConfig(peeked.node);
      if (!cfg) {
        ws.close(4002, 'Chưa cấu hình Proxmox.');
        return;
      }
      const accountBridges = [...vncBridges.values()]
        .filter((state) => state.accountId === account.id).length;
      if (accountBridges >= VNC_MAX_PER_ACCOUNT || vncBridges.size >= VNC_MAX_TOTAL) {
        ws.close(4029, 'Đang có quá nhiều kết nối VNC. Hãy đóng bớt tab console.');
        return;
      }
      const vnc = verifyVncWsToken(rawToken, { accountId: account.id });
      if (!vnc) {
        ws.close(4001, 'Token VNC không hợp lệ hoặc đã hết hạn.');
        return;
      }
      const wsOrigin = cfg.origin.replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
      const upstreamUrl = `${wsOrigin}/api2/json/nodes/${encodeURIComponent(vnc.node)}/qemu/${vnc.vmid}/vncwebsocket?port=${encodeURIComponent(vnc.port)}&vncticket=${encodeURIComponent(vnc.ticket)}`;
      const state: VncBridgeState = {
        pending: [], pendingBytes: 0, accountId: account.id,
        serviceId: vnc.serviceId, node: vnc.node, vmid: vnc.vmid,
        lastActivityAt: Date.now(),
        openedAt: Date.now(),
        sessionToken: sessionCookieValue(headerValue(headers, 'cookie')),
      };
      state.client = ws;
      vncBridges.set(ws.id, state);
      state.handshakeTimer = setTimeout(() => {
        // Covers the whole RFB handshake, not just TCP/WS connect: a
        // silent upstream or client must not squat a bridge slot.
        if (!state.bridge?.done) {
          teardownVnc(ws.id, state, 1011, 'Kết nối VNC quá lâu.');
        }
      }, VNC_HANDSHAKE_TIMEOUT_MS);
      state.handshakeTimer.unref?.();

      const upstream = new WebSocket(upstreamUrl, {
        headers: {
          Authorization: `PVEAPIToken=${cfg.tokenId}=${cfg.tokenSecret}`,
        },
        tls: { rejectUnauthorized: true },
      } as unknown as string[]);
      upstream.binaryType = 'arraybuffer';
      state.upstream = upstream;

      const sendUpstream = (chunk: Buffer) => {
        state.lastActivityAt = Date.now();
        if (upstream.readyState === WebSocket.OPEN) {
          if ((upstream.bufferedAmount ?? 0) > VNC_BACKPRESSURE_CAP_BYTES) {
            teardownVnc(ws.id, state, 1009, 'VNC buffer quá lớn.');
            return;
          }
          // TS7: Buffer<ArrayBufferLike> is not a BufferSource; a view
          // over the same pool bytes is (Buffer pools are ArrayBuffer).
          // I3: upstream can close between readyState check and send;
          // an uncaught throw here would take the whole API process.
          try {
            upstream.send(new Uint8Array(chunk.buffer as ArrayBuffer, chunk.byteOffset, chunk.byteLength));
          } catch {
            clearVncState(state);
            vncBridges.delete(ws.id);
            try { ws.close(1011, 'Lỗi kết nối Proxmox VNC.'); } catch { /* closed */ }
            try { upstream.close(); } catch { /* closed */ }
          }
        } else if (upstream.readyState === WebSocket.CONNECTING) {
          state.pending.push(chunk);
          state.pendingBytes += chunk.length;
            if (state.pendingBytes > VNC_PENDING_CAP_BYTES
            || state.pending.length > VNC_PENDING_CAP_MESSAGES) {
            teardownVnc(ws.id, state, 1009, 'VNC buffer quá lớn.');
          }
        }
      };
      // M11: RFB auth answered server-side with the ticket as password;
      // the browser only ever sees security type None.
      const bridge = new RfbAuthBridge(vnc.ticket, {
        toClient: (chunk) => {
          // No lastActivityAt update: upstream frames are not client
          // activity (I2).
          // L8 backpressure: slow client + fast framebuffer must not grow
          // memory without bound.
          // Elysia/Bun ws has no bufferedAmount; send() returns <= 0
          // on backpressure/drop. A dropped RFB chunk desyncs the
          // stream forever, so close instead of continuing.
          try {
            const sent = (ws as unknown as { send: (data: Buffer) => number }).send(chunk);
            if (typeof sent === 'number' && sent <= 0) {
              teardownVnc(ws.id, state, 1009, 'VNC buffer quá lớn.');
            }
          } catch {
            teardownVnc(ws.id, state, 1011, 'Lỗi kết nối Proxmox VNC.');
          }
        },
        toUpstream: sendUpstream,
        close: (reason) => {
          teardownVnc(ws.id, state, 1011, reason);
        },
      });
      state.bridge = bridge;

      upstream.onopen = () => {
        // Handshake timer keeps running until RFB passthrough.
        try {
          for (const chunk of state.pending) upstream.send(new Uint8Array(chunk.buffer as ArrayBuffer, chunk.byteOffset, chunk.byteLength));
        } catch {
          clearVncState(state);
          vncBridges.delete(ws.id);
          try { ws.close(1011, 'Lỗi kết nối Proxmox VNC.'); } catch { /* closed */ }
          try { upstream.close(); } catch { /* closed */ }
          return;
        }
        state.pending.length = 0;
        state.pendingBytes = 0;
      };
      upstream.onmessage = (event) => {
        const data: unknown = event.data;
        // RFB is binary-only; a text/Blob frame means the peer or the
        // runtime changed shape — drop it instead of corrupting RFB.
        if (data instanceof ArrayBuffer) bridge.onUpstreamData(Buffer.from(data));
        else if (data instanceof Uint8Array) {
          bridge.onUpstreamData(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
        } else log.warn('vnc.unexpected-frame', { type: typeof data });
      };
      upstream.onerror = () => {
        log.warn('vnc.upstream-error', { node: vnc.node, vmid: vnc.vmid });
        clearVncState(state);
        vncBridges.delete(ws.id);
        try { ws.close(1011, 'Lỗi kết nối Proxmox VNC.'); } catch { /* closed */ }
        try { upstream.close(); } catch { /* closed */ }
      };
      upstream.onclose = () => {
        clearVncState(state);
        vncBridges.delete(ws.id);
        ws.close(1000, 'VNC closed');
      };
     } catch (error) {
      // B4: Elysia swallows an open() throw and leaves the client
      // socket open forever, outside the bridge caps. Close it and
      // roll back any half-registered state.
      log.error('vnc.open-failed', { err: error });
      const state = vncBridges.get(ws.id);
      if (state) teardownVnc(ws.id, state, 1011, 'Lỗi mở console VNC.');
      else { try { ws.close(1011, 'Lỗi mở console VNC.'); } catch { /* closed */ } }
     }
    },
    message(ws, message) {
      const state = vncBridges.get(ws.id);
      if (!state?.bridge) return;
      state.lastActivityAt = Date.now();
      const payload = message instanceof Uint8Array
        ? Buffer.from(message)
        : message instanceof ArrayBuffer
          ? Buffer.from(message)
          : typeof message === 'string'
            ? Buffer.from(message)
            : Buffer.from(JSON.stringify(message));
      if (payload.length > VNC_PENDING_CAP_BYTES) {
        teardownVnc(ws.id, state, 1009, 'VNC message quá lớn.');
        return;
      }
      state.bridge.onClientData(payload);
    },
    close(ws) {
      const state = vncBridges.get(ws.id);
      if (state) clearVncState(state);
      vncBridges.delete(ws.id);
      if (state?.upstream && state.upstream.readyState <= WebSocket.OPEN) {
        state.upstream.close();
      }
    },
  })
  .listen({ hostname: apiHost, port: apiPort });

log.info('api.listening', { host: app.server?.hostname, port: app.server?.port });
// L8: idle VNC bridges are torn down instead of living forever.
const vncSweepTimer = setInterval(() => {
  const now = Date.now();
  const cutoff = now - VNC_IDLE_TIMEOUT_MS;
  for (const [id, state] of vncBridges) {
    // I2: absolute max age + periodic session recheck — password change,
    // ban, or session revocation must end console control, not just login.
    const expired = state.lastActivityAt < cutoff || state.openedAt + VNC_MAX_AGE_MS < now;
    let serviceGone = false;
    let recheckFailed = false;
    if (!expired && state.serviceId) {
      try {
        const svc = database().query<{ account_id: number; status: string; proxmox_node: string | null; proxmox_vmid: number | null }, [string]>(
          'SELECT account_id, status, proxmox_node, proxmox_vmid FROM services WHERE id = ?',
        ).get(state.serviceId);
        // B6: suspend must end console control too (minting already
        // requires status='active'); full-admin rescue bridges stay.
        serviceGone = !svc
          || (svc.account_id !== state.accountId && !isFullAdmin(state.accountId))
          || svc.proxmox_node !== state.node || svc.proxmox_vmid !== state.vmid
          || (svc.status !== 'active' && !isFullAdmin(state.accountId));
      } catch (error) {
        serviceGone = false;
        recheckFailed = true;
        log.error('vnc.service-recheck-failed', { err: error });
      }
    }
    // B3: sessionAccount queries the DB; a throw here used to escape
    // the interval and kill the whole API process. Fail open for one
    // tick (like the service query above), never crash — but round11
    // caps consecutive failures: a recheck that keeps throwing must
    // close the bridge instead of granting console control until the
    // absolute max age with no revocation check at all.
    let sessionOk = true;
    if (!expired && !serviceGone) {
      try {
        sessionOk = sessionAccount(state.sessionToken)?.id === state.accountId;
      } catch (error) {
        log.error('vnc.recheck-failed', { err: error });
        sessionOk = true;
        recheckFailed = true;
      }
    }
    if (!expired) {
      state.recheckFailures = nextVncRecheckFailures(state.recheckFailures ?? 0, !recheckFailed);
      if (vncRecheckExhausted(state.recheckFailures)) serviceGone = true;
    }
    const sessionGone = !expired && (serviceGone || !sessionOk);
    if (expired || sessionGone) {
      clearVncState(state);
      try {
        state.client?.close(1001, sessionGone ? 'Phiên đăng nhập đã kết thúc' : 'VNC timeout');
      } catch { /* closed */ }
      try { state.upstream?.close(); } catch { /* closed */ }
      vncBridges.delete(id);
    }
  }
}, 60_000);
vncSweepTimer.unref?.();
// I6: one scheduler's synchronous prologue throwing must not kill
// the API or prevent every later scheduler from starting.
const startSafely = (name: string, start: () => unknown) => {
  try {
    const started = start();
    if (started instanceof Promise) {
      started.catch((error) => log.error('scheduler.start-failed', { scheduler: name, err: error }));
    }
  } catch (error) { log.error('scheduler.start-failed', { scheduler: name, err: error }); }
};
startSafely('shop', startShopScheduler);
/* Buổi chơi: đồng bộ thanh toán QR + hoàn ví khi hết hạn gom tiền + đóng buổi hết giờ.
   Trang/API cũng gọi lười các hàm này; vòng định kỳ ở đây lo phần không ai mở trang. */
let rentalSweepRunning = false;
let rentalSweepPromise: Promise<unknown> | null = null;
const RENTAL_SWEEP_TIMEOUT_MS = 50_000;
const rentalSweep = () => {
  // I1: the running flag is held until the sweep promise actually
  // settles. Promise.race timeout only stopped waiting — the old sweep
  // kept refunding/stopping containers while a new one started, so the
  // same session could be processed twice. The watchdog now only warns
  // (heartbeat error) and never releases the flag early.
  if (rentalSweepRunning) return;
  rentalSweepRunning = true;
  recordHeartbeat('rental-sweep', 60 * 1000);
  const sweepStarted = performance.now();
  const watchdog = setTimeout(() => {
    recordHeartbeatError('rental-sweep', 60 * 1000);
    log.error('rental-sweep.slow', {
      err: new Error(`rental-sweep still running after ${RENTAL_SWEEP_TIMEOUT_MS}ms; next tick skipped until it settles`),
    });
  }, RENTAL_SWEEP_TIMEOUT_MS);
  watchdog.unref?.();
  /* Gồm: đồng bộ QR thành viên/khách/gia hạn, hoàn ví hết hạn gom tiền,
     cảnh báo 15 phút (email + thông báo), dừng container khi hết buổi. */
  rentalSweepPromise = (async () => {
    /* Round11 phase isolation: a share-payment sync throw must not
       starve expiry refunds / container stops, and vice versa. */
    let firstError: unknown = null;
    try { syncSessionSharePayments(); } catch (error) {
      firstError = error;
      log.error('rental-sweep.share-sync-failed', { err: error });
    }
    try { await sweepRentalSessionsAsync(); } catch (error) {
      firstError ??= error;
      log.error('rental-sweep.sessions-failed', { err: error });
    }
    if (firstError) throw firstError;
  })()
    .then(() => recordSchedulerRun('rental-sweep', 'ok', (performance.now() - sweepStarted) / 1000))
    .catch((error) => {
      recordHeartbeatError('rental-sweep', 60 * 1000);
      recordSchedulerRun('rental-sweep', 'error', (performance.now() - sweepStarted) / 1000);
      log.error('rental-sweep.failed', { err: error });
    })
    .finally(() => {
      clearTimeout(watchdog);
      rentalSweepRunning = false;
      rentalSweepPromise = null;
    });
};
rentalSweep();
const rentalSweepTimer = setInterval(rentalSweep, 60 * 1000);
startSafely('proxmox-provision', startProxmoxProvisionScheduler);
startSafely('sleep', startSleepScheduler);
startSafely('code-abuse', startCodeAbuseScheduler);
startSafely('backup', startBackupScheduler);
startSafely('snapshot', startSnapshotScheduler);
startSafely('agent-health', startAgentHealthScheduler);
startSafely('card-topup', startCardTopupScheduler);
/* Wake-on-join: MICAHOST_WAKE_MODE=node (proxy trên node cạnh agent,
   panel đẩy config + ký callback) hoặc panel (proxy tại panel host,
   fallback qua MICAHOST_WAKE_PROXY_PORT). Chỉ một mode chạy. */
startSafely('wake-node-sync', startWakeNodeSync);
/* Đợt 24: embedded wake proxy is opt-in (MICAHOST_WAKE_PROXY_EMBEDDED=1);
   by default the standalone micahost-wake-proxy unit owns the port. */
startSafely('wake-proxy', () => startWakeProxyFromEnv());
/* Free game subdomain DNS reconcile (no-op unless MICAHOST_GAME_DOMAIN). */
startSafely('subdomain', startSubdomainScheduler);

let shuttingDown = false;
const shutdown = (signal: string) => {
  // I5: a second signal forces immediate exit instead of being
  // swallowed while a hung stop drains.
  if (shuttingDown) process.exit(1);
  shuttingDown = true;
  log.info('api.shutdown', { signal });
  // Hard cap so a hung stop cannot block systemd restart forever.
  setTimeout(() => process.exit(1), 10_000).unref?.();
  /* Đợt 23: stop the intervals this process owns and the backup/
     snapshot schedulers first, so no new tick starts mid-drain.
     (Proxmox/code-abuse/agent-health/card-topup/wake/subdomain
     schedulers expose no stop handle yet — a tick of theirs already
     running can still be cut at exit; residual.) */
  clearInterval(vncSweepTimer);
  clearInterval(rentalSweepTimer);
  for (const state of vncBridges.values()) {
    clearVncState(state);
    try { state.client?.close(1001, 'server shutting down'); } catch { /* ignore */ }
    try {
      if (state.upstream && state.upstream.readyState <= WebSocket.OPEN) {
        state.upstream.close(1001, 'server shutting down');
      }
    } catch { /* ignore */ }
  }
  vncBridges.clear();
  /* Drain in-flight work inside ~8s (hard cap above stays 10s):
     HTTP app, rental sweep, backup tick + offsite hooks, snapshot
     pending imports, and queued customer mail. Then flush the
     email buffers, checkpoint the WAL and close the DB. Exit code
     reflects app.stop() success (I5). */
  void (async () => {
    let stopFailed = false;
    const drained = await drainWithBudget([
      {
        name: 'http',
        run: async () => {
          try { await app.stop(); } catch (error) {
            stopFailed = true;
            log.error('api.shutdown.stop-failed', { err: error });
            throw error;
          }
        },
      },
      { name: 'rental-sweep', run: async () => { await rentalSweepPromise; } },
      { name: 'shop', run: () => stopShopScheduler() },
      { name: 'sleep', run: () => stopSleepScheduler() },
      { name: 'backup', run: () => stopBackupScheduler() },
      { name: 'snapshot', run: () => stopSnapshotScheduler() },
      emailDrainTask(),
    ], 8_000);
    if (drained.timedOut.length || drained.failed.length) {
      log.warn('api.shutdown.drain-incomplete', { ...drained });
    }
    checkpointAndCloseDatabase();
    process.exit(stopFailed ? 1 : 0);
  })();
};
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
