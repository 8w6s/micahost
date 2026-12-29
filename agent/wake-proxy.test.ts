import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { createServer, connect, type Server, type Socket } from 'node:net';
import {
  WakeConfigError,
  WakeProxyManager,
  buildWakeCallbackRequest,
  createPanelWakeRequester,
  encodeMcString,
  encodePacket,
  encodeVarInt,
  isLocalBackendHost,
  normalizeWakeConfig,
  normalizeWakeConfigWithReport,
  parseWakePacket,
  signWakeCallback,
  validPanelCallbackUrl,
  type WakeConfig,
  type WakeDecision,
} from './wake-proxy';

const closers: Array<() => Promise<void>> = [];
afterAll(async () => { for (const close of closers) await close(); });

function handshakePacket(address: string, nextState: number, protocol = 767): Buffer {
  const port = Buffer.alloc(2);
  port.writeUInt16BE(25565);
  return encodePacket(0x00, Buffer.concat([
    encodeVarInt(protocol), encodeMcString(address), port, encodeVarInt(nextState),
  ]));
}

function clientSocket(port: number): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

function readUntil(socket: Socket, predicate: (buf: Buffer) => boolean, timeoutMs = 5000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => { cleanup(); reject(new Error(`timeout, got ${buf.length} bytes`)); }, timeoutMs);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (predicate(buf)) { cleanup(); resolve(buf); }
    };
    const onClose = () => { cleanup(); resolve(buf); };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('close', onClose);
    };
    socket.on('data', onData);
    socket.on('close', onClose);
  });
}

/** Mock Minecraft backend: echoes everything it receives. */
async function mockBackend(): Promise<{ server: Server; port: number; received: Buffer[] }> {
  const received: Buffer[] = [];
  const server = createServer((socket) => {
    socket.on('data', (chunk: Buffer) => { received.push(chunk); socket.write(chunk); });
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  closers.push(() => new Promise<void>((done) => server.close(() => done())));
  return { server, port, received };
}

function config(overrides: Partial<WakeConfig> = {}, service: Record<string, unknown> = {}): WakeConfig {
  return normalizeWakeConfig({
    version: 1,
    nodeId: 'node-1',
    panelCallbackUrl: 'https://panel.example.test/api/agent/wake',
    listenPort: 25565,
    ...overrides,
    services: [{
      serviceId: 'svc-1',
      hostname: 'smp.example.test',
      productName: 'SMP Bạn Bè',
      motd: '§eSMP Bạn Bè đang ngủ\n§7Vào game để đánh thức',
      backendHost: '127.0.0.1',
      backendPort: null,
      state: 'sleeping',
      ...service,
    }],
  });
}

/** Grab a free port by binding and releasing one. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

async function managerWith(
  requestWake: (svc: unknown, ctx: unknown) => Promise<WakeDecision>,
  cfg: WakeConfig,
  opts: Record<string, unknown> = {},
) {
  const manager = new WakeProxyManager({
    requestWake: requestWake as never,
    listenHost: '127.0.0.1',
    pollMs: 25,
    holdTimeoutMs: 3000,
    handshakeTimeoutMs: 2000,
    ...opts,
  });
  closers.push(() => manager.close());
  const result = await manager.applyConfig(cfg);
  expect(result.applied).toBe(true);
  return manager;
}

describe('normalizeWakeConfig', () => {
  test('accepts a panel snapshot and defaults backend/version fields', () => {
    const cfg = config({ listenPort: 25565 });
    expect(cfg.services[0].backendHost).toBe('127.0.0.1');
    expect(cfg.services[0].maxPlayers).toBe(20);
    expect(cfg.services[0].versionName).toContain('Micahost');
  });

  test('M4: bad services are isolated + reported, snapshot-level errors still throw', () => {
    // Public backend host (open relay) drops only that service.
    const relay = normalizeWakeConfigWithReport({
      version: 1, nodeId: 'n', panelCallbackUrl: 'https://panel.example.test/x',
      services: [
        { serviceId: 'evil', hostname: 'evil.example.test', state: 'sleeping', backendHost: '8.8.8.8', backendPort: 20001 },
        { serviceId: 'good', hostname: 'good.example.test', state: 'sleeping', backendPort: 20002 },
      ],
    });
    expect(relay.config.services.map((x) => x.serviceId)).toEqual(['good']);
    expect(relay.rejected).toHaveLength(1);
    expect(relay.rejected[0].serviceId).toBe('evil');
    expect(relay.rejected[0].reason).toContain('loopback/private');
    // Bad callback URL is snapshot-level: still all-or-nothing.
    expect(() => normalizeWakeConfig({
      version: 1, nodeId: 'n', panelCallbackUrl: 'http://panel.example.test/api/agent/wake', services: [],
    })).toThrow(WakeConfigError);
    // Duplicate route: first wins, second reported (panel excludes both
    // before pushing; agent never guesses between claimants it keeps).
    const dup = normalizeWakeConfigWithReport({
      version: 1, nodeId: 'n', panelCallbackUrl: 'https://panel.example.test/x',
      services: [
        { serviceId: 'a', hostname: 'smp.example.test', state: 'sleeping', backendPort: 20001 },
        { serviceId: 'b', hostname: 'SMP.example.test.', state: 'sleeping', backendPort: 20002 },
        { serviceId: 'c', hostname: 'bad_host.example.test', state: 'sleeping', backendPort: 20003 },
      ],
    });
    expect(dup.config.services.map((x) => x.serviceId)).toEqual(['a']);
    expect(dup.rejected.map((r) => r.serviceId)).toEqual(['b', 'c']);
    expect(dup.rejected[0].reason).toContain('duplicate hostname');
    expect(dup.rejected[1].reason).toContain('invalid hostname');
    expect(isLocalBackendHost('172.17.0.1')).toBe(true);
    expect(isLocalBackendHost('172.32.0.1')).toBe(false);
    expect(validPanelCallbackUrl('http://127.0.0.1:4321/api/agent/wake')).toBe(true);
    expect(validPanelCallbackUrl('https://user:pass@panel.example.test/x')).toBe(false);
  });

  test('M4: 513th service is dropped + reported, first 512 apply; motd capped', () => {
    const many = Array.from({ length: 513 }, (_, i) => ({
      serviceId: `svc-${i}`, hostname: `s${i}.example.test`, state: 'sleeping', backendPort: 20001,
    }));
    const result = normalizeWakeConfigWithReport({
      version: 1, nodeId: 'n', panelCallbackUrl: 'https://panel.example.test/x', services: many,
    });
    expect(result.config.services).toHaveLength(512);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].serviceId).toBe('svc-512');
    expect(result.rejected[0].reason).toContain('512');
    const cfg = config({ listenPort: 25565 }, { motd: 'x'.repeat(900) });
    expect(cfg.services[0].motd.length).toBe(512);
  });
});

describe('signed callback', () => {
  test('signature covers timestamp, nonce and body (tamper-evident)', () => {
    const { body, headers } = buildWakeCallbackRequest({
      agentToken: 'a'.repeat(40), nodeId: 'node-1', serviceId: 'svc-1',
      playerIp: '1.2.3.4', hostname: 'smp.example.test', now: 1_700_000_000_000, nonce: 'abc123',
    });
    expect(headers['x-mica-signature']).toBe(
      signWakeCallback('a'.repeat(40), body, 1_700_000_000_000, 'abc123'),
    );
    // Any tampering changes the signature.
    expect(signWakeCallback('a'.repeat(40), body.replace('svc-1', 'svc-2'), 1_700_000_000_000, 'abc123'))
      .not.toBe(headers['x-mica-signature']);
    expect(signWakeCallback('b'.repeat(40), body, 1_700_000_000_000, 'abc123'))
      .not.toBe(headers['x-mica-signature']);
    expect(signWakeCallback('a'.repeat(40), body, 1_700_000_001_000, 'abc123'))
      .not.toBe(headers['x-mica-signature']);
  });

  test('panel requester posts signed body, parses denial, throws on transport failure', async () => {
    const cfg = config({ listenPort: 25565 });
    const seen: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const requester = createPanelWakeRequester({
      agentToken: 'a'.repeat(40),
      getConfig: () => cfg,
      fetchImpl: (async (url: string, init: RequestInit) => {
        seen.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) });
        return Response.json({ accepted: false, reason: 'Ví không đủ.' }, { status: 409 });
      }) as unknown as typeof fetch,
    });
    const decision = await requester(cfg.services[0], { playerIp: '1.2.3.4', hostname: 'smp.example.test' });
    expect(decision).toEqual({ accepted: false, reason: 'Ví không đủ.' });
    expect(seen[0].url).toBe('https://panel.example.test/api/agent/wake');
    expect(seen[0].headers['x-mica-node-id']).toBe('node-1');
    expect(seen[0].headers['x-mica-signature']).toBe(signWakeCallback(
      'a'.repeat(40), seen[0].body,
      Number(seen[0].headers['x-mica-timestamp']), seen[0].headers['x-mica-nonce'],
    ));

    const down = createPanelWakeRequester({
      agentToken: 'a'.repeat(40),
      getConfig: () => cfg,
      fetchImpl: (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch,
    });
    await expect(down(cfg.services[0], { playerIp: '1.2.3.4', hostname: 'smp.example.test' }))
      .rejects.toThrow('ECONNREFUSED');
  });
});

describe('WakeProxyManager', () => {
  test('status ping while sleeping serves MOTD + pong and never requests wake', async () => {
    const port = await freePort();
    let wakeCalls = 0;
    await managerWith(async () => { wakeCalls++; return { accepted: true, reason: null }; },
      config({ listenPort: port }));
    const socket = await clientSocket(port);
    socket.write(Buffer.concat([
      handshakePacket('smp.example.test', 1),
      encodePacket(0x00),
    ]));
    const response = await readUntil(socket, (buf) => {
      try { return parseWakePacket(buf) !== null; } catch { return false; }
    });
    const packet = parseWakePacket(response)!;
    expect(packet.id).toBe(0x00);
    expect(packet.payload.toString('utf8')).toContain('đang ngủ');
    expect(packet.payload.toString('utf8')).toContain('"online":0');
    const pingPayload = Buffer.alloc(8);
    pingPayload.writeBigInt64BE(123456789n);
    socket.write(encodePacket(0x01, pingPayload));
    const pong = await readUntil(socket, (buf) => buf.length >= 10);
    expect(pong.includes(pingPayload)).toBe(true);
    socket.destroy();
    expect(wakeCalls).toBe(0);
  });

  test('login while sleeping: one deduped wake for concurrent joins, bytes replayed + spliced', async () => {
    const backend = await mockBackend();
    const port = await freePort();
    let wakeCalls = 0;
    let releaseWake!: () => void;
    const gate = new Promise<void>((resolve) => { releaseWake = resolve; });
    const manager = await managerWith(async () => {
      wakeCalls++;
      await gate;
      return { accepted: true, reason: null };
    }, config({ listenPort: port }, { backendPort: backend.port }));

    const loginBytes = encodePacket(0x00, encodeMcString('Steve'));
    const clients = await Promise.all([clientSocket(port), clientSocket(port), clientSocket(port)]);
    for (const client of clients) {
      client.write(Buffer.concat([handshakePacket('smp.example.test', 2), loginBytes]));
    }
    // All three held behind a single panel callback.
    await new Promise((r) => setTimeout(r, 150));
    expect(wakeCalls).toBe(1);
    expect(manager.status().heldLogins).toBe(3);
    releaseWake();
    for (const client of clients) {
      const echoed = await readUntil(client, (buf) => buf.includes(loginBytes));
      expect(echoed.includes(handshakePacket('smp.example.test', 2))).toBe(true);
      client.destroy();
    }
    expect(manager.status().wakeAccepted).toBe(1);
  });

  test('panel denial kicks with the panel reason; denial is briefly cached', async () => {
    const port = await freePort();
    let wakeCalls = 0;
    await managerWith(async () => {
      wakeCalls++;
      return { accepted: false, reason: 'Ví cần tối thiểu 200 ₫ để đánh thức.' };
    }, config({ listenPort: port }, { backendPort: 20001 }));
    for (let i = 0; i < 2; i++) {
      const socket = await clientSocket(port);
      socket.write(handshakePacket('smp.example.test', 2));
      const kicked = await readUntil(socket, (buf) => buf.length > 0);
      expect(kicked.toString('utf8')).toContain('Ví cần tối thiểu');
      socket.destroy();
    }
    expect(wakeCalls).toBe(1); // second login served from denial cooldown
  });

  test('panel unreachable: login fails closed with clear kick, MOTD still served', async () => {
    const port = await freePort();
    const manager = await managerWith(async () => { throw new Error('ECONNREFUSED'); },
      config({ listenPort: port }, { backendPort: 20001 }));
    const socket = await clientSocket(port);
    socket.write(handshakePacket('smp.example.test', 2));
    const kicked = await readUntil(socket, (buf) => buf.length > 0);
    expect(kicked.toString('utf8')).toContain('chưa liên lạc được');
    socket.destroy();
    expect(manager.status().wakeErrors).toBe(1);
    // MOTD path does not depend on the panel.
    const ping = await clientSocket(port);
    ping.write(Buffer.concat([handshakePacket('smp.example.test', 1), encodePacket(0x00)]));
    const motd = await readUntil(ping, (buf) => buf.length > 0);
    expect(motd.toString('utf8')).toContain('đang ngủ');
    ping.destroy();
  });

  test('awake service splices without wake; unknown hostname is dropped', async () => {
    const backend = await mockBackend();
    const port = await freePort();
    let wakeCalls = 0;
    await managerWith(async () => { wakeCalls++; return { accepted: true, reason: null }; },
      config({ listenPort: port }, { backendPort: backend.port, state: 'awake' }));
    const socket = await clientSocket(port);
    const hs = handshakePacket('smp.example.test', 2);
    socket.write(hs);
    const echoed = await readUntil(socket, (buf) => buf.length >= hs.length);
    expect(echoed.subarray(0, hs.length).equals(hs)).toBe(true);
    socket.destroy();

    const stranger = await clientSocket(port);
    stranger.write(handshakePacket('other.example.test', 2));
    const closed = await readUntil(stranger, () => false, 1500);
    expect(closed.length).toBe(0);
    stranger.destroy();
    expect(wakeCalls).toBe(0);
  });

  test('per-service listenPort routes IP:port joins without hostname match', async () => {
    const backend = await mockBackend();
    const shared = await freePort();
    const dedicated = await freePort();
    await managerWith(async () => ({ accepted: true, reason: null }),
      config({ listenPort: shared }, {
        backendPort: backend.port, state: 'awake', listenPort: dedicated,
      }));
    const socket = await clientSocket(dedicated);
    const hs = handshakePacket('203.0.113.9', 2);
    socket.write(hs);
    const echoed = await readUntil(socket, (buf) => buf.length >= hs.length);
    expect(echoed.subarray(0, hs.length).equals(hs)).toBe(true);
    socket.destroy();
  });

  test('config push updates state live; stale version rejected; removal closes route', async () => {
    const backend = await mockBackend();
    const port = await freePort();
    let wakeCalls = 0;
    const manager = await managerWith(async () => {
      wakeCalls++;
      return { accepted: false, reason: 'no' };
    }, config({ version: 5, listenPort: port }, { backendPort: backend.port }));

    const stale = await manager.applyConfig(
      config({ version: 4, listenPort: port }, { backendPort: backend.port, state: 'awake' }));
    expect(stale.applied).toBe(false);

    const updated = await manager.applyConfig(
      config({ version: 6, listenPort: port }, { backendPort: backend.port, state: 'awake' }));
    expect(updated.applied).toBe(true);
    const socket = await clientSocket(port);
    const hs = handshakePacket('smp.example.test', 2);
    socket.write(hs);
    await readUntil(socket, (buf) => buf.length >= hs.length);
    socket.destroy();
    expect(wakeCalls).toBe(0);

    // Removing every service closes the listener entirely.
    await manager.applyConfig(normalizeWakeConfig({
      version: 7, nodeId: 'node-1',
      panelCallbackUrl: 'https://panel.example.test/api/agent/wake',
      listenPort: port, services: [],
    }));
    expect(manager.status().listeners).toEqual([]);
    await expect(clientSocket(port)).rejects.toThrow();
  });

  test('hold buffer cap destroys flooding login; held-per-service cap enforced', async () => {
    const port = await freePort();
    let releaseWake!: () => void;
    const gate = new Promise<void>((resolve) => { releaseWake = resolve; });
    await managerWith(async () => {
      await gate;
      return { accepted: false, reason: 'no' };
    }, config({ listenPort: port }, { backendPort: 20001 }),
    { maxHoldBytes: 4096, maxHeldPerService: 2 });

    const flood = await clientSocket(port);
    flood.write(handshakePacket('smp.example.test', 2));
    await new Promise((r) => setTimeout(r, 50));
    flood.write(Buffer.alloc(8192, 0x61));
    const closed = await readUntil(flood, () => false, 1500);
    expect(closed.length).toBe(0); // destroyed, no kick packet
    flood.destroy();

    const held1 = await clientSocket(port);
    held1.write(handshakePacket('smp.example.test', 2));
    const held2 = await clientSocket(port);
    held2.write(handshakePacket('smp.example.test', 2));
    await new Promise((r) => setTimeout(r, 50));
    const overCap = await clientSocket(port);
    overCap.write(handshakePacket('smp.example.test', 2));
    const overClosed = await readUntil(overCap, () => false, 1500);
    expect(overClosed.length).toBe(0);
    overCap.destroy();
    releaseWake();
    held1.destroy();
    held2.destroy();
  });

  test('accepted wake but backend never comes up: kick after hold timeout', async () => {
    const port = await freePort();
    await managerWith(async () => ({ accepted: true, reason: null }),
      config({ listenPort: port }, { backendPort: 20001 }),
      { holdTimeoutMs: 300 });
    const socket = await clientSocket(port);
    socket.write(handshakePacket('smp.example.test', 2));
    const kicked = await readUntil(socket, (buf) => buf.length > 0);
    expect(kicked.toString('utf8')).toContain('đang thức dậy');
    socket.destroy();
  });

  test('unknown backend port is never guessed: login held then kicked, no splice', async () => {
    const port = await freePort();
    await managerWith(async () => ({ accepted: true, reason: null }),
      config({ listenPort: port }, { backendPort: null }),
      { holdTimeoutMs: 300 });
    const socket = await clientSocket(port);
    socket.write(handshakePacket('smp.example.test', 2));
    const kicked = await readUntil(socket, (buf) => buf.length > 0);
    expect(kicked.toString('utf8')).toContain('đang thức dậy');
    socket.destroy();
  });

  test('M5: unavailable (suspended/expired) kicks and never splices, status stays local', async () => {
    const backend = await mockBackend();
    const port = await freePort();
    let wakeCalls = 0;
    await managerWith(async () => { wakeCalls++; return { accepted: true, reason: null }; },
      config({ listenPort: port }, { backendPort: backend.port, state: 'unavailable' }));
    const socket = await clientSocket(port);
    socket.write(handshakePacket('smp.example.test', 2));
    const kicked = await readUntil(socket, (buf) => buf.length > 0);
    expect(kicked.toString('utf8')).toContain('không khả dụng');
    socket.destroy();
    // Status ping is answered locally, not spliced to the still-up backend.
    const ping = await clientSocket(port);
    ping.write(Buffer.concat([handshakePacket('smp.example.test', 1), encodePacket(0x00)]));
    const motd = await readUntil(ping, (buf) => buf.length > 0);
    expect(motd.toString('utf8')).toContain('đang ngủ');
    ping.destroy();
    await new Promise((r) => setTimeout(r, 50));
    expect(backend.received).toHaveLength(0);
    expect(wakeCalls).toBe(0);
  });

  test('M3: errored listener is retried on the next apply and heals', async () => {
    const port = await freePort();
    // Occupy the wake port so the first bind fails (rollout race).
    const occupier = createServer();
    await new Promise<void>((resolve) => occupier.listen(port, '127.0.0.1', resolve));
    const manager = new WakeProxyManager({
      requestWake: async () => ({ accepted: false, reason: 'no' }),
      listenHost: '127.0.0.1', pollMs: 25, holdTimeoutMs: 1000, handshakeTimeoutMs: 1000,
    });
    closers.push(() => manager.close());
    const cfg = config({ version: 3, listenPort: port });
    const first = await manager.applyConfig(cfg);
    expect(first.applied).toBe(true);
    expect(first.status.listeners).toHaveLength(1);
    expect(first.status.listeners[0].error).toBeTruthy();
    await new Promise<void>((resolve) => occupier.close(() => resolve()));
    // Same-version identical re-push (panel retry) re-binds the listener.
    const second = await manager.applyConfig(cfg);
    expect(second.applied).toBe(true);
    expect(second.status.listeners[0].error).toBeNull();
    const socket = await clientSocket(port);
    socket.write(Buffer.concat([handshakePacket('smp.example.test', 1), encodePacket(0x00)]));
    const motd = await readUntil(socket, (buf) => buf.length > 0);
    expect(motd.toString('utf8')).toContain('đang ngủ');
    socket.destroy();
  });

  test('L8: same-version different-content snapshot is rejected', async () => {
    const backend = await mockBackend();
    const port = await freePort();
    const manager = await managerWith(async () => ({ accepted: false, reason: 'no' }),
      config({ version: 9, listenPort: port }, { backendPort: backend.port, state: 'sleeping' }));
    const conflict = await manager.applyConfig(
      config({ version: 9, listenPort: port }, { backendPort: backend.port, state: 'awake' }));
    expect(conflict.applied).toBe(false);
    expect(conflict.reason).toContain('stale version');
    expect(manager.currentConfig()!.services[0].state).toBe('sleeping');
    // Identical re-push still applies (listener retry path).
    const identical = await manager.applyConfig(
      config({ version: 9, listenPort: port }, { backendPort: backend.port, state: 'sleeping' }));
    expect(identical.applied).toBe(true);
  });
});
