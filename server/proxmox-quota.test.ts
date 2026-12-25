import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'micahost-pve-quota-'));
// Save/restore env: bun test runs every file in one process, so leaking
// MICAHOST_PROXMOX_* would make later files (auth E2E) believe Proxmox is
// configured and call the fake pve.example.test (15s timeouts).
const savedEnv = Object.fromEntries(
  ['MICAHOST_DB', 'MICAHOST_PROXMOX_URL', 'MICAHOST_PROXMOX_TOKEN_ID', 'MICAHOST_PROXMOX_TOKEN_SECRET',
   'MICAHOST_PROXMOX_MAX_SNAPSHOTS', 'MICAHOST_PROXMOX_MAX_BACKUPS',
   'MICAHOST_PROXMOX_SNAPSHOT_COOLDOWN_MS', 'MICAHOST_PROXMOX_BACKUP_COOLDOWN_MS']
    .map((key) => [key, process.env[key]]),
);
function restoreEnv() {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
process.env.MICAHOST_PROXMOX_URL = 'https://pve.example.test:8006';
process.env.MICAHOST_PROXMOX_TOKEN_ID = 'micahost@pve!panel';
process.env.MICAHOST_PROXMOX_TOKEN_SECRET = 'test-secret';

const accounts = await import('./accounts');
const proxmox = await import('./proxmox');
accounts.database();

const originalFetch = globalThis.fetch;
let snapshots: Array<{ name: string; snaptime: number }> = [];
let backups: Array<{ volid: string; ctime: number; notes?: string }> = [];
const calls: Array<{ method: string; path: string; body: string }> = [];

beforeAll(() => {
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    calls.push({ method, path: url.pathname, body: String(init.body ?? '') });
    const json = (data: unknown) => Response.json({ data });
    if (url.pathname.endsWith('/snapshot') && method === 'GET') return json(snapshots);
    if (url.pathname.endsWith('/snapshot') && method === 'POST') {
      return json('UPID:pve1:00000001:00000001:00000001:qmsnapshot:101:micahost@pve:');
    }
    if (url.pathname.includes('/snapshot/') && method === 'DELETE') {
      const name = decodeURIComponent(url.pathname.split('/snapshot/')[1]);
      snapshots = snapshots.filter((snap) => snap.name !== name);
      return json('UPID:pve1:00000002:00000002:00000002:qmdelsnapshot:101:micahost@pve:');
    }
    if (url.pathname.endsWith('/storage') && method === 'GET') {
      return json([
        { storage: 'local', type: 'dir', content: 'backup,iso', active: 1 },
        { storage: 'images', type: 'lvmthin', content: 'images', active: 1 },
      ]);
    }
    if (url.pathname.includes('/storage/local/content') && method === 'GET') return json(backups);
    if (url.pathname.includes('/storage/local/content/') && method === 'DELETE') {
      const volid = decodeURIComponent(url.pathname.split('/storage/local/content/')[1]);
      backups = backups.filter((backup) => backup.volid !== volid);
      return json(null);
    }
    if (url.pathname.endsWith('/vzdump') && method === 'POST') {
      return json('UPID:pve1:00000003:00000003:00000003:vzdump:101:micahost@pve:');
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
});

afterAll(() => {
  restoreEnv();
  globalThis.fetch = originalFetch;
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

test('snapshot cap blocks creation; scheduled prune removes oldest auto snapshot only', async () => {
  process.env.MICAHOST_PROXMOX_MAX_SNAPSHOTS = '2';
  process.env.MICAHOST_PROXMOX_SNAPSHOT_COOLDOWN_MS = '0';
  snapshots = [
    { name: 'manual-keep', snaptime: 100 },
    { name: 'auto_20261220_0300', snaptime: 200 },
  ];
  await expect(proxmox.createProxmoxSnapshot('pve1', 101, 'another'))
    .rejects.toThrow(/giới hạn 2 snapshot/);
  expect(calls.some((c) => c.method === 'DELETE')).toBe(false);

  const task = await proxmox.createProxmoxSnapshot(
    'pve1', 101, 'auto_20261225_0300', 'Lịch', { pruneOldest: true },
  );
  expect(task.taskId).toStartWith('UPID:');
  expect(snapshots.map((snap) => snap.name)).toEqual(['manual-keep']);
});

test('snapshot cooldown blocks rapid repeat creation', async () => {
  process.env.MICAHOST_PROXMOX_SNAPSHOT_COOLDOWN_MS = '60000';
  snapshots = [];
  await proxmox.createProxmoxSnapshot('pve1', 102, 'first');
  await expect(proxmox.createProxmoxSnapshot('pve1', 102, 'second'))
    .rejects.toThrow(/chờ/);
  process.env.MICAHOST_PROXMOX_SNAPSHOT_COOLDOWN_MS = '0';
});

test('backup cap, storage restriction, and scheduled retention', async () => {
  process.env.MICAHOST_PROXMOX_MAX_BACKUPS = '2';
  process.env.MICAHOST_PROXMOX_BACKUP_COOLDOWN_MS = '0';
  backups = [
    // M7: only marker-noted scheduled backups may be pruned; the manual
    // one (newer here) must survive scheduled retention.
    { volid: 'local:backup/vzdump-qemu-103-2026_12_20.vma.zst', ctime: 100, notes: 'micahost-auto-abcdef123456' },
    { volid: 'local:backup/vzdump-qemu-103-2026_12_21.vma.zst', ctime: 200, notes: 'manual cua khach' },
  ];
  await expect(proxmox.createProxmoxBackup('pve1', 103, 'local'))
    .rejects.toThrow(/giới hạn 2 bản sao lưu/);
  await expect(proxmox.createProxmoxBackup('pve1', 103, 'images'))
    .rejects.toThrow(/Storage sao lưu không hợp lệ/);

  const task = await proxmox.createProxmoxBackup(
    'pve1', 103, undefined, 'micahost-auto-abcdef123456', { pruneOldest: true },
  );
  expect(task.taskId).toStartWith('UPID:');
  // Oldest scheduled backup pruned explicitly; manual backup untouched;
  // native prune-backups (which deleted manual backups too) is gone.
  expect(backups.map((backup) => backup.volid))
    .toEqual(['local:backup/vzdump-qemu-103-2026_12_21.vma.zst']);
  const vzdump = calls.filter((c) => c.path.endsWith('/vzdump')).at(-1);
  expect(decodeURIComponent(vzdump?.body ?? '')).not.toContain('prune-backups');
  expect(decodeURIComponent(vzdump?.body ?? '')).toContain('notes-template=micahost-auto-abcdef123456');
});
