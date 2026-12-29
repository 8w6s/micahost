import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildWakeCallbackRequest } from '../../agent/wake-proxy';
import {
  agentRequestBodyHash, resetAgentSigningReplayCache, verifyAgentRequestSignature,
} from '../../agent/agent';

const dbPath = join(tmpdir(), `micahost-wake-node-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;

let database: typeof import('../accounts').database;
let closeDatabase: typeof import('../accounts').closeDatabase;
let wakeNode: typeof import('./wake-node');
let wakeProxy: typeof import('./wake-proxy');
let ensureSleepSchema: typeof import('./sleep').ensureSleepSchema;
let accountId: number;
let nodeId: string;
let otherNodeId: string;

const TOKEN = 'a'.repeat(48);
const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);
const ENV = { MICAHOST_ORIGIN: 'https://micahost.example.test', MICAHOST_WAKE_MODE: 'node' };

function insertService(opts: {
  hostname?: string | null;
  state?: string;
  enabled?: number;
  status?: string;
  node?: string;
  publishedPort?: number | null;
  expiresAt?: number;
  billingType?: string;
} = {}) {
  const db = database();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'wake-test', 'Minecraft Test', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', 1, 72000, 72000, 'active', ?)`)
    .run(orderId, accountId, NOW);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, docker_container_id, infra_node_id, hostname, published_host_port)
    VALUES (?, ?, ?, 'Minecraft Test', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB', ?, ?, ?, ?, ?, ?, ?)`)
    .run(serviceId, orderId, accountId, opts.status ?? 'active', NOW, opts.expiresAt ?? Math.max(NOW, Date.now()) + 30 * 86_400_000,
      `ctr-${serviceId.slice(0, 8)}`, opts.node ?? nodeId,
      opts.hostname === undefined ? `smp-${serviceId.slice(0, 6)}.example.test` : opts.hostname,
      opts.publishedPort === undefined ? 32768 : opts.publishedPort);
  ensureSleepSchema(db);
  db.query(`INSERT INTO service_sleep_settings (service_id, enabled, state, updated_at, billing_type)
    VALUES (?, ?, ?, ?, ?)`)
    .run(serviceId, opts.enabled ?? 1, opts.state ?? 'sleeping', NOW, opts.billingType ?? 'monthly');
  return serviceId;
}

function signedRequest(serviceId: string, opts: {
  token?: string; node?: string; now?: number; nonce?: string; bodyNode?: string;
} = {}) {
  const { body, headers } = buildWakeCallbackRequest({
    agentToken: opts.token ?? TOKEN,
    nodeId: opts.bodyNode ?? opts.node ?? nodeId,
    serviceId,
    playerIp: '203.0.113.7',
    hostname: 'smp.example.test',
    now: opts.now ?? NOW,
    nonce: opts.nonce ?? crypto.randomUUID().replace(/-/g, ''),
  });
  return {
    body,
    headers: {
      nodeId: opts.node ?? nodeId,
      timestamp: headers['x-mica-timestamp'],
      nonce: headers['x-mica-nonce'],
      signature: headers['x-mica-signature'],
    },
  };
}

/* Bughunt28: poll a condition instead of fixed sleeps — under full-suite
 * CPU load a 10-100ms sleep races fire-and-forget pushes/state flips. */
async function waitFor(cond: () => boolean, ms = 10_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  return cond();
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('../accounts'));
  wakeNode = await import('./wake-node');
  wakeProxy = await import('./wake-proxy');
  ({ ensureSleepSchema } = await import('./sleep'));
  const db = database();
  accountId = Number(db.query("INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, 'test', 'customer', 100000)")
    .run('wake@example.test').lastInsertRowid);
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('wake-test', 'hosting', 'game', 'Minecraft Test', '-', '-', '-', '-', 72000, '[]', 0, 0, 0)`).run();
  nodeId = crypto.randomUUID();
  otherNodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, enabled, created_at, updated_at)
    VALUES (?, 'node-1', 'mica-agent', 'https://node1.example.test', ?, 1, 0, 0)`).run(nodeId, TOKEN);
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, enabled, created_at, updated_at)
    VALUES (?, 'node-2', 'mica-agent', 'https://node2.example.test', ?, 1, 0, 0)`)
    .run(otherNodeId, 'b'.repeat(48));
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('wakeMode: explicit modes, legacy fallback, typo fails closed', () => {
  expect(wakeProxy.wakeMode({ MICAHOST_WAKE_MODE: 'node' })).toBe('node');
  expect(wakeProxy.wakeMode({ MICAHOST_WAKE_MODE: 'PANEL' })).toBe('panel');
  expect(wakeProxy.wakeMode({ MICAHOST_WAKE_MODE: 'off', MICAHOST_WAKE_PROXY_PORT: '25565' })).toBe('off');
  expect(wakeProxy.wakeMode({ MICAHOST_WAKE_MODE: 'nodes' })).toBe('off');
  expect(wakeProxy.wakeMode({ MICAHOST_WAKE_PROXY_PORT: '25565' })).toBe('panel');
  expect(wakeProxy.wakeMode({})).toBe('off');
});

test('callback URL derives from origin, https or loopback only', () => {
  expect(wakeNode.wakePanelCallbackUrl(ENV)).toBe('https://micahost.example.test/api/agent/wake');
  expect(wakeNode.wakePanelCallbackUrl({ MICAHOST_ORIGIN: 'http://127.0.0.1:4321' }))
    .toBe('http://127.0.0.1:4321/api/agent/wake');
  expect(wakeNode.wakePanelCallbackUrl({ MICAHOST_ORIGIN: 'http://micahost.example.test' })).toBeNull();
  expect(wakeNode.wakePanelCallbackUrl({})).toBeNull();
});

test('buildWakeConfigForNode: routes sleep-enabled services, excludes dup hostname + disabled', () => {
  const sleeping = insertService({ hostname: 'alpha.example.test', state: 'sleeping', publishedPort: 32770 });
  const awake = insertService({ hostname: 'beta.example.test', state: 'idle_warning', publishedPort: 32771 });
  insertService({ hostname: 'dup.example.test' });
  insertService({ hostname: 'DUP.example.test.' });
  insertService({ hostname: 'off.example.test', enabled: 0 });
  insertService({ hostname: null });
  insertService({ hostname: 'other.example.test', node: otherNodeId });
  const suspended = insertService({ hostname: 'susp.example.test', status: 'suspended' });
  const noPort = insertService({ hostname: 'noport.example.test', publishedPort: null });

  const config = wakeNode.buildWakeConfigForNode(nodeId, { now: NOW, env: ENV })!;
  expect(config.nodeId).toBe(nodeId);
  expect(config.panelCallbackUrl).toBe('https://micahost.example.test/api/agent/wake');
  expect(config.listenPort).toBe(25565);
  const byId = new Map(config.services.map((s) => [s.serviceId, s]));
  expect(byId.get(sleeping)).toMatchObject({
    hostname: 'alpha.example.test', state: 'sleeping', backendHost: '127.0.0.1', backendPort: 32770,
  });
  expect(byId.get(sleeping)!.motd).toContain('đang ngủ');
  expect(byId.get(awake)!.state).toBe('awake');
  expect(byId.get(suspended)!.state).toBe('unavailable');
  expect(byId.get(noPort)!.backendPort).toBeNull();
  expect(config.services.some((s) => s.hostname === 'dup.example.test')).toBe(false);
  expect(config.services.some((s) => s.hostname === 'off.example.test')).toBe(false);
  expect(config.services.some((s) => s.hostname === 'other.example.test')).toBe(false);

  // Versions are monotonic even if the clock stands still.
  const again = wakeNode.buildWakeConfigForNode(nodeId, { now: NOW, env: ENV })!;
  expect(again.version).toBeGreaterThan(config.version);
  expect(wakeNode.buildWakeConfigForNode(nodeId, { now: NOW, env: {} })).toBeNull();
});

test('pushWakeConfigToNode posts snapshot with bearer token; 409 = node opt-in missing', async () => {
  const node = database().query<import('../shop').InfraNode, [string]>(
    'SELECT * FROM infra_nodes WHERE id = ?').get(nodeId)!;
  const seen: Array<{ url: string; auth: string | null; body: string; headers: Headers }> = [];
  const ok = await wakeNode.pushWakeConfigToNode(node, {
    now: NOW + 1000,
    env: ENV,
    fetchImpl: (async (url: string, init: RequestInit) => {
      seen.push({
        url,
        auth: new Headers(init.headers).get('authorization'),
        body: String(init.body),
        headers: new Headers(init.headers),
      });
      return Response.json({ ok: true });
    }) as unknown as typeof fetch,
  });
  expect(ok.ok).toBe(true);
  expect(seen[0].url).toBe('https://node1.example.test/v1/wake/config');
  expect(seen[0].auth).toBe(`Bearer ${TOKEN}`);
  expect(JSON.parse(seen[0].body).nodeId).toBe(nodeId);
  // The push is request-signed too (anti-replay): the agent verifier
  // accepts it under require-signing, and a replay is refused.
  resetAgentSigningReplayCache();
  const verdict = verifyAgentRequestSignature({
    method: 'POST', pathWithQuery: '/v1/wake/config', headers: seen[0].headers,
    bodyHash: agentRequestBodyHash(new TextEncoder().encode(seen[0].body)),
    tokens: [TOKEN], requireSigning: true,
  });
  expect(verdict).toEqual({ ok: true, signed: true });
  expect(verifyAgentRequestSignature({
    method: 'POST', pathWithQuery: '/v1/wake/config', headers: seen[0].headers,
    bodyHash: agentRequestBodyHash(new TextEncoder().encode(seen[0].body)),
    tokens: [TOKEN], requireSigning: true,
  }).ok).toBe(false);

  const disabled = await wakeNode.pushWakeConfigToNode(node, {
    now: NOW + 2000,
    env: ENV,
    fetchImpl: (async () => Response.json({ error: 'disabled' }, { status: 409 })) as unknown as typeof fetch,
  });
  expect(disabled.ok).toBe(false);
  expect(disabled.error).toContain('MICA_AGENT_WAKE_PROXY');

  const down = await wakeNode.pushWakeConfigToNode(node, {
    now: NOW + 3000,
    env: ENV,
    fetchImpl: (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch,
  });
  expect(down.ok).toBe(false);
});

test('verify: agent-signed request accepted (interop), tamper/replay/stale/wrong-node rejected', () => {
  wakeNode.resetWakeCallbackReplayCache();
  const serviceId = insertService({ hostname: 'verify.example.test' });

  const good = signedRequest(serviceId);
  const verified = wakeNode.verifyAgentWakeRequest(good.body, good.headers, NOW);
  expect(verified.ok).toBe(true);
  if (verified.ok) expect(verified.serviceId).toBe(serviceId);

  // Replay of the exact same signed request.
  const replay = wakeNode.verifyAgentWakeRequest(good.body, good.headers, NOW);
  expect(replay).toMatchObject({ ok: false, status: 401 });

  // Tampered body (swap in another service) breaks the signature.
  const other = insertService({ hostname: 'verify2.example.test' });
  const tampered = signedRequest(serviceId);
  const tamperedBody = tampered.body.replace(serviceId, other);
  expect(wakeNode.verifyAgentWakeRequest(tamperedBody, tampered.headers, NOW))
    .toMatchObject({ ok: false, status: 401 });

  // Wrong token.
  const wrongToken = signedRequest(serviceId, { token: 'c'.repeat(48) });
  expect(wakeNode.verifyAgentWakeRequest(wrongToken.body, wrongToken.headers, NOW))
    .toMatchObject({ ok: false, status: 401 });

  // Stale timestamp (outside ±120s).
  const stale = signedRequest(serviceId, { now: NOW - 121_000 });
  expect(wakeNode.verifyAgentWakeRequest(stale.body, stale.headers, NOW))
    .toMatchObject({ ok: false, status: 401 });

  // Node A cannot wake a service that lives on node B, even signed by A.
  const foreign = insertService({ hostname: 'foreign.example.test', node: otherNodeId });
  const crossNode = signedRequest(foreign);
  expect(wakeNode.verifyAgentWakeRequest(crossNode.body, crossNode.headers, NOW))
    .toMatchObject({ ok: false, status: 403 });

  // Missing headers.
  expect(wakeNode.verifyAgentWakeRequest(good.body, {
    nodeId: null, timestamp: null, nonce: null, signature: null,
  }, NOW)).toMatchObject({ ok: false, status: 401 });
});

test('handle: accepted wake runs guarded hook + pushes refreshed config; denial reason is generic', async () => {
  wakeNode.resetWakeCallbackReplayCache();
  const serviceId = insertService({ hostname: 'handle.example.test' });
  const pushes: string[] = [];
  const accepted = signedRequest(serviceId);
  const result = await wakeNode.handleAgentWakeRequest(accepted.body, accepted.headers, {
    now: NOW,
    env: ENV,
    wake: async (id, source) => {
      expect(id).toBe(serviceId);
      expect(source).toBe('agent_proxy');
      return { accepted: true, state: 'awake', etaSeconds: 25, motd: '', reason: null };
    },
    pushConfig: async (node) => { pushes.push(node.id); },
  });
  expect(result.status).toBe(200);
  expect(result.body.accepted).toBe(true);
  expect(await waitFor(() => pushes.length === 1)).toBe(true);
  expect(pushes).toEqual([nodeId]);

  const deniedReq = signedRequest(serviceId);
  const denied = await wakeNode.handleAgentWakeRequest(deniedReq.body, deniedReq.headers, {
    now: NOW,
    env: ENV,
    wake: async () => ({
      accepted: false, state: 'sleeping', etaSeconds: 0, motd: '',
      reason: 'Ví cần tối thiểu 200 ₫ để đánh thức.',
    }),
    pushConfig: async () => {},
  });
  expect(denied.status).toBe(409);
  // Bughunt14: financial denial detail must not reach the player.
  expect(denied.body.reason).not.toContain('Ví');
  expect(denied.body.reason).toContain('chưa đánh thức được');
});

test('handle: per-service rate limit caps wake floods', async () => {
  wakeNode.resetWakeCallbackReplayCache();
  const serviceId = insertService({ hostname: 'flood.example.test' });
  let wakeCalls = 0;
  const deps = {
    now: NOW,
    env: ENV,
    wake: async () => {
      wakeCalls++;
      return { accepted: false, state: 'sleeping' as const, etaSeconds: 0, motd: '', reason: 'no' };
    },
    pushConfig: async () => {},
  };
  let limited = 0;
  // Per service+IP limit is 10/min; the 11th must be 429 without waking.
  for (let i = 0; i < 12; i++) {
    const req = signedRequest(serviceId);
    const result = await wakeNode.handleAgentWakeRequest(req.body, req.headers, deps);
    if (result.status === 429) limited++;
  }
  expect(wakeCalls).toBe(10);
  expect(limited).toBe(2);
});

test('e2e mock panel+agent: config push, MOTD, signed wake callback, byte replay + splice', async () => {
  const { WakeProxyManager, createPanelWakeRequester, normalizeWakeConfig, encodePacket, encodeMcString, encodeVarInt } =
    await import('../../agent/wake-proxy');
  const { createServer, connect } = await import('node:net');
  wakeNode.resetWakeCallbackReplayCache();

  // Free ports for the wake listener and the (not yet started) backend.
  // Bughunt28 flake (comp7 full suite): freePort() releases the port
  // before the manager binds it, so the mock panel's Bun.serve({port:0})
  // or a parallel test's ephemeral allocation could grab wakePort in
  // between -> listener EADDRINUSE -> pushed.ok=false at the first
  // expect. Ports are therefore mutually excluded, the panel is created
  // before the push (below), and the initial push retries on a fresh
  // port when the listener bind loses the race.
  const freePort = async (exclude: number[] = []) => {
    for (;;) {
      const srv = createServer();
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      await new Promise<void>((r) => srv.close(() => r()));
      if (port && !exclude.includes(port)) return port;
    }
  };
  let wakePort = await freePort();
  let backendPort = await freePort([wakePort]);
  const serviceId = insertService({
    hostname: 'e2e.example.test', state: 'sleeping', publishedPort: backendPort,
  });

  // Mock panel HTTP endpoint running the real callback handler; the fake
  // wake hook "starts the container" (echo backend) + flips DB state.
  let backend: ReturnType<typeof createServer> | null = null;
  const node = database().query<import('../shop').InfraNode, [string]>(
    'SELECT * FROM infra_nodes WHERE id = ?').get(nodeId)!;
  const manager: InstanceType<typeof WakeProxyManager> = new WakeProxyManager({
    listenHost: '127.0.0.1',
    pollMs: 25,
    holdTimeoutMs: 15_000,
    requestWake: createPanelWakeRequester({
      agentToken: TOKEN,
      getConfig: (): ReturnType<InstanceType<typeof WakeProxyManager>['currentConfig']> => manager.currentConfig(),
    }),
  });
  const pushShim = async (_url: string, init: RequestInit) => {
    const result = await manager.applyConfig(normalizeWakeConfig(JSON.parse(String(init.body))));
    return Response.json({ ok: result.applied, wake: result.status });
  };
  const panel = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      const result = await wakeNode.handleAgentWakeRequest(await req.text(), {
        nodeId: req.headers.get('x-mica-node-id'),
        timestamp: req.headers.get('x-mica-timestamp'),
        nonce: req.headers.get('x-mica-nonce'),
        signature: req.headers.get('x-mica-signature'),
      }, {
        env: { MICAHOST_WAKE_MODE: 'node' },
        wake: async () => {
          // Same released-port race as wakePort: if backendPort was
          // grabbed while sleeping, take a fresh port and persist it so
          // the push-after-wake config carries the real backend port
          // (the agent re-reads the live entry while holding the login).
          for (let attempt = 0; ; attempt++) {
            backend = createServer((socket) => {
              socket.on('data', (chunk: Buffer) => socket.write(chunk));
              socket.on('error', () => {});
            });
            const listened = await new Promise<boolean>((r) => {
              backend!.once('error', () => r(false));
              backend!.listen(backendPort, '127.0.0.1', () => r(true));
            });
            if (listened) break;
            if (attempt >= 7) throw new Error(`backend port ${backendPort} unavailable`);
            backendPort = await freePort([wakePort, panel.port ?? 0]);
            database().query('UPDATE services SET published_host_port = ? WHERE id = ?')
              .run(backendPort, serviceId);
          }
          database().query("UPDATE service_sleep_settings SET state = 'awake' WHERE service_id = ?")
            .run(serviceId);
          return { accepted: true, state: 'awake', etaSeconds: 25, motd: '', reason: null };
        },
        pushConfig: (n) => wakeNode.pushWakeConfigToNode(n, {
          env: { MICAHOST_ORIGIN: `http://127.0.0.1:${panel.port}`, MICAHOST_WAKE_NODE_PORT: String(wakePort), MICAHOST_WAKE_MODE: 'node' },
          fetchImpl: pushShim as unknown as typeof fetch,
        }),
      });
      return Response.json(result.body, { status: result.status });
    },
  });

  try {
    const env = {
      MICAHOST_ORIGIN: `http://127.0.0.1:${panel.port}`,
      MICAHOST_WAKE_NODE_PORT: String(wakePort),
      MICAHOST_WAKE_MODE: 'node',
    };
    let pushed = await wakeNode.pushWakeConfigToNode(node, {
      env, fetchImpl: pushShim as unknown as typeof fetch,
    });
    for (let attempt = 0; !pushed.ok && /listener|EADDRINUSE|EACCES/.test(pushed.error ?? '') && attempt < 7; attempt++) {
      wakePort = await freePort([backendPort, panel.port ?? 0]);
      env.MICAHOST_WAKE_NODE_PORT = String(wakePort);
      pushed = await wakeNode.pushWakeConfigToNode(node, {
        env, fetchImpl: pushShim as unknown as typeof fetch,
      });
    }
    expect(pushed.error).toBeNull();
    expect(pushed.ok).toBe(true);
    expect(manager.status().sleeping).toBeGreaterThanOrEqual(1);

    const handshake = (nextState: number) => {
      const port = Buffer.alloc(2);
      port.writeUInt16BE(25565);
      return encodePacket(0x00, Buffer.concat([
        encodeVarInt(767), encodeMcString('e2e.example.test'), port, encodeVarInt(nextState),
      ]));
    };
    // Read until the expected bytes arrive (fragmentation-safe), not a
    // fixed window: the old 100ms-after-first-chunk resolve could cut a
    // fragmented echo, and 3s total was shorter than the hold timeout
    // under load. Deadline stays inside the 30s test timeout.
    const readUntil = (socket: InstanceType<typeof import('node:net').Socket>,
      pred: (buf: Buffer) => boolean, ms = 12_000) =>
      new Promise<Buffer>((resolve) => {
        let buf = Buffer.alloc(0);
        const done = () => { clearTimeout(timer); resolve(buf); };
        const timer = setTimeout(done, ms);
        socket.on('data', (chunk: Buffer) => {
          buf = Buffer.concat([buf, chunk]);
          if (pred(buf)) done();
        });
        socket.on('close', done);
        socket.on('error', done);
      });

    // Status ping: sleeping MOTD, backend still down, no wake yet.
    const ping = connect(wakePort, '127.0.0.1');
    await new Promise<void>((r) => ping.once('connect', r));
    ping.write(Buffer.concat([handshake(1), encodePacket(0x00)]));
    const motd = await readUntil(ping, (b) => b.toString('utf8').includes('đang ngủ'));
    expect(motd.toString('utf8')).toContain('đang ngủ');
    ping.destroy();
    expect(backend).toBeNull();

    // Login: held, signed callback wakes, bytes replayed to backend.
    const login = connect(wakePort, '127.0.0.1');
    await new Promise<void>((r) => login.once('connect', r));
    const loginBytes = encodePacket(0x00, encodeMcString('Steve'));
    login.write(Buffer.concat([handshake(2), loginBytes]));
    const echoed = await readUntil(login, (b) => b.includes(loginBytes));
    expect(echoed.includes(loginBytes)).toBe(true);
    expect(backend).not.toBeNull();
    login.destroy();

    // Push-after-wake flipped the agent-side state to awake (fire-and-
    // forget push: poll, do not sleep a fixed 100ms).
    const flipped = await waitFor(() =>
      manager.currentConfig()?.services.find((s) => s.serviceId === serviceId)?.state === 'awake');
    expect(flipped).toBe(true);
    expect(manager.status().wakeAccepted).toBe(1);
  } finally {
    panel.stop(true);
    await manager.close();
    if (backend) await new Promise<void>((r) => backend!.close(() => r()));
  }
});

test('M1: agent wake callback is origin-exempt server-to-server, exact path only', async () => {
  const mw = await import('../../src/lib/middleware-account');
  expect(mw.isAgentWakeCallbackPath('/api/agent/wake')).toBe(true);
  expect(mw.isAgentWakeCallbackPath('/api/agent/wake/')).toBe(true);
  expect(mw.isAgentWakeCallbackPath('/api/agent/wake/extra')).toBe(false);
  expect(mw.isAgentWakeCallbackPath('/api/agent')).toBe(false);
  expect(mw.isServerToServerCallbackPath('/api/agent/wake')).toBe(true);
  expect(mw.isServerToServerCallbackPath('/api/payments/card/callback')).toBe(true);
  expect(mw.isServerToServerCallbackPath('/api/auth/login')).toBe(false);
  expect(mw.pathNeedsAccount('/api/agent/wake', true)).toBe(false);
});

test('M2: wakeMode off/panel blocks callback, config push and sync', async () => {
  wakeNode.resetWakeCallbackReplayCache();
  const serviceId = insertService({ hostname: 'mode-gate.example.test' });
  const node = database().query<import('../shop').InfraNode, [string]>(
    'SELECT * FROM infra_nodes WHERE id = ?').get(nodeId)!;
  for (const mode of ['off', 'panel']) {
    let wakeCalls = 0;
    let pushCalls = 0;
    const req = signedRequest(serviceId);
    const result = await wakeNode.handleAgentWakeRequest(req.body, req.headers, {
      now: NOW,
      env: { ...ENV, MICAHOST_WAKE_MODE: mode },
      wake: async () => {
        wakeCalls++;
        return { accepted: true, state: 'awake', etaSeconds: 25, motd: '', reason: null };
      },
      pushConfig: async () => { pushCalls++; },
    });
    expect(result.status).toBe(409);
    expect(result.body.accepted).toBe(false);
    expect(result.body.error).toContain(mode);
    expect(wakeCalls).toBe(0);
    expect(pushCalls).toBe(0);

    let fetchCalls = 0;
    const pushed = await wakeNode.pushWakeConfigToNode(node, {
      now: NOW,
      env: { ...ENV, MICAHOST_WAKE_MODE: mode },
      fetchImpl: (async () => { fetchCalls++; return Response.json({ ok: true }); }) as unknown as typeof fetch,
    });
    expect(pushed.ok).toBe(false);
    expect(pushed.error).toContain('not node');
    expect(fetchCalls).toBe(0);
    expect(await wakeNode.syncWakeConfigs({ env: { ...ENV, MICAHOST_WAKE_MODE: mode } })).toEqual([]);
  }
});

test('M3: panel treats agent ok:false / listener errors / rejected as push failure', async () => {
  const node = database().query<import('../shop').InfraNode, [string]>(
    'SELECT * FROM infra_nodes WHERE id = ?').get(nodeId)!;
  const pushWith = (body: unknown, status = 200) => wakeNode.pushWakeConfigToNode(node, {
    now: NOW + 5000,
    env: ENV,
    fetchImpl: (async () => typeof body === 'string'
      ? new Response(body, { status })
      : Response.json(body, { status })) as unknown as typeof fetch,
  });
  const stale = await pushWith({ ok: false, applied: false, reason: 'stale version', wake: { listeners: [] } });
  expect(stale.ok).toBe(false);
  expect(stale.error).toContain('stale version');
  expect(stale.error).toContain('clock');

  const listener = await pushWith({
    ok: false, applied: true, reason: 'wake listener failed: :25565 EADDRINUSE',
    wake: { listeners: [{ port: 25565, services: 3, error: 'EADDRINUSE' }] },
  });
  expect(listener.ok).toBe(false);
  expect(listener.error).toContain('EADDRINUSE');

  // Even an ok:true body carrying listener errors is a failure.
  const sneaky = await pushWith({
    ok: true, wake: { listeners: [{ port: 25565, services: 1, error: 'EACCES' }] },
  });
  expect(sneaky.ok).toBe(false);
  expect(sneaky.error).toContain('EACCES');

  const rejected = await pushWith({
    ok: true,
    rejected: [{ serviceId: 'svc-bad', reason: 'invalid hostname for svc-bad' }],
    wake: { listeners: [{ port: 25565, services: 1, error: null }] },
  });
  expect(rejected.ok).toBe(false);
  expect(rejected.rejected).toEqual([{ serviceId: 'svc-bad', reason: 'invalid hostname for svc-bad' }]);

  const nonJson = await pushWith('<html>proxy error</html>');
  expect(nonJson.ok).toBe(false);
  expect(nonJson.error).toContain('not JSON');
});

test('M4/M5: build excludes bad hostname, caps at 512, expired-monthly is unavailable', () => {
  const bad = insertService({ hostname: 'bad_host.example.test' });
  const good = insertService({ hostname: 'still-good.example.test' });
  const expired = insertService({
    hostname: 'expired.example.test', state: 'awake', expiresAt: NOW - 1000,
  });
  const payByPlayExpired = insertService({
    hostname: 'pbp.example.test', state: 'awake', expiresAt: NOW - 1000, billingType: 'pay_by_play',
  });
  const config = wakeNode.buildWakeConfigForNode(nodeId, { now: NOW, env: ENV })!;
  const byId = new Map(config.services.map((x) => [x.serviceId, x]));
  expect(byId.has(bad)).toBe(false);
  expect(byId.get(good)?.state).toBe('sleeping');
  expect(byId.get(expired)?.state).toBe('unavailable');
  expect(byId.get(payByPlayExpired)?.state).toBe('awake');
  expect(config.services.length).toBeLessThanOrEqual(wakeNode.WAKE_MAX_SERVICES_PER_NODE);

  // Cap isolation on a fresh node: 513 sleep-enabled services -> 512
  // routed, the 513th (hostname order) excluded, node not frozen.
  const capNodeId = crypto.randomUUID();
  database().query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, enabled, created_at, updated_at)
    VALUES (?, 'cap-node', 'mica-agent', 'https://cap.example.test', ?, 1, 0, 0)`).run(capNodeId, TOKEN);
  const ids: string[] = [];
  const insertMany = database().transaction(() => {
    for (let i = 0; i < 513; i++) {
      ids.push(insertService({
        hostname: `cap-${String(i).padStart(3, '0')}.example.test`, node: capNodeId,
      }));
    }
  });
  insertMany();
  const capped = wakeNode.buildWakeConfigForNode(capNodeId, { now: NOW, env: ENV })!;
  expect(capped.services).toHaveLength(512);
  expect(capped.services.some((x) => x.serviceId === ids[512])).toBe(false);
  expect(capped.services.some((x) => x.serviceId === ids[0])).toBe(true);
});

test('pushWakeConfigToNode refuses metadata / plain-http public endpoint without fetching', async () => {
  const node = database().query<import('../shop').InfraNode, [string]>(
    'SELECT * FROM infra_nodes WHERE id = ?').get(nodeId)!;
  for (const endpoint of [
    'https://169.254.169.254',
    'https://metadata.google.internal',
    'http://node.example.test:9710',
    'https://user:pass@node.example.test',
  ]) {
    let fetched = false;
    const result = await wakeNode.pushWakeConfigToNode(
      { ...node, endpoint },
      {
        now: NOW + 4000,
        env: ENV,
        fetchImpl: (async () => {
          fetched = true;
          return Response.json({ ok: true });
        }) as unknown as typeof fetch,
      },
    );
    expect(result.ok).toBe(false);
    expect(result.error).toContain('invalid agent endpoint');
    expect(fetched).toBe(false);
  }
  // Private http stays allowed (fetch is attempted).
  let fetched = false;
  const ok = await wakeNode.pushWakeConfigToNode(
    { ...node, endpoint: 'http://192.168.1.10:9710' },
    {
      now: NOW + 5000,
      env: ENV,
      fetchImpl: (async () => {
        fetched = true;
        return Response.json({ ok: true });
      }) as unknown as typeof fetch,
    },
  );
  expect(fetched).toBe(true);
  expect(ok.ok).toBe(true);
});
