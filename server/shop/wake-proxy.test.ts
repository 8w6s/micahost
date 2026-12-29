import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { createServer, connect, type Server, type Socket } from 'node:net';
import {
  buildLoginDisconnectPacket,
  encodeMcString,
  encodePacket,
  encodeVarInt,
  parseHandshake,
  parsePacket,
  resolveWakeTargetByHostname,
  startWakeProxy,
  type WakeTarget,
} from './wake-proxy';
import { Database } from 'bun:sqlite';
import {
  createWakeToken,
  discordWakeWebhookUrl,
  revokeWakeLinks,
  rotateWakeLink,
  sendDiscordWakeWebhook,
  verifyWakeToken,
  wakeLinkPath,
} from './wake-link';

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
async function mockBackend(port = 0): Promise<{ server: Server; port: number; received: Buffer[] }> {
  const received: Buffer[] = [];
  const server = createServer((socket) => {
    socket.on('data', (chunk: Buffer) => { received.push(chunk); socket.write(chunk); });
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  closers.push(() => new Promise<void>((done) => server.close(() => done())));
  return { server, port: actualPort, received };
}

const target = (backendPort: number): WakeTarget => ({
  serviceId: 'svc-1', productName: 'SMP Bạn Bè', backendHost: '127.0.0.1', backendPort,
});

test('handshake framing round-trips and strips Forge markers', () => {
  const packet = handshakePacket('smp.example.vn\0FML\0', 2);
  const parsed = parseHandshake(packet);
  expect(parsed?.address).toBe('smp.example.vn');
  expect(parsed?.nextState).toBe(2);
  expect(parsed?.protocolVersion).toBe(767);
  expect(parsed?.packetBytes).toBe(packet.length);
  expect(parseHandshake(packet.subarray(0, 3))).toBeNull(); // incomplete
});

test('status ping while sleeping: sleeping MOTD + pong, backend never touched', async () => {
  const backend = await mockBackend();
  let wakeCalls = 0;
  const proxy = await startWakeProxy({
    port: 0,
    resolve: () => target(backend.port),
    getState: () => 'sleeping',
    wake: async () => { wakeCalls++; return { accepted: true, reason: null }; },
  });
  closers.push(proxy.close);

  const client = await clientSocket(proxy.port);
  client.write(Buffer.concat([handshakePacket('smp.example.vn', 1), encodePacket(0x00)]));
  const statusBuf = await readUntil(client, (buf) => parsePacket(buf) !== null);
  const status = parsePacket(statusBuf)!;
  expect(status.id).toBe(0x00);
  const jsonText = status.payload.subarray(1).toString('utf8');
  const json = JSON.parse(jsonText.slice(jsonText.indexOf('{')));
  expect(json.description.text).toContain('đang ngủ');
  expect(json.description.text).toContain('SMP Bạn Bè');
  expect(json.players.online).toBe(0);

  const pingPayload = Buffer.from([0, 0, 0, 0, 0x12, 0x34, 0x56, 0x78]);
  client.write(encodePacket(0x01, pingPayload));
  const pongBuf = await readUntil(client, (buf) => parsePacket(buf) !== null);
  const pong = parsePacket(pongBuf)!;
  expect(pong.id).toBe(0x01);
  expect(pong.payload.equals(pingPayload)).toBe(true);
  client.destroy();

  expect(wakeCalls).toBe(0); // pings never wake (and never bill)
  expect(backend.received.length).toBe(0);
});

test('login while sleeping: held, wakes, then splices with replayed bytes', async () => {
  // Backend starts "down": reserve a port, close it, bring it up on wake.
  const probe = await mockBackend();
  const backendPort = probe.port;
  await new Promise<void>((done) => probe.server.close(() => done()));

  let state: 'awake' | 'sleeping' = 'sleeping';
  let backend: Awaited<ReturnType<typeof mockBackend>> | null = null;
  const proxy = await startWakeProxy({
    port: 0,
    resolve: () => target(backendPort),
    getState: () => state,
    wake: async () => {
      // Container takes ~300ms to start accepting connections.
      setTimeout(async () => {
        backend = await mockBackend(backendPort);
        state = 'awake';
      }, 300);
      return { accepted: true, reason: null };
    },
    holdTimeoutMs: 5000,
    pollMs: 50,
  });
  closers.push(proxy.close);

  const client = await clientSocket(proxy.port);
  const loginStart = encodePacket(0x00, encodeMcString('Steve'));
  const sent = Buffer.concat([handshakePacket('smp.example.vn', 2), loginStart]);
  const startedAt = Date.now();
  client.write(sent);
  // Mock backend echoes: receiving our exact bytes back proves the splice
  // replayed the buffered handshake + login start after the hold.
  const echoed = await readUntil(client, (buf) => buf.length >= sent.length);
  expect(Date.now() - startedAt).toBeGreaterThanOrEqual(250); // was held
  expect(echoed.subarray(0, sent.length).equals(sent)).toBe(true);
  expect(backend).not.toBeNull();
  client.destroy();
});

test('login guard: refused wake returns generic disconnect, never splices', async () => {
  const backend = await mockBackend();
  const proxy = await startWakeProxy({
    port: 0,
    resolve: () => target(backend.port),
    getState: () => 'sleeping',
    wake: async () => ({ accepted: false, reason: 'Dịch vụ đang tạm ngưng nên không thể đánh thức.' }),
  });
  closers.push(proxy.close);

  const client = await clientSocket(proxy.port);
  client.write(handshakePacket('smp.example.vn', 2));
  const buf = await readUntil(client, (b) => parsePacket(b) !== null);
  const packet = parsePacket(buf)!;
  expect(packet.id).toBe(0x00); // login disconnect
  // Bughunt14: suspension/financial detail stays panel-side.
  expect(packet.payload.toString('utf8')).not.toContain('tạm ngưng');
  expect(packet.payload.toString('utf8')).toContain('chưa đánh thức được');
  expect(backend.received.length).toBe(0);
  client.destroy();
});

test('login while awake splices immediately without calling wake', async () => {
  const backend = await mockBackend();
  let wakeCalls = 0;
  const proxy = await startWakeProxy({
    port: 0,
    resolve: () => target(backend.port),
    getState: () => 'awake',
    wake: async () => { wakeCalls++; return { accepted: true, reason: null }; },
  });
  closers.push(proxy.close);

  const client = await clientSocket(proxy.port);
  const sent = handshakePacket('smp.example.vn', 2);
  client.write(sent);
  const echoed = await readUntil(client, (buf) => buf.length >= sent.length);
  expect(echoed.subarray(0, sent.length).equals(sent)).toBe(true);
  expect(wakeCalls).toBe(0);
  client.destroy();
});

test('unknown hostname is dropped', async () => {
  const proxy = await startWakeProxy({
    port: 0,
    resolve: () => null,
    getState: () => 'sleeping',
    wake: async () => ({ accepted: true, reason: null }),
  });
  closers.push(proxy.close);
  const client = await clientSocket(proxy.port);
  client.write(handshakePacket('unknown.example.vn', 1));
  const buf = await readUntil(client, () => false, 2000).catch(() => Buffer.alloc(0));
  expect(buf.length).toBe(0);
  client.destroy();
});

test('signed wake token: valid, expired, tampered, wrong secret', () => {
  const secret = 'test-secret-at-least-32-chars!!!';
  const serviceId = crypto.randomUUID();
  const now = Date.UTC(2026, 11, 26);
  const token = createWakeToken(serviceId, secret, now, 60_000);
  expect(verifyWakeToken(token, secret, now + 1000)?.serviceId).toBe(serviceId);
  expect(verifyWakeToken(token, secret, now + 61_000)).toBeNull(); // expired
  const tampered = token.slice(0, -2) + (token.endsWith('aa') ? 'bb' : 'aa');
  expect(verifyWakeToken(tampered, secret, now)).toBeNull();
  expect(verifyWakeToken(token, 'another-secret-16-chars!!', now)).toBeNull();
  expect(verifyWakeToken(token, null, now)).toBeNull(); // fail closed
  expect(verifyWakeToken('garbage', secret, now)).toBeNull();
  // Swapping the service id breaks the signature.
  const swapped = token.replace(serviceId, crypto.randomUUID());
  expect(verifyWakeToken(swapped, secret, now)).toBeNull();
  expect(wakeLinkPath(serviceId, {}, now)).toBeNull(); // no secret configured
  // M3: DB-backed link is stable across views; rotate/revoke kill old tokens.
  const db = new Database(':memory:');
  const env = { MICAHOST_WAKE_LINK_SECRET: secret };
  const path1 = wakeLinkPath(serviceId, env, now, db)!;
  expect(path1).toStartWith('/wake/v2.');
  expect(wakeLinkPath(serviceId, env, now + 1000, db)).toBe(path1);
  const token1 = path1.slice('/wake/'.length, -1);
  expect(verifyWakeToken(token1, secret, now + 1000, db)?.serviceId).toBe(serviceId);
  const path2 = rotateWakeLink(serviceId, env, now + 2000, db)!;
  expect(path2).not.toBe(path1);
  expect(verifyWakeToken(token1, secret, now + 3000, db)).toBeNull();
  const token2 = path2.slice('/wake/'.length, -1);
  expect(verifyWakeToken(token2, secret, now + 3000, db)?.serviceId).toBe(serviceId);
  revokeWakeLinks(serviceId, now + 4000, db);
  expect(verifyWakeToken(token2, secret, now + 5000, db)).toBeNull();
  // Legacy v1 stateless tokens are rejected.
  expect(verifyWakeToken(`v1.${serviceId}.${now + 60_000}.x`, secret, now, db)).toBeNull();
  db.close();
});

test('discord webhook: env-gated, validated URL, mocked fetch only', async () => {
  const info = { serviceId: 'svc-1', productName: 'SMP Bạn Bè', source: 'proxy' as const, state: 'awake' };
  let calls: Array<{ url: string; body: string }> = [];
  const fakeFetch = (async (url: string, init: { body: string }) => {
    calls.push({ url: String(url), body: init.body });
    return { ok: true };
  }) as unknown as typeof fetch;

  // Unset env: no-op, nothing sent.
  expect(await sendDiscordWakeWebhook(info, {}, fakeFetch)).toBe(false);
  expect(calls.length).toBe(0);
  // Non-Discord / non-https URLs are rejected.
  expect(discordWakeWebhookUrl({ MICAHOST_DISCORD_WAKE_WEBHOOK_URL: 'https://evil.example/api/webhooks/1/x' })).toBeNull();
  expect(discordWakeWebhookUrl({ MICAHOST_DISCORD_WAKE_WEBHOOK_URL: 'http://discord.com/api/webhooks/1/x' })).toBeNull();

  const env = { MICAHOST_DISCORD_WAKE_WEBHOOK_URL: 'https://discord.com/api/webhooks/123/abc' };
  expect(await sendDiscordWakeWebhook(info, env, fakeFetch)).toBe(true);
  expect(calls.length).toBe(1);
  expect(calls[0].url).toBe(env.MICAHOST_DISCORD_WAKE_WEBHOOK_URL);
  expect(calls[0].body).toContain('SMP Bạn Bè');
  expect(calls[0].body).toContain('wake-on-join');
  calls = [];
});

test('login disconnect packet framing', () => {
  const packet = buildLoginDisconnectPacket('Server đang ngủ');
  const parsed = parsePacket(packet)!;
  expect(parsed.id).toBe(0x00);
  expect(parsed.payload.toString('utf8')).toContain('đang ngủ');
});

test('H12: oversized hold buffering destroys the connection', async () => {
  const backend = await mockBackend();
  const proxy = await startWakeProxy({
    port: 0,
    resolve: () => target(backend.port),
    getState: () => 'sleeping',
    wake: async () => new Promise(() => {}), // never resolves: hold phase
    maxHoldBytes: 4096,
  });
  closers.push(proxy.close);
  const client = await clientSocket(proxy.port);
  const closed = new Promise<void>((done) => client.once('close', () => done()));
  client.write(handshakePacket('smp.example.vn', 2));
  await new Promise((r) => setTimeout(r, 100));
  client.write(Buffer.alloc(64 * 1024, 0x61));
  await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(new Error('not closed')), 3000))]);
  client.destroy();
});

test('H12: sleep-disabled service with backend up is proxied, not disconnected', async () => {
  const backend = await mockBackend();
  const proxy = await startWakeProxy({
    port: 0,
    resolve: () => target(backend.port),
    getState: () => 'unavailable',
    wake: async () => ({ accepted: false, reason: 'sleep disabled' }),
  });
  closers.push(proxy.close);
  const client = await clientSocket(proxy.port);
  const hs = handshakePacket('smp.example.vn', 2);
  client.write(hs);
  const echoed = await readUntil(client, (buf) => buf.length >= hs.length);
  expect(echoed.subarray(0, hs.length).equals(hs)).toBe(true);
  client.destroy();
});

test('M5: blocked (suspended/expired) kicks and never splices, status stays local', async () => {
  const backend = await mockBackend();
  const proxy = await startWakeProxy({
    port: 0,
    resolve: () => target(backend.port),
    getState: () => 'blocked',
    wake: async () => ({ accepted: true, reason: null }),
  });
  closers.push(proxy.close);
  const client = await clientSocket(proxy.port);
  client.write(handshakePacket('smp.example.vn', 2));
  const kicked = await readUntil(client, (buf) => buf.length > 0);
  expect(kicked.toString('utf8')).toContain('không khả dụng');
  client.destroy();
  const ping = await clientSocket(proxy.port);
  ping.write(Buffer.concat([handshakePacket('smp.example.vn', 1), encodePacket(0x00)]));
  const motd = await readUntil(ping, (buf) => buf.length > 0);
  expect(motd.toString('utf8')).toContain('đang ngủ');
  ping.destroy();
  await new Promise((r) => setTimeout(r, 50));
  expect(backend.received).toHaveLength(0);
});

test('H12: per-IP connection cap enforced', async () => {
  const backend = await mockBackend();
  const proxy = await startWakeProxy({
    port: 0,
    resolve: () => target(backend.port),
    getState: () => 'sleeping',
    wake: async () => ({ accepted: true, reason: null }),
    maxPerIp: 2,
  });
  closers.push(proxy.close);
  const a = await clientSocket(proxy.port);
  const b = await clientSocket(proxy.port);
  const c = await clientSocket(proxy.port);
  const cClosed = new Promise<boolean>((done) => {
    c.once('close', () => done(true));
    setTimeout(() => done(false), 1500);
  });
  expect(await cClosed).toBe(true);
  a.destroy(); b.destroy(); c.destroy();
});


test('M13: unknown backend port never connects to a guessed port', async () => {
  let resolves = 0;
  const proxy = await startWakeProxy({
    port: 0,
    resolve: () => {
      resolves += 1;
      return { serviceId: 'svc-unknown', productName: 'SMP', backendHost: '127.0.0.1', backendPort: null };
    },
    getState: () => 'sleeping',
    wake: async () => ({ accepted: true, reason: null }),
    holdTimeoutMs: 700,
    pollMs: 100,
  });
  closers.push(proxy.close);
  const client = await clientSocket(proxy.port);
  client.write(handshakePacket('smp.example.vn', 2));
  const buf = await readUntil(client, (b) => b.length > 0, 3000);
  // Login disconnect ("đang thức dậy"), not a splice to 25565.
  expect(buf.toString('utf8')).toContain('thức dậy');
  expect(resolves).toBeGreaterThan(1);
  client.destroy();
});

test('M13: resolver fails closed on duplicate hostname, uses persisted port', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'micahost-wake-'));
  const originalDb = process.env.MICAHOST_DB;
  const { database, closeDatabase } = await import('../accounts');
  // Bughunt28: database() is a process singleton — in the full suite a
  // previous file's still-open DB (with the unique live-hostname index
  // already created by an earlier resolve) leaked into this test, so
  // inserting the legacy duplicate hostname threw UNIQUE instead of
  // exercising the resolver's fail-closed path. Close any leaked
  // singleton first so this test really gets its fresh throwaway DB.
  closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'test.sqlite');
  try {
    const db = database();
    const accountId = Number(db.query(
      "INSERT INTO accounts (email, password_hash, role, full_name) VALUES ('wake@example.test', 'test', 'customer', 'Wake')",
    ).run().lastInsertRowid);
    const nodeId = crypto.randomUUID();
    db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, created_at, updated_at)
      VALUES (?, 'test-node', 'docker', 'http://127.0.0.1:1', 0, 0)`).run(nodeId);
    db.query(`INSERT OR IGNORE INTO catalog_products
      (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
      VALUES ('p1', 'hosting', 'game', 'Minecraft', '1', '2 GB', '10 GB', 'Chơi', 49000, '[]', 1, 0, 0)`).run();
    const insertService = (hostname: string, publishedPort: number | null) => {
      const orderId = crypto.randomUUID();
      const serviceId = crypto.randomUUID();
      db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
        VALUES (?, ?, 'p1', 'Minecraft', 'hosting', 'game', 'SG', '1', '2 GB', '10 GB', 1, 49000, 49000, 'active', 0)`)
        .run(orderId, accountId);
      db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at, hostname, docker_container_id, infra_node_id, published_host_port)
        VALUES (?, ?, ?, 'Minecraft', 'hosting', 'game', 'SG', '1', '2 GB', '10 GB', 'active', 0, 9999999999999, ?, ?, ?, ?)`)
        .run(serviceId, orderId, accountId, hostname, `container-${serviceId.slice(0, 8)}`, nodeId, publishedPort);
      return serviceId;
    };
    const single = insertService('single.example.vn', 25599);
    insertService('dup.example.vn', 25600);
    insertService('dup.example.vn', 25601);
    const resolved = await resolveWakeTargetByHostname('single.example.vn');
    expect(resolved?.serviceId).toBe(single);
    expect(resolved?.backendPort).toBe(25599);
    expect(await resolveWakeTargetByHostname('dup.example.vn')).toBeNull();
    const unknown = insertService('unknown.example.vn', null);
    const resolvedUnknown = await resolveWakeTargetByHostname('unknown.example.vn');
    expect(resolvedUnknown?.serviceId).toBe(unknown);
    expect(resolvedUnknown?.backendPort).toBeNull();
  } finally {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
    if (originalDb === undefined) delete process.env.MICAHOST_DB;
    else process.env.MICAHOST_DB = originalDb;
  }
});
