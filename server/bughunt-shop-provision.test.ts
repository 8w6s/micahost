import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Đợt 10: cấp phát/IP/NAT/vòng đời trong shop.ts. */

const dbPath = join(tmpdir(), `micahost-shop-provision-${crypto.randomUUID()}.sqlite`);
const DAY = 86_400_000;
let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let shop: typeof import('./shop');
let customerId: number;
let adminId: number;
let seq = 0;

function seedVps(opts: {
  status?: string; expiresAt?: number; node?: string | null; vmid?: number | null;
  ip?: string | null; note?: string | null; activatedAt?: number | null;
} = {}) {
  const db = database();
  const now = Date.now();
  seq += 1;
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'prov-vps', 'VPS Prov', 'vps', 'vps', 'Singapore, SG', '1 vCPU', '2 GB', '20 GB', 1, 99000, 99000, 'active', ?)`)
    .run(orderId, customerId, now);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, status_note, hostname, ip_address, proxmox_node, proxmox_vmid, created_at, activated_at, expires_at)
    VALUES (?, ?, ?, 'VPS Prov', 'vps', 'vps', 'Singapore, SG', '1 vCPU', '2 GB', '20 GB', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(serviceId, orderId, customerId, opts.status ?? 'active', opts.note ?? null,
      `vps-${seq}.example.test`, opts.ip ?? null, opts.node ?? null, opts.vmid ?? null,
      now, opts.activatedAt === undefined ? now : opts.activatedAt, opts.expiresAt ?? now + 30 * DAY);
  return { orderId, serviceId };
}

function row(serviceId: string) {
  return database().query<{
    status: string; status_note: string | null; ip_address: string | null;
    proxmox_node: string | null; proxmox_vmid: number | null;
    ssh_port: number | null; nat_port_start: number | null; nat_port_end: number | null;
    infra_node_id: string | null;
  }, [string]>('SELECT status, status_note, ip_address, proxmox_node, proxmox_vmid, ssh_port, nat_port_start, nat_port_end, infra_node_id FROM services WHERE id = ?')
    .get(serviceId)!;
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ database, closeDatabase } = await import('./accounts'));
  shop = await import('./shop');
  const db = database();
  const insert = db.query("INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, 'test', ?, 0)");
  customerId = Number(insert.run('prov-customer@example.test', 'customer').lastInsertRowid);
  adminId = Number(insert.run('prov-admin@example.test', 'admin').lastInsertRowid);
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('prov-vps', 'vps', 'vps', 'VPS Prov', '1 vCPU', '2 GB', '20 GB', '-', 99000, '["Singapore, SG"]', 1, 0, 0)`).run();
});

afterAll(() => {
  closeDatabase();
  rmSync(dbPath, { force: true });
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
});

test('reassign IP from another node is rejected and node identity is kept', async () => {
  const { serviceId } = seedVps({ node: 'pve1', vmid: 105, ip: '203.0.113.10' });
  const poolId = crypto.randomUUID();
  database().query(`INSERT INTO ip_pool (id, ip_address, cidr_prefix, gateway, node, location, bridge, status, created_at, updated_at)
    VALUES (?, '203.0.113.20', 24, '203.0.113.1', 'pve2', 'Singapore, SG', 'vmbr0', 'available', 0, 0)`).run(poolId);
  await expect(shop.adminReassignServiceIp(serviceId, poolId, adminId)).rejects.toThrow(/khác node/);
  expect(row(serviceId)).toMatchObject({ ip_address: '203.0.113.10', proxmox_node: 'pve1', proxmox_vmid: 105 });
});

test('quick provision without node+VMID does not activate', async () => {
  const { serviceId } = seedVps({ status: 'pending', activatedAt: null });
  await expect(shop.quickProvisionVpsFromPool(serviceId, adminId)).rejects.toThrow(/VMID/);
  expect(row(serviceId).status).toBe('pending');
});

test('same node+VMID / IP cannot be attached to two live services', () => {
  seedVps({ node: 'pve1', vmid: 200, ip: '203.0.113.30' });
  const second = seedVps({ status: 'provisioning' });
  expect(() => shop.attachProxmoxProvisionedVm(second.serviceId, adminId, {
    proxmoxNode: 'pve1', proxmoxVmid: 200, hostname: 'x.example.test', ipAddress: '203.0.113.31',
  })).toThrow(/đang gắn với dịch vụ khác/);
  expect(() => shop.attachProxmoxProvisionedVm(second.serviceId, adminId, {
    proxmoxNode: 'pve1', proxmoxVmid: 201, hostname: 'x.example.test', ipAddress: '203.0.113.30',
  })).toThrow(/đang được gán cho máy chủ khác/);
});

test('attach past expiry lands suspended, not active', () => {
  const { serviceId } = seedVps({ status: 'failed', expiresAt: Date.now() - DAY });
  shop.attachProxmoxProvisionedVm(serviceId, adminId, {
    proxmoxNode: 'pve1', proxmoxVmid: 210, hostname: 'x.example.test', ipAddress: '203.0.113.40',
  });
  expect(row(serviceId).status).toBe('suspended');
});

test('setServiceStatus: expired cannot unsuspend; pending/failed can terminate', () => {
  const expired = seedVps({ status: 'suspended', node: 'pve1', vmid: 220, expiresAt: Date.now() - DAY });
  expect(() => shop.setServiceStatus(expired.serviceId, 'active', adminId)).toThrow(/hết hạn/);
  const pending = seedVps({ status: 'pending' });
  expect(shop.setServiceStatus(pending.serviceId, 'terminated', adminId)).toBe(true);
  const failed = seedVps({ status: 'failed' });
  expect(shop.setServiceStatus(failed.serviceId, 'terminated', adminId)).toBe(true);
});

test('NAT allocation skips overlapping intervals and updates stale private IP', () => {
  const node = shop.saveInfraNode({
    name: 'nat-prov', driver: 'proxmox', endpoint: 'https://pve.example.test:8006',
    location: 'Singapore, SG', cpuCores: 8, ramGb: 32, diskGb: 500,
    natEnabled: true, natPublicHost: 'nat.example.test',
    natPortStart: 20000, natPortEnd: 20099, natPortsPerVps: 20,
    natInternalCidr: '10.20.0.0/24', enabled: true, actorId: 'system',
  } as never);
  const blocker = seedVps({});
  database().query('UPDATE services SET infra_node_id = ?, ssh_port = 20005, nat_port_start = 20006, nat_port_end = 20019 WHERE id = ?')
    .run(node.id, blocker.serviceId);
  const svc = seedVps({ ip: '10.99.0.5' });
  const res = shop.adminAssignServiceNatNode(svc.serviceId, node.id, adminId);
  expect(res.sshPort).toBe(20020);
  expect(row(svc.serviceId).ip_address).toBe('10.20.0.3');
  expect(row(svc.serviceId).proxmox_node).toBeNull();
});

test('invalid NAT CIDR is rejected at save', () => {
  expect(() => shop.saveInfraNode({
    name: 'nat-bad', driver: 'proxmox', endpoint: 'https://pve.example.test:8006',
    location: 'Singapore, SG', cpuCores: 8, ramGb: 32, diskGb: 500,
    natEnabled: true, natInternalCidr: '999.1.1.0/99', enabled: false, actorId: 'system',
  } as never)).toThrow(/CIDR/);
});

test('syncServiceIpAssignment refuses reserved IP and duplicate service IP', () => {
  const db = database();
  const poolId = crypto.randomUUID();
  db.query(`INSERT INTO ip_pool (id, ip_address, cidr_prefix, gateway, node, location, bridge, status, created_at, updated_at)
    VALUES (?, '203.0.113.50', 24, '', '', '', 'vmbr0', 'reserved', 0, 0)`).run(poolId);
  const svc = seedVps({ status: 'pending' });
  expect(() => shop.syncServiceIpAssignment(db, svc.serviceId, '203.0.113.50')).toThrow(/reserved/);
  seedVps({ ip: '203.0.113.60' });
  expect(() => shop.syncServiceIpAssignment(db, svc.serviceId, '203.0.113.60')).toThrow(/máy chủ khác/);
});

test('automation settings stored as null does not brick the scheduler', () => {
  database().query(`INSERT INTO shop_settings (key, value, updated_at) VALUES ('automation_settings', 'null', 0)
    ON CONFLICT(key) DO UPDATE SET value = 'null'`).run();
  expect(shop.getAutomationSettings().renewalLeadDays).toBe(7);
  expect(shop.saveAutomationSettings(adminId, { renewalLeadDays: 5 }).renewalLeadDays).toBe(5);
});

test('adjust expiry does not auto-unsuspend an abuse hold', () => {
  const { serviceId } = seedVps({
    status: 'suspended', note: 'Khóa do vi phạm điều khoản', expiresAt: Date.now() - DAY,
  });
  const out = shop.adminAdjustServiceExpiry(serviceId, 30, 'gia hạn thủ công', adminId, true);
  expect(out.nextStatus).toBe('suspended');
  expect(row(serviceId).status_note).toContain('vi phạm');
});

test('schedule creation requires active Proxmox VPS', () => {
  const suspended = seedVps({ status: 'suspended', node: 'pve1', vmid: 230 });
  expect(() => shop.createServerSchedule(suspended.serviceId, customerId, {
    name: 'restart nightly', action: 'reboot', frequency: 'daily', runHour: 3, runMinute: 0,
  })).toThrow(/đang hoạt động/);
});
