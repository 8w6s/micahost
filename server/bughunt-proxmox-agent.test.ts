import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-proxmox-agent-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;

let accounts: typeof import('./accounts');
let shop: typeof import('./shop');
let proxmox: typeof import('./proxmox');
let agent: typeof import('./mica-agent');
let vnc: typeof import('./vnc-bridge');
let games: typeof import('./games-catalog');
let fullAdminId = 0;

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  accounts = await import('./accounts');
  accounts.closeDatabase();
  const db = accounts.database();
  fullAdminId = Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, 'test', 'admin', 0)",
  ).run(`full-${crypto.randomUUID()}@example.test`).lastInsertRowid);
  shop = await import('./shop');
  proxmox = await import('./proxmox');
  agent = await import('./mica-agent');
  vnc = await import('./vnc-bridge');
  games = await import('./games-catalog');
});

afterAll(() => {
  accounts.closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('proxmox panel settings: full-admin only, secret never carried to a new endpoint', () => {
  const saved = proxmox.saveProxmoxPanelSettings({
    url: 'https://192.168.1.10:8006',
    tokenId: 'root@pam!panel',
    tokenSecret: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    actorId: fullAdminId,
  });
  expect(saved.tokenSecretMasked).toBe('••••••••');
  // Limited/unknown staff cannot repoint the panel (token theft path).
  expect(() => proxmox.saveProxmoxPanelSettings({
    url: 'https://attacker.example', tokenId: 'root@pam!panel', tokenSecret: '', actorId: 999_999,
  })).toThrow();
  expect(() => proxmox.clearProxmoxPanelSettings(999_999)).toThrow();
  // Missing actor fails closed instead of bypassing full-admin check.
  expect(() => proxmox.saveProxmoxPanelSettings({
    url: 'https://192.168.1.10:8006', tokenId: 'root@pam!panel', tokenSecret: '',
  } as never)).toThrow(/actorId/);
  expect(() => proxmox.clearProxmoxPanelSettings(undefined as never)).toThrow(/actorId/);
  // Even full admin must re-enter the secret for a different endpoint.
  expect(() => proxmox.saveProxmoxPanelSettings({
    url: 'https://192.168.1.11:8006', tokenId: 'root@pam!panel', tokenSecret: '', actorId: fullAdminId,
  })).toThrow();
  // Same endpoint + blank secret keeps the stored secret.
  const kept = proxmox.saveProxmoxPanelSettings({
    url: 'https://192.168.1.10:8006', tokenId: 'root@pam!panel', tokenSecret: '', actorId: fullAdminId,
  });
  expect(kept.hasTokenSecret).toBe(true);
  // Metadata / localhost endpoints are rejected outright.
  expect(() => proxmox.saveProxmoxPanelSettings({
    url: 'https://169.254.169.254', tokenId: 'root@pam!panel',
    tokenSecret: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', actorId: fullAdminId,
  })).toThrow();
  expect(() => proxmox.saveProxmoxPanelSettings({
    url: 'https://localhost:8006', tokenId: 'root@pam!panel',
    tokenSecret: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', actorId: fullAdminId,
  })).toThrow();
});

test('infra node: limited staff cannot create/enable a placement node; tokens unique and non-weak', () => {
  const token = `tok-${crypto.randomUUID()}-abcdef`;
  expect(() => shop.saveInfraNode({
    name: 'staff-fake-node', driver: 'mica-agent', endpoint: 'https://attacker.example',
    authToken: token, location: 'HN', enabled: true, actorId: 999_999,
  })).toThrow();
  const disabled = shop.saveInfraNode({
    name: 'staff-pending-node', driver: 'mica-agent', endpoint: 'https://node.example',
    authToken: token, location: 'HN', enabled: false, actorId: 999_999,
  });
  expect(disabled.enabled).toBe(0);
  // Enabling it is also full-admin only.
  expect(() => shop.saveInfraNode({
    id: disabled.id, name: disabled.name, driver: 'mica-agent', endpoint: disabled.endpoint,
    location: 'HN', enabled: true, actorId: 999_999,
  })).toThrow();
  // Duplicate token on another node and weak repeated token rejected.
  expect(() => shop.saveInfraNode({
    name: 'dup-token-node', driver: 'mica-agent', endpoint: 'https://node2.example',
    authToken: token, enabled: false, actorId: fullAdminId,
  })).toThrow();
  expect(() => shop.saveInfraNode({
    name: 'weak-token-node', driver: 'mica-agent', endpoint: 'https://node3.example',
    authToken: 'a'.repeat(40), enabled: false, actorId: fullAdminId,
  })).toThrow();
});

test('agent endpoint validation and error sanitizing', () => {
  expect(agent.validateAgentEndpoint('https://node.example:9710')).toBe('https://node.example:9710');
  expect(agent.validateAgentEndpoint('http://192.168.1.5:9710')).toBe('http://192.168.1.5:9710');
  expect(() => agent.validateAgentEndpoint('http://public.example:9710')).toThrow();
  expect(() => agent.validateAgentEndpoint('https://user:pass@node.example')).toThrow();
  expect(() => agent.validateAgentEndpoint('https://169.254.169.254')).toThrow();
  expect(() => agent.validateAgentEndpoint('https://node.example/path')).toThrow();
  const dirty = `boom\nline2 Bearer abc123 token=xyz ${'x'.repeat(500)}`;
  const clean = agent.sanitizeAgentError(dirty);
  expect(clean).not.toContain('\n');
  expect(clean).not.toContain('abc123');
  expect(clean).not.toContain('xyz');
  expect(clean.length).toBeLessThanOrEqual(300);
});

test('egg admin port is never published, even via exposedPort remap', () => {
  const rust = games.gameEggById('rust')!;
  const provision = agent.buildAgentEggProvision({
    fullEgg: rust,
    fallback: { id: 'x', name: 'x', image: 'img:1', startup: '' },
    image: 'custom:2',
    env: {},
    exposedPort: 28016, // Rust RCON (admin-only)
  });
  expect(provision.ports.some((port) => port.containerPort === 28016)).toBe(false);
});

test('vnc origin: configured origin trimmed; Host fallback gone', () => {
  expect(vnc.isAllowedVncOrigin('https://a.example', 'x', ' https://a.example ')).toBe(true);
  expect(vnc.isAllowedVncOrigin('https://evil.example', 'evil.example', '')).toBe(false);
  expect(vnc.isAllowedVncOrigin('http://localhost:4328', 'localhost:3001', '')).toBe(true);
});

test('vnc handshake: fragmented flood fails fast', () => {
  let closed = '';
  const bridge = new vnc.RfbAuthBridge('ticket', {
    toClient: () => {}, toUpstream: () => {}, close: (reason) => { closed = reason; },
  });
  for (let i = 0; i < 1100 && !closed; i += 1) bridge.onClientData(Buffer.from([65]));
  expect(closed).toContain('fragmented');
});
