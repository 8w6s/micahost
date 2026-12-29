import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { Database } from 'bun:sqlite';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-infra-node-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;

let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let shop: typeof import('./shop');

beforeAll(async () => {
  // Pre-create a legacy DB whose infra_nodes CHECK only allows
  // proxmox/docker, to prove the migration rebuild admits mica-agent
  // without losing existing nodes.
  const legacy = new Database(dbPath);
  legacy.run(`CREATE TABLE infra_nodes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    driver TEXT NOT NULL CHECK (driver IN ('proxmox', 'docker')),
    endpoint TEXT NOT NULL,
    auth_token TEXT NOT NULL DEFAULT '',
    default_node TEXT NOT NULL DEFAULT '',
    location TEXT NOT NULL DEFAULT '',
    cpu_cores INTEGER NOT NULL DEFAULT 16,
    ram_gb INTEGER NOT NULL DEFAULT 64,
    disk_gb INTEGER NOT NULL DEFAULT 1000,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  legacy.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, created_at, updated_at)
    VALUES (?, 'legacy-docker', 'docker', 'unix:///var/run/docker.sock', 1, 1)`)
    .run(crypto.randomUUID());
  legacy.close();

  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  shop = await import('./shop');
  closeDatabase(); // full-suite runs share the module; force reopen on dbPath
  database(); // run migrations
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('migration admits mica-agent driver and keeps legacy nodes', () => {
  const nodes = shop.listInfraNodes();
  expect(nodes.some((n) => n.name === 'legacy-docker' && n.driver === 'docker')).toBe(true);
  const sql = database().query<{ sql: string }, []>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'infra_nodes'",
  ).get()?.sql ?? '';
  expect(sql).toContain("'mica-agent'");
});

test('saveInfraNode accepts mica-agent with endpoint + >=32 token', () => {
  const saved = shop.saveInfraNode({
    name: 'oracle-sg-1',
    driver: 'mica-agent',
    endpoint: 'https://node1.example.test:9710/',
    authToken: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4',
    location: 'Singapore, SG',
    cpuCores: 2,
    ramGb: 12,
    diskGb: 200,
    actorId: 'system',
  });
  expect('auth_token' in saved).toBe(false);
  expect(saved.driver).toBe('mica-agent');
  expect(saved.endpoint).toBe('https://node1.example.test:9710');
  // Editing without re-entering the token keeps the stored one.
  const edited = shop.saveInfraNode({
    id: saved.id,
    name: 'oracle-sg-1',
    driver: 'mica-agent',
    endpoint: 'https://node1.example.test:9710',
    cpuCores: 2,
    ramGb: 12,
    diskGb: 200,
    actorId: 'system',
  });
  expect('auth_token' in edited).toBe(false);
  expect(shop.getInfraNodeWithToken(saved.id)!.auth_token).toBe('a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4');
});

test('saveInfraNode rejects mica-agent with short token or bad endpoint', () => {
  expect(() => shop.saveInfraNode({
    name: 'bad-token-node',
    driver: 'mica-agent',
    endpoint: 'https://node2.example.test:9710',
    authToken: 'short', actorId: 'system',
  })).toThrow(/at least 32/);
  expect(() => shop.saveInfraNode({
    name: 'bad-endpoint-node',
    driver: 'mica-agent',
    endpoint: 'unix:///var/run/docker.sock',
    authToken: 'b'.repeat(48), actorId: 'system',
  })).toThrow(/Mica Agent endpoint/);
});

test('authz-backlog: saveInfraNode missing/invalid actor throws; list/get strip token', () => {
  const base = {
    name: 'actor-node', driver: 'mica-agent',
    endpoint: 'https://actor.example.test:9710',
    authToken: 'c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4',
    enabled: false,
  };
  // Missing actor (JS caller bypassing the type) must fail closed,
  // not silently act as a trusted internal caller.
  expect(() => shop.saveInfraNode(base as never)).toThrow(/actorId/);
  expect(() => shop.saveInfraNode({ ...base, actorId: undefined } as never)).toThrow(/actorId/);
  expect(() => shop.saveInfraNode({ ...base, actorId: 0 })).toThrow(/actorId/);
  expect(() => shop.saveInfraNode({ ...base, actorId: 'root' } as never)).toThrow(/actorId/);

  const saved = shop.saveInfraNode({ ...base, actorId: 'system' });
  expect('auth_token' in saved).toBe(false);
  const listed = shop.listInfraNodes().find((n) => n.id === saved.id)!;
  expect('auth_token' in listed).toBe(false);
  expect(JSON.stringify(listed)).not.toContain(base.authToken);
  const got = shop.getInfraNode(saved.id)!;
  expect('auth_token' in got).toBe(false);
  expect(JSON.stringify(got)).not.toContain(base.authToken);
  // Explicit WithToken variants still return the decrypted token.
  expect(shop.getInfraNodeWithToken(saved.id)!.auth_token).toBe(base.authToken);
  expect(shop.listInfraNodesWithToken().find((n) => n.id === saved.id)!.auth_token)
    .toBe(base.authToken);
});
