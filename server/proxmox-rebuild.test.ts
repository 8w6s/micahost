import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'micahost-rebuild-'));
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
process.env.MICAHOST_PROXMOX_TOKEN_ID = 'root@pam!micahost';
process.env.MICAHOST_PROXMOX_TOKEN_SECRET = 'test-secret';

const accounts = await import('./accounts');
const shop = await import('./shop');
const db = accounts.database();
const realFetch = globalThis.fetch;

const calls: string[] = [];
const vmStatus = new Map<number, string>();
let nextVmid = 102;
let failClone = false;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input));
  const method = init?.method ?? 'GET';
  const path = url.pathname.replace('/api2/json/', '');
  calls.push(`${method} ${path}`);
  const ok = (data: unknown) => Response.json({ data });

  if (path === 'cluster/nextid') return ok(nextVmid);
  if (method === 'POST' && path.endsWith('/clone')) {
    return ok(failClone ? 'UPID:pve1:clone-fail' : 'UPID:pve1:clone-ok');
  }
  if (path.includes('/tasks/') && path.endsWith('/status')) {
    return ok(path.includes('clone-fail')
      ? { status: 'stopped', exitstatus: 'clone failed' }
      : { status: 'stopped', exitstatus: 'OK' });
  }
  const statusMatch = /^nodes\/pve1\/qemu\/(\d+)\/status\/current$/.exec(path);
  if (statusMatch) return ok({ status: vmStatus.get(Number(statusMatch[1])) ?? 'stopped' });
  const powerMatch = /^nodes\/pve1\/qemu\/(\d+)\/status\/(start|stop|shutdown|reboot|reset)$/.exec(path);
  if (method === 'POST' && powerMatch) {
    vmStatus.set(Number(powerMatch[1]), powerMatch[2] === 'start' ? 'running' : 'stopped');
    return ok(`UPID:pve1:${powerMatch[2]}-${powerMatch[1]}`);
  }
  if (method === 'DELETE' && /^nodes\/pve1\/qemu\/\d+$/.test(path)) {
    vmStatus.delete(Number(path.split('/').pop()));
    return ok('UPID:pve1:destroy');
  }
  if (method === 'GET' && path.endsWith('/config')) {
    return ok({ scsi0: 'local-lvm:vm-disk-0,size=20G', net0: 'virtio=AA:BB:CC:DD:EE:FF,bridge=vmbr0' });
  }
  return ok(null);
}) as typeof fetch;

afterAll(() => {
  restoreEnv();
  globalThis.fetch = realFetch;
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

let seq = 0;
function seedVps(vmid: number | null, node: string | null = 'pve1') {
  seq += 1;
  const accountId = Number(db.query(
    "INSERT INTO accounts (email, password_hash, role) VALUES (?, 'test', 'customer')",
  ).run(`rebuild-${seq}@example.test`).lastInsertRowid);
  const orderId = `order-rebuild-${seq}`;
  const serviceId = `service-rebuild-${seq}`;
  const now = Date.now();
  shop.saveCatalogProduct({
    id: 'vps-basic', kind: 'vps', panelType: 'vps', name: 'VPS Basic',
    cpu: '1 vCPU', ram: '2 GB', disk: '20 GB', useCase: 'Cloud VPS',
    price: 99_000, enabled: true, selectedLocations: [shop.listLocations()[0]],
  });
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, location, cpu, ram, disk,
      term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'vps-basic', 'VPS Basic', 'vps', 'Singapore', '1 vCPU', '2 GB', '20 GB',
      1, 99000, 99000, 'active', ?)`)
    .run(orderId, accountId, now);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, status, location,
      cpu, ram, disk, hostname, ip_address, proxmox_node, proxmox_vmid, selected_os, created_at, expires_at)
    VALUES (?, ?, ?, 'VPS Basic', 'vps', 'vps', 'active', 'Singapore', '1 vCPU', '2 GB', '20 GB',
      ?, ?, ?, ?, 'Debian 12', ?, ?)`)
    .run(serviceId, orderId, accountId, `vps-${seq}.micahost.vn`, `203.0.113.${10 + seq}`, node, vmid, now, now + 30 * 86_400_000);
  if (vmid) vmStatus.set(vmid, 'running');
  return { accountId, orderId, serviceId };
}

function serviceRow(serviceId: string) {
  return db.query<{ status: string; proxmox_vmid: number | null; selected_os: string }, [string]>(
    'SELECT status, proxmox_vmid, selected_os FROM services WHERE id = ?',
  ).get(serviceId)!;
}

test('successful rebuild stops then deletes the old VM only after the new VM starts', async () => {
  const { serviceId } = seedVps(101);
  nextVmid = 102;
  const result = await shop.adminReinstallServiceOs(serviceId, 1, {
    selectedOs: 'Ubuntu 24.04 LTS', templateVmid: 9000,
  });
  expect(result.reinstalled).toBe(true);
  // Old VM identity is kept while provisioning.
  expect(serviceRow(serviceId).proxmox_vmid).toBe(101);
  expect(serviceRow(serviceId).status).toBe('provisioning');

  await shop.processProxmoxProvisionJobsOnce(); // clone done -> configure -> stop old -> start new
  await shop.processProxmoxProvisionJobsOnce(); // start done -> attach -> delete old

  const row = serviceRow(serviceId);
  expect(row.status).toBe('active');
  expect(row.proxmox_vmid).toBe(102);
  expect(row.selected_os).toBe('Ubuntu 24.04 LTS');
  const stopOld = calls.indexOf('POST nodes/pve1/qemu/101/status/stop');
  const startNew = calls.indexOf('POST nodes/pve1/qemu/102/status/start');
  const deleteOld = calls.indexOf('DELETE nodes/pve1/qemu/101');
  expect(stopOld).toBeGreaterThan(-1);
  expect(startNew).toBeGreaterThan(stopOld);
  expect(deleteOld).toBeGreaterThan(startNew);
});

test('failed rebuild restores the active service and old VM instead of marking failed', async () => {
  const { serviceId, orderId } = seedVps(201);
  nextVmid = 202;
  failClone = true;
  try {
    await shop.adminReinstallServiceOs(serviceId, 1, {
      selectedOs: 'Ubuntu 24.04 LTS', templateVmid: 9000,
    });
    await shop.processProxmoxProvisionJobsOnce();
  } finally {
    failClone = false;
  }
  const row = serviceRow(serviceId);
  expect(row.status).toBe('active');
  expect(row.proxmox_vmid).toBe(201);
  const order = db.query<{ status: string }, [string]>('SELECT status FROM orders WHERE id = ?').get(orderId);
  expect(order?.status).toBe('active');
  // The unknown new VMID was not deleted (clone never confirmed creation).
  expect(calls).not.toContain('DELETE nodes/pve1/qemu/202');
});

test('reinstall validation failure mutates nothing; OS-only save is not a reinstall', async () => {
  const { serviceId } = seedVps(null, null);
  await expect(shop.adminReinstallServiceOs(serviceId, 1, {
    selectedOs: 'Ubuntu 24.04 LTS', templateVmid: 9000,
  })).rejects.toThrow(/Proxmox Node/);
  expect(serviceRow(serviceId).selected_os).toBe('Debian 12');

  const saved = await shop.adminReinstallServiceOs(serviceId, 1, {
    selectedOs: 'Ubuntu 24.04 LTS',
  });
  expect(saved.reinstalled).toBe(false);
  expect(saved.taskId).toBeUndefined();
  expect(serviceRow(serviceId).selected_os).toBe('Ubuntu 24.04 LTS');
  expect(serviceRow(serviceId).status).toBe('active');
});
