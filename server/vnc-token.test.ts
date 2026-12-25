import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dbPath = join(tmpdir(), `micahost-vnc-${crypto.randomUUID()}.sqlite`);
const originalDb = process.env.MICAHOST_DB;
const originalSecret = process.env.MICAHOST_SESSION_SECRET;

let createVncWsToken: typeof import('./proxmox').createVncWsToken;
let verifyVncWsToken: typeof import('./proxmox').verifyVncWsToken;
let closeDatabase: typeof import('./accounts').closeDatabase;

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  process.env.MICAHOST_SESSION_SECRET = 'test-session-secret-at-least-16-chars';
  ({ createVncWsToken, verifyVncWsToken } = await import('./proxmox'));
  ({ closeDatabase } = await import('./accounts'));
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDb === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDb;
  if (originalSecret === undefined) delete process.env.MICAHOST_SESSION_SECRET;
  else process.env.MICAHOST_SESSION_SECRET = originalSecret;
});

test('vnc token payload is encrypted, single-use, account-bound, short-lived', () => {
  const token = createVncWsToken({
    serviceId: 'svc-1', accountId: 42, node: 'pve1', vmid: 105,
    port: '5901', ticket: 'PVEVNC:secret-ticket',
  });
  /* Ticket must not be recoverable by base64-decoding the token. */
  expect(token).not.toContain('PVEVNC');
  expect(Buffer.from(token.split('.')[2], 'base64url').toString('utf8')).not.toContain('secret-ticket');
  expect(verifyVncWsToken(token, { consume: false, accountId: 7 })).toBeNull();
  const verified = verifyVncWsToken(token, { accountId: 42 });
  expect(verified?.vmid).toBe(105);
  expect(verified?.ticket).toBe('PVEVNC:secret-ticket');
  /* Replay is refused. */
  expect(verifyVncWsToken(token, { accountId: 42 })).toBeNull();
  expect(verifyVncWsToken(token + 'tamper')).toBeNull();

  const expired = createVncWsToken({
    serviceId: 'svc-1', accountId: 42, node: 'pve1', vmid: 105,
    port: '5901', ticket: 'PVEVNC:x',
  }, -1000);
  expect(verifyVncWsToken(expired)).toBeNull();
});
