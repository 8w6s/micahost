import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  agentPushRefusal,
  agentSupportsFeature,
  assessAgentVersion,
} from './agent-version';

const dbPath = join(tmpdir(), `micahost-rotation-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
let rotation: typeof import('./agent-rotation');
let shop: typeof import('./shop');
let wakeNode: typeof import('./shop/wake-node');
let closeDatabase: typeof import('./accounts').closeDatabase;
let database: typeof import('./accounts').database;
let adminId = 0;
let nodeId = '';
const OLD_TOKEN = 'old-token-0123456789abcdef0123456789';

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  rotation = await import('./agent-rotation');
  shop = await import('./shop');
  wakeNode = await import('./shop/wake-node');
  ({ closeDatabase, database } = await import('./accounts'));
  closeDatabase();
  adminId = Number(database().query(
    "INSERT INTO accounts (email, password_hash, role) VALUES ('admin@rotation.test', 'test', 'admin')",
  ).run().lastInsertRowid);
  const node = shop.saveInfraNode({
    name: 'rotation-node', driver: 'mica-agent',
    endpoint: 'https://node1.example.com', authToken: OLD_TOKEN,
    location: 'OVH SGP', cpuCores: 6, ramGb: 32, diskGb: 512, enabled: true, actorId: 'system',
  });
  nodeId = node.id;
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

const actor = () => ({ id: adminId, email: 'admin@rotation.test' });

test('version skew: ok/outdated/unsupported/newer/unknown + feature gating', () => {
  expect(assessAgentVersion('mica-agent/0.5')).toBe('ok');
  expect(assessAgentVersion('mica-agent/0.4')).toBe('outdated');
  expect(assessAgentVersion('mica-agent/0.3')).toBe('unsupported');
  expect(assessAgentVersion('mica-agent/0.6')).toBe('newer');
  expect(assessAgentVersion('mica-agent/1.0')).toBe('unsupported'); // major = breaking (L4)
  expect(assessAgentVersion(null)).toBe('unknown');
  expect(assessAgentVersion('garbage')).toBe('unsupported');

  // Pre-0.5 agents report no feature list: infer from version.
  expect(agentSupportsFeature('mica-agent/0.4', null, 'wake')).toBe(true);
  expect(agentSupportsFeature('mica-agent/0.4', null, 'token-rotation')).toBe(false);
  expect(agentSupportsFeature('mica-agent/0.5', ['wake'], 'egress')).toBe(false);
  expect(agentSupportsFeature(null, null, 'wake')).toBe(false);

  expect(agentPushRefusal('mica-agent/0.3', null, 'wake')).toContain('not supported');
  expect(agentPushRefusal('mica-agent/0.4', null, 'token-rotation')).toContain('does not support');
  expect(agentPushRefusal('mica-agent/0.4', null, 'wake')).toBeNull();
  expect(agentPushRefusal(null, null, 'wake')).toBeNull(); // first contact allowed
  expect(agentPushRefusal('mica-agent/0.6', null, 'wake')).toBeNull();
  // L4: protocol mismatch / major bump refuse pushes; reported
  // features win over version inference.
  expect(assessAgentVersion('mica-agent/0.5', 2)).toBe('unsupported');
  expect(assessAgentVersion('mica-agent/0.5', 1)).toBe('ok');
  expect(agentPushRefusal('mica-agent/0.5', ['wake'], 'wake', 2)).toContain('not supported');
  expect(agentPushRefusal('mica-agent/1.0', ['wake'], 'wake', 1)).toContain('not supported');
  expect(agentPushRefusal('mica-agent/0.5', ['egress'], 'wake', 1)).toContain('does not support');
});

test('rotation: begin stores encrypted, failed confirm changes nothing', async () => {
  const begun = rotation.beginTokenRotation(nodeId, { actor: actor() });
  expect(begun.newToken).toHaveLength(64);
  expect(begun.envSnippet).toContain(`MICA_AGENT_TOKEN_NEXT=${begun.newToken}`);
  const stored = database().query<{ pending_token: string }, [string]>(
    'SELECT pending_token FROM node_token_rotations WHERE node_id = ?',
  ).get(nodeId)!;
  expect(stored.pending_token.startsWith('enc:v1:')).toBe(true);
  expect(stored.pending_token).not.toContain(begun.newToken);
  expect(rotation.getTokenRotation(nodeId)?.state).toBe('pending');

  await expect(rotation.confirmTokenRotation(nodeId, {
    actor: actor(), probe: async () => false,
  })).rejects.toThrow('token cũ vẫn dùng bình thường');
  expect(shop.getInfraNodeWithToken(nodeId)!.auth_token).toBe(OLD_TOKEN);
  expect(rotation.getTokenRotation(nodeId)?.state).toBe('pending');

  // Cancel before swap is clean; a fresh begin issues a new token.
  rotation.cancelTokenRotation(nodeId, { actor: actor() });
  expect(rotation.getTokenRotation(nodeId)).toBeNull();
  const restarted = rotation.beginTokenRotation(nodeId, { actor: actor() });
  expect(restarted.newToken).not.toBe(begun.newToken);
});

test('rotation: confirm swaps panel token, grace keeps wake callbacks verifying', async () => {
  const status = rotation.getTokenRotation(nodeId)!;
  expect(status.state).toBe('pending');
  let probedToken = '';
  const confirmed = await rotation.confirmTokenRotation(nodeId, {
    actor: actor(),
    probe: async (candidate) => { probedToken = candidate.auth_token; return true; },
  });
  expect(confirmed.state).toBe('grace');
  expect(confirmed.graceExpiresAt).toBeGreaterThan(Date.now());
  const node = shop.getInfraNodeWithToken(nodeId)!;
  expect(node.auth_token).toBe(probedToken);
  expect(node.auth_token).not.toBe(OLD_TOKEN);
  expect(rotation.wakeGraceToken(nodeId)).toBe(OLD_TOKEN);
  expect(rotation.wakeGraceToken(nodeId, Date.now() + rotation.ROTATION_GRACE_MS + 1)).toBeNull();

  // Wake callback signed with the OLD token still verifies in grace;
  // signed with a random token does not. Service binding still applies.
  const serviceId = 'svc-rotation-1';
  database().query(
    `INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
     VALUES ('rotation-test', 'hosting', 'game', 'test', '-', '-', '-', '-', 72000, '[]', 0, 0, 0)`,
  ).run();
  database().query(
    `INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location,
       cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
     VALUES ('ord-rotation-1', ?, 'rotation-test', 'test', 'hosting', 'game', 'SG',
       '2 vCPU', '4 GB', '20 GB', 1, 72000, 72000, 'active', ?)`,
  ).run(adminId, Date.now());
  database().query(
    `INSERT INTO services (id, account_id, order_id, product_name, kind, panel_type, location,
       cpu, ram, disk, status, created_at, expires_at, infra_node_id)
     VALUES (?, ?, 'ord-rotation-1', 'test', 'hosting', 'game', 'SG', '2 vCPU', '4 GB', '20 GB',
       'active', ?, ?, ?)`,
  ).run(serviceId, adminId, Date.now(), Date.now() + 86_400_000, nodeId);
  const body = JSON.stringify({ v: 1, nodeId, serviceId, playerIp: '198.51.100.9', hostname: 'play.example.com' });
  const now = Date.now();
  const sign = (token: string, nonce: string) => ({
    nodeId, timestamp: String(now), nonce,
    signature: wakeNode.expectedWakeSignature(token, body, now, nonce),
  });
  wakeNode.resetWakeCallbackReplayCache();
  expect(wakeNode.verifyAgentWakeRequest(body, sign(OLD_TOKEN, 'nonce-old-1'), now).ok).toBe(true);
  expect(wakeNode.verifyAgentWakeRequest(body, sign(node.auth_token, 'nonce-new-1'), now).ok).toBe(true);
  expect(wakeNode.verifyAgentWakeRequest(body, sign('x'.repeat(64), 'nonce-bad-1'), now).ok).toBe(false);

  // No cancel after swap; complete wipes grace and old token dies.
  expect(() => rotation.cancelTokenRotation(nodeId)).toThrow('không hủy được');
  expect(() => rotation.beginTokenRotation(nodeId)).toThrow('ân hạn');
  await rotation.completeTokenRotation(nodeId, {
    actor: actor(),
    probe: async (candidate) => candidate.auth_token === node.auth_token,
  });
  expect(rotation.getTokenRotation(nodeId)).toBeNull();
  expect(rotation.wakeGraceToken(nodeId)).toBeNull();
  expect(wakeNode.verifyAgentWakeRequest(body, sign(OLD_TOKEN, 'nonce-old-2'), now).ok).toBe(false);

  const actions = database().query<{ action: string }, [string]>(
    'SELECT action FROM admin_audit_logs WHERE target_id = ? ORDER BY id',
  ).all(nodeId).map((r) => r.action);
  expect(actions).toContain('Bắt đầu xoay token Mica Agent');
  expect(actions).toContain('Xác nhận xoay token Mica Agent');
  expect(actions).toContain('Hoàn tất xoay token Mica Agent');
});

/* ---- bughunt7 M4/L3 regressions ---- */

test('M4: begin refuses to overwrite pending; confirm CAS vs concurrent cancel', async () => {
  const begun = rotation.beginTokenRotation(nodeId, { actor: actor() });
  expect(begun.envSnippet).toContain('MICA_AGENT_TOKEN_NEXT_EXPIRES_AT=');
  expect(() => rotation.beginTokenRotation(nodeId, { actor: actor() }))
    .toThrow(/đang chờ xác nhận/);
  const tokenBefore = shop.getInfraNodeWithToken(nodeId)!.auth_token;
  /* Cancel lands while confirm is probing: confirm must not swap. */
  await expect(rotation.confirmTokenRotation(nodeId, {
    actor: actor(),
    probe: async () => { rotation.cancelTokenRotation(nodeId); return true; },
  })).rejects.toThrow(/vừa thay đổi/);
  expect(shop.getInfraNodeWithToken(nodeId)!.auth_token).toBe(tokenBefore);
  expect(rotation.getTokenRotation(nodeId)).toBeNull();
});

test('M4/L3: pending expires; complete probes old token actually removed', async () => {
  const t0 = Date.now();
  rotation.beginTokenRotation(nodeId, { actor: actor(), now: t0 });
  await expect(rotation.confirmTokenRotation(nodeId, {
    actor: actor(), now: t0 + rotation.ROTATION_PENDING_TTL_MS + 1,
    probe: async () => true,
  })).rejects.toThrow(/hết hạn/);
  expect(rotation.getTokenRotation(nodeId)).toBeNull();

  const begun = rotation.beginTokenRotation(nodeId, { actor: actor() });
  const oldToken = shop.getInfraNodeWithToken(nodeId)!.auth_token;
  await rotation.confirmTokenRotation(nodeId, {
    actor: actor(), probe: async () => true,
  });
  expect(shop.getInfraNodeWithToken(nodeId)!.auth_token).toBe(begun.newToken);
  expect(rotation.wakeGraceToken(nodeId)).toBe(oldToken);
  /* Old token still accepted on agent -> complete refused. */
  await expect(rotation.completeTokenRotation(nodeId, {
    actor: actor(), probe: async () => true,
  })).rejects.toThrow(/vẫn chấp nhận token cũ/);
  expect(rotation.getTokenRotation(nodeId)?.state).toBe('grace');
  /* Old rejected, current accepted -> complete wipes grace. */
  await rotation.completeTokenRotation(nodeId, {
    actor: actor(),
    probe: async (candidate) => candidate.auth_token === begun.newToken,
  });
  expect(rotation.getTokenRotation(nodeId)).toBeNull();
  expect(rotation.wakeGraceToken(nodeId)).toBeNull();
});

test('M4: legacy partial swap recovery does not store new token as grace', async () => {
  const begun = rotation.beginTokenRotation(nodeId, { actor: actor() });
  /* Simulate pre-atomic crash: panel already swapped, row still pending. */
  const node = shop.getInfraNodeWithToken(nodeId)!;
  shop.saveInfraNode({
    id: node.id, name: node.name, driver: node.driver, endpoint: node.endpoint,
    authToken: begun.newToken, location: node.location,
    cpuCores: node.cpu_cores, ramGb: node.ram_gb, diskGb: node.disk_gb,
    enabled: node.enabled === 1, actorId: 'system',
  });
  const confirmed = await rotation.confirmTokenRotation(nodeId, {
    actor: actor(), probe: async () => true,
  });
  expect(confirmed.state).toBe('grace');
  expect(rotation.wakeGraceToken(nodeId)).toBeNull();
  await rotation.completeTokenRotation(nodeId, {
    actor: actor(), probe: async () => true,
  });
});

test('L7: expired grace does not block a new rotation forever', async () => {
  const node = shop.saveInfraNode({
    name: 'rotation-node-grace', driver: 'mica-agent',
    endpoint: 'https://node2.example.com', authToken: 'b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2',
    location: 'OVH SGP', cpuCores: 6, ramGb: 32, diskGb: 512, enabled: true, actorId: 'system',
  });
  const t0 = Date.now();
  rotation.beginTokenRotation(node.id, { actor: actor(), now: t0 });
  const confirmed = await rotation.confirmTokenRotation(node.id, {
    actor: actor(), probe: async () => true, now: t0,
  });
  expect(confirmed.state).toBe('grace');
  // Still in grace: begin refuses.
  expect(() => rotation.beginTokenRotation(node.id, { actor: actor(), now: t0 + 1000 }))
    .toThrow(/ân hạn/);
  // After grace expiry: begin clears the stale row and proceeds.
  const afterGrace = t0 + rotation.ROTATION_GRACE_MS + 1000;
  expect(rotation.wakeGraceToken(node.id, afterGrace)).toBeNull();
  const begun = rotation.beginTokenRotation(node.id, { actor: actor(), now: afterGrace });
  expect(begun.status.state).toBe('pending');
  expect(begun.newToken).toHaveLength(64);
});
