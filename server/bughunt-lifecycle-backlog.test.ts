import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/* Lifecycle đợt 23: terminate quarantine queue, provisioning lease,
 * Proxmox job age/read-failure caps, identity unique indexes and
 * orphan-container cleanup. */
const dbPath = join(tmpdir(), `micahost-lifecycle-${crypto.randomUUID()}.sqlite`);
const savedEnv = Object.fromEntries(
  ['MICAHOST_DB', 'MICAHOST_PROXMOX_URL', 'MICAHOST_PROXMOX_TOKEN_ID',
   'MICAHOST_PROXMOX_TOKEN_SECRET', 'MICAHOST_TERMINATE_CLEANUP_DELAY_HOURS',
   'MICAHOST_PROXMOX_JOB_MAX_HOURS', 'MICAHOST_IMAGE_PIN_RESOLVE',
   'MICAHOST_TERMINATED_CONTAINER_DELETE']
    .map((key) => [key, process.env[key]]),
);
let database: typeof import('./accounts').database;
let closeDatabase: typeof import('./accounts').closeDatabase;
let shop: typeof import('./shop');
let accountId: number;
let adminId: number;
let nodeId: string;
let seq = 0;
const vmDeleteCalls: Array<[string, number]> = [];
const containerDeleteCalls: string[] = [];
let vmDeleteBehavior: () => Promise<void> = async () => {};
let containerDeleteBehavior: () => Promise<void> = async () => {};

function seedService(opts: {
  status?: string; panelType?: string; kind?: string;
  proxmoxNode?: string | null; vmid?: number | null; ip?: string | null;
  containerId?: string | null; infraNodeId?: string | null;
  natPortStart?: number | null; sshPort?: number | null;
  productId?: string;
} = {}): string {
  seq += 1;
  const db = database();
  const orderId = crypto.randomUUID();
  const serviceId = crypto.randomUUID();
  const productId = opts.productId ?? `lifecycle-product-${seq}`;
  const panelType = opts.panelType ?? 'vps';
  db.query(`INSERT OR IGNORE INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES (?, ?, ?, ?, '1 vCPU', '2 GB', '20 GB', '-', 99000, '["Singapore, SG"]', 1, 0, 0)`)
    .run(productId, opts.kind ?? 'vps', panelType, `Lifecycle ${seq}`);
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'Singapore, SG', '1 vCPU', '2 GB', '20 GB', 1, 99000, 99000, 'active', ?)`)
    .run(orderId, accountId, productId, `Lifecycle ${seq}`, opts.kind ?? 'vps', panelType, Date.now());
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status,
      hostname, ip_address, proxmox_node, proxmox_vmid, docker_container_id, infra_node_id,
      nat_port_start, nat_port_end, ssh_port, created_at, activated_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, 'Singapore, SG', '1 vCPU', '2 GB', '20 GB', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(serviceId, orderId, accountId, `Lifecycle ${seq}`, opts.kind ?? 'vps', panelType,
      opts.status ?? 'active', `svc-${seq}.example.test`, opts.ip ?? null,
      opts.proxmoxNode ?? null, opts.vmid ?? null, opts.containerId ?? null,
      opts.infraNodeId ?? null, opts.natPortStart ?? null,
      opts.natPortStart ? opts.natPortStart + 18 : null, opts.sshPort ?? null,
      Date.now(), Date.now(), Date.now() + 30 * 86_400_000);
  return serviceId;
}

function svcRow(serviceId: string) {
  return database().query<{
    status: string; ip_address: string | null; proxmox_node: string | null;
    proxmox_vmid: number | null; docker_container_id: string | null;
    infra_node_id: string | null; nat_port_start: number | null;
    provision_claimed_at: number | null; provision_claim_token: string | null;
  }, [string]>(`SELECT status, ip_address, proxmox_node, proxmox_vmid, docker_container_id,
    infra_node_id, nat_port_start, provision_claimed_at, provision_claim_token
    FROM services WHERE id = ?`).get(serviceId)!;
}

function cleanupJobs(serviceId: string) {
  return database().query<{
    id: string; kind: string; status: string; attempts: number;
    retry_after: number | null; container_id: string | null;
    container_name: string | null; ip_address: string | null;
  }, [string]>(`SELECT id, kind, status, attempts, retry_after, container_id,
    container_name, ip_address FROM resource_cleanup_jobs WHERE service_id = ?
    ORDER BY created_at`).all(serviceId);
}

function seedPoolIp(ip: string, serviceId: string | null, status = 'assigned') {
  database().query(`INSERT INTO ip_pool (id, ip_address, cidr_prefix, gateway, node, location, bridge, status, service_id, created_at, updated_at)
    VALUES (?, ?, 24, '', 'pve1', 'Singapore, SG', 'vmbr0', ?, ?, 0, 0)`)
    .run(crypto.randomUUID(), ip, status, serviceId);
}
function poolRow(ip: string) {
  return database().query<{ status: string; service_id: string | null }, [string]>(
    'SELECT status, service_id FROM ip_pool WHERE ip_address = ?').get(ip)!;
}

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  delete process.env.MICAHOST_TERMINATE_CLEANUP_DELAY_HOURS;
  delete process.env.MICAHOST_TERMINATED_CONTAINER_DELETE;
  ({ database, closeDatabase } = await import('./accounts'));
  shop = await import('./shop');
  const db = database();
  const insert = db.query("INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, 'test', ?, 0)");
  accountId = Number(insert.run('lifecycle@example.test', 'customer').lastInsertRowid);
  adminId = Number(insert.run('lifecycle-admin@example.test', 'admin').lastInsertRowid);
  nodeId = crypto.randomUUID();
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, location, cpu_cores, ram_gb, disk_gb, enabled, created_at, updated_at)
    VALUES (?, 'lifecycle-node', 'mica-agent', 'https://agent.example.test', ?, 'Singapore, SG', 16, 64, 1000, 1, ?, ?)`)
    .run(nodeId, 'x'.repeat(40), Date.now(), Date.now());
  shop.setResourceCleanupVmDeleteForTests(async (node, vmid) => {
    vmDeleteCalls.push([node, vmid]);
    await vmDeleteBehavior();
  });
  shop.setTerminatedContainerDeleteForTests(async (_node, containerId) => {
    containerDeleteCalls.push(containerId);
    await containerDeleteBehavior();
  });
});

afterAll(() => {
  shop.setResourceCleanupVmDeleteForTests(null);
  shop.setTerminatedContainerDeleteForTests(null);
  closeDatabase();
  rmSync(dbPath, { force: true });
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe('lifecycle đợt 23 quarantine queue', () => {
  test('terminate VPS quarantines IP/VMID/NAT until sweep destroy succeeds', async () => {
    const ip = '203.0.113.101';
    const svc = seedService({
      proxmoxNode: 'pve1', vmid: 501, ip,
      infraNodeId: nodeId, natPortStart: 20001, sshPort: 20000,
    });
    seedPoolIp(ip, svc);
    expect(shop.setServiceStatus(svc, 'terminated', adminId)).toBe(true);

    const jobs = cleanupJobs(svc);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ kind: 'vm', status: 'pending', ip_address: ip });
    // IP not back in the pool, identity kept on the row.
    expect(poolRow(ip)).toMatchObject({ status: 'assigned', service_id: svc });
    expect(svcRow(svc)).toMatchObject({ proxmox_vmid: 501, ip_address: ip, nat_port_start: 20001 });
    expect(shop.pickAvailableIpFromPool(database(), { preferredIpAddress: ip })).toBeNull();

    // Same VMID cannot be attached to a new customer yet.
    const other = seedService({ status: 'provisioning' });
    expect(() => shop.attachProxmoxProvisionedVm(other, adminId, {
      proxmoxNode: 'PVE1', proxmoxVmid: 501, hostname: 'x.example.test', ipAddress: '203.0.113.102',
    })).toThrow(/đang chờ xóa/);

    // NAT slot of the quarantined service is skipped by the allocator.
    const natSvc = seedService({ status: 'active' });
    const allocated = shop.allocateNatBlockOnNode(database(), {
      id: nodeId, nat_port_start: 20000, nat_port_end: 20099,
      nat_ports_per_vps: 20, nat_internal_cidr: '10.30.0.0/24',
      nat_public_host: 'nat.example.test',
    } as never, natSvc);
    expect(allocated.sshPort).toBe(20020);

    // Sweep destroys the VM; only then identity/IP/NAT release.
    const result = await shop.deleteTerminatedServiceContainers(Date.now(), 50);
    expect(result.deleted).toBeGreaterThanOrEqual(1);
    expect(vmDeleteCalls).toContainEqual(['pve1', 501]);
    expect(cleanupJobs(svc)[0].status).toBe('done');
    expect(svcRow(svc)).toMatchObject({
      proxmox_node: null, proxmox_vmid: null, ip_address: null, nat_port_start: null,
    });
    expect(poolRow(ip)).toMatchObject({ status: 'available', service_id: null });

    // VMID is attachable again after confirmed destroy.
    shop.attachProxmoxProvisionedVm(other, adminId, {
      proxmoxNode: 'pve1', proxmoxVmid: 501, hostname: 'x.example.test', ipAddress: ip,
    });
    expect(svcRow(other).status).toBe('active');
  });

  test('destroy failure backs off and keeps quarantine; retry after backoff releases', async () => {
    const ip = '203.0.113.111';
    const svc = seedService({ proxmoxNode: 'pve1', vmid: 502, ip });
    seedPoolIp(ip, svc);
    shop.setServiceStatus(svc, 'terminated', adminId);
    vmDeleteBehavior = async () => { throw new Error('node unreachable'); };
    const now = Date.now();
    const failed = await shop.deleteTerminatedServiceContainers(now, 50);
    expect(failed.failed).toBeGreaterThanOrEqual(1);
    const job = cleanupJobs(svc)[0];
    expect(job).toMatchObject({ status: 'pending', attempts: 1, retry_after: now + 15 * 60_000 });
    expect(poolRow(ip).status).toBe('assigned');
    const other = seedService({ status: 'provisioning' });
    expect(() => shop.attachProxmoxProvisionedVm(other, adminId, {
      proxmoxNode: 'pve1', proxmoxVmid: 502, hostname: 'y.example.test', ipAddress: '203.0.113.112',
    })).toThrow(/đang chờ xóa/);
    // Inside backoff the sweep does not retry this job.
    const callsBefore = vmDeleteCalls.length;
    await shop.deleteTerminatedServiceContainers(now + 60_000, 50);
    expect(vmDeleteCalls.length).toBe(callsBefore);
    // After backoff, success releases everything.
    vmDeleteBehavior = async () => {};
    await shop.deleteTerminatedServiceContainers(now + 16 * 60_000, 50);
    expect(cleanupJobs(svc)[0].status).toBe('done');
    expect(poolRow(ip).status).toBe('available');
  });

  test('container awaiting deletion cannot be re-attached; sweep never deletes a new owner container', async () => {
    const svc = seedService({
      panelType: 'game', kind: 'hosting', containerId: 'mica-quarantine-1', infraNodeId: nodeId,
    });
    shop.setServiceStatus(svc, 'terminated', adminId);
    expect(cleanupJobs(svc)).toHaveLength(1);
    const other = seedService({ status: 'provisioning', panelType: 'game', kind: 'hosting' });
    expect(() => shop.attachDockerProvisionedContainer(other, adminId, {
      infraNodeId: nodeId, containerId: 'mica-quarantine-1',
      image: 'example/game:1', hostname: 'g.example.test', driver: 'mica-agent',
    })).toThrow(/đang chờ xóa/);
    // Legacy/manual re-pointing bypasses assert: the sweep must park
    // the job as failed-manual instead of deleting the new owner's
    // container.
    database().query(`UPDATE services SET status = 'active', docker_container_id = 'mica-quarantine-1',
      infra_node_id = ? WHERE id = ?`).run(nodeId, other);
    const callsBefore = containerDeleteCalls.length;
    await shop.deleteTerminatedServiceContainers(Date.now(), 50);
    expect(containerDeleteCalls.length).toBe(callsBefore);
    expect(cleanupJobs(svc)[0].status).toBe('failed-manual');
  });

  test('terminate delay env sets retry_after in the future', () => {
    process.env.MICAHOST_TERMINATE_CLEANUP_DELAY_HOURS = '24';
    try {
      const svc = seedService({ proxmoxNode: 'pve1', vmid: 503, ip: '203.0.113.121' });
      const before = Date.now();
      shop.setServiceStatus(svc, 'terminated', adminId);
      const job = cleanupJobs(svc)[0];
      expect(job.retry_after!).toBeGreaterThanOrEqual(before + 24 * 3_600_000 - 1000);
      // Park it far away so later sweeps in this file skip it.
      database().query("UPDATE resource_cleanup_jobs SET retry_after = ? WHERE id = ?")
        .run(Date.now() + 365 * 86_400_000, job.id);
    } finally {
      delete process.env.MICAHOST_TERMINATE_CLEANUP_DELAY_HOURS;
    }
  });
});

describe('lifecycle đợt 23 provisioning lease', () => {
  test('expired lease fails for retry; live lease and Proxmox-job services untouched', () => {
    const stale = seedService({ status: 'pending', panelType: 'game', kind: 'hosting' });
    expect(shop.claimServiceProvision(stale)).toBe(true);
    expect(svcRow(stale).provision_claim_token).not.toBeNull();
    expect(svcRow(stale).provision_claimed_at).not.toBeNull();
    database().query('UPDATE services SET provision_claimed_at = ? WHERE id = ?')
      .run(Date.now() - 6 * 60_000, stale);

    const live = seedService({ status: 'pending', panelType: 'game', kind: 'hosting' });
    expect(shop.claimServiceProvision(live)).toBe(true);

    const proxmoxSvc = seedService({ status: 'pending' });
    expect(shop.claimServiceProvision(proxmoxSvc)).toBe(true);
    database().query('UPDATE services SET provision_claimed_at = ? WHERE id = ?')
      .run(Date.now() - 60 * 60_000, proxmoxSvc);
    database().query(`INSERT INTO proxmox_provision_jobs
      (id, service_id, actor_account_id, node, vmid, phase, task_id, input_json, status, created_at, updated_at)
      VALUES (?, ?, ?, 'pve1', 601, 'clone', 'UPID:pve1:lease', '{}', 'running', ?, ?)`)
      .run(crypto.randomUUID(), proxmoxSvc, adminId, Date.now(), Date.now());

    const failed = shop.failExpiredProvisionLeases(Date.now());
    expect(failed).toBe(1);
    expect(svcRow(stale).status).toBe('failed');
    expect(svcRow(stale).provision_claim_token).toBeNull();
    expect(svcRow(live).status).toBe('provisioning');
    expect(svcRow(proxmoxSvc).status).toBe('provisioning');
    // Retryable: claim works again from failed.
    expect(shop.claimServiceProvision(stale)).toBe(true);
    database().query("UPDATE services SET status = 'failed', provision_claim_token = NULL WHERE id = ?").run(stale);
    database().query("UPDATE services SET status = 'failed', provision_claim_token = NULL WHERE id = ?").run(live);
    database().query("UPDATE proxmox_provision_jobs SET status = 'failed' WHERE service_id = ?").run(proxmoxSvc);
    database().query("UPDATE services SET status = 'failed', provision_claim_token = NULL WHERE id = ?").run(proxmoxSvc);
  });
});

describe('lifecycle đợt 23 Proxmox job caps', () => {
  test('job past age cap fails with cleanup; 21st job is reached by rotation', async () => {
    const savedFetch = globalThis.fetch;
    process.env.MICAHOST_PROXMOX_URL = 'https://pve.example.test:8006';
    process.env.MICAHOST_PROXMOX_TOKEN_ID = 'root@pam!micahost';
    process.env.MICAHOST_PROXMOX_TOKEN_SECRET = 'test-secret';
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.includes('/tasks/')) {
        return Response.json({ data: { status: 'running' } });
      }
      return Response.json({ data: null });
    }) as typeof fetch;
    try {
      const now = Date.now();
      const jobIds: string[] = [];
      for (let i = 0; i < 21; i += 1) {
        const svc = seedService({ status: 'provisioning', proxmoxNode: 'pve1', vmid: 700 + i });
        const jobId = crypto.randomUUID();
        jobIds.push(jobId);
        database().query(`INSERT INTO proxmox_provision_jobs
          (id, service_id, actor_account_id, node, vmid, phase, task_id, input_json, status, created_at, updated_at)
          VALUES (?, ?, ?, 'pve1', ?, 'clone', ?, '{}', 'running', ?, ?)`)
          .run(jobId, svc, adminId, 700 + i, `UPID:pve1:job${i}`, now - 60_000, now - 100_000 + i * 1000);
      }
      // Age-cap victim: oldest updated_at, created 7h ago.
      const oldSvc = seedService({ status: 'provisioning', proxmoxNode: 'pve1', vmid: 799 });
      const oldJobId = crypto.randomUUID();
      database().query(`INSERT INTO proxmox_provision_jobs
        (id, service_id, actor_account_id, node, vmid, phase, task_id, input_json, status, created_at, updated_at)
        VALUES (?, ?, ?, 'pve1', 799, 'clone', 'UPID:pve1:old', '{}', 'running', ?, ?)`)
        .run(oldJobId, oldSvc, adminId, now - 7 * 3_600_000, now - 200_000);

      await shop.processProxmoxProvisionJobsOnce();
      const oldJob = database().query<{ status: string }, [string]>(
        'SELECT status FROM proxmox_provision_jobs WHERE id = ?').get(oldJobId)!;
      expect(oldJob.status).toBe('failed');
      expect(svcRow(oldSvc).status).toBe('failed');
      expect(cleanupJobs(oldSvc).some((j) => j.kind === 'vm' && j.status === 'pending')).toBe(true);

      // First pass touches 20 (incl. the failed one); second pass
      // must reach the jobs beyond the first 20.
      await shop.processProxmoxProvisionJobsOnce();
      const touched = database().query<{ n: number }, Array<string | number>>(
        `SELECT COUNT(*) AS n FROM proxmox_provision_jobs
          WHERE id IN (${jobIds.map(() => '?').join(',')}) AND updated_at > ?`,
      ).get(...jobIds, now - 1000)!;
      expect(touched.n).toBe(21);
      // Park these jobs/services so later sweeps skip them.
      database().query(`UPDATE proxmox_provision_jobs SET status = 'failed'
        WHERE id IN (${jobIds.map(() => '?').join(',')})`).run(...jobIds);
      database().query(`UPDATE resource_cleanup_jobs SET retry_after = ?
        WHERE service_id = ?`).run(Date.now() + 365 * 86_400_000, oldSvc);
    } finally {
      globalThis.fetch = savedFetch;
      delete process.env.MICAHOST_PROXMOX_URL;
      delete process.env.MICAHOST_PROXMOX_TOKEN_ID;
      delete process.env.MICAHOST_PROXMOX_TOKEN_SECRET;
    }
  });
});

describe('lifecycle đợt 23 Proxmox read failures + attach without IP', () => {
  test('21st consecutive task-read failure fails job with cleanup', async () => {
    const savedFetch = globalThis.fetch;
    process.env.MICAHOST_PROXMOX_URL = 'https://pve.example.test:8006';
    process.env.MICAHOST_PROXMOX_TOKEN_ID = 'root@pam!micahost';
    process.env.MICAHOST_PROXMOX_TOKEN_SECRET = 'test-secret';
    globalThis.fetch = (async () => Response.json({ data: null }, { status: 500 })) as unknown as typeof fetch;
    try {
      const svc = seedService({ status: 'provisioning', proxmoxNode: 'pve1', vmid: 750 });
      const jobId = crypto.randomUUID();
      database().query(`INSERT INTO proxmox_provision_jobs
        (id, service_id, actor_account_id, node, vmid, phase, task_id, input_json, status, task_read_failures, created_at, updated_at)
        VALUES (?, ?, ?, 'pve1', 750, 'clone', 'UPID:pve1:flaky', '{}', 'running', 20, ?, ?)`)
        .run(jobId, svc, adminId, Date.now(), Date.now());
      await shop.processProxmoxProvisionJobsOnce();
      const job = database().query<{ status: string }, [string]>(
        'SELECT status FROM proxmox_provision_jobs WHERE id = ?').get(jobId)!;
      expect(job.status).toBe('failed');
      expect(svcRow(svc).status).toBe('failed');
      expect(cleanupJobs(svc).some((j) => j.kind === 'vm' && j.status === 'pending')).toBe(true);
      database().query('UPDATE resource_cleanup_jobs SET retry_after = ? WHERE service_id = ?')
        .run(Date.now() + 365 * 86_400_000, svc);
    } finally {
      globalThis.fetch = savedFetch;
      delete process.env.MICAHOST_PROXMOX_URL;
      delete process.env.MICAHOST_PROXMOX_TOKEN_ID;
      delete process.env.MICAHOST_PROXMOX_TOKEN_SECRET;
    }
  });

  test('start job completes without IP: service failed for retry, VM queued for cleanup', async () => {
    const savedFetch = globalThis.fetch;
    process.env.MICAHOST_PROXMOX_URL = 'https://pve.example.test:8006';
    process.env.MICAHOST_PROXMOX_TOKEN_ID = 'root@pam!micahost';
    process.env.MICAHOST_PROXMOX_TOKEN_SECRET = 'test-secret';
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (url.pathname.includes('/tasks/')) {
        return Response.json({ data: { status: 'stopped', exitstatus: 'OK' } });
      }
      // Guest agent reports no usable address.
      return Response.json({ data: { result: [] } });
    }) as typeof fetch;
    try {
      const svc = seedService({ status: 'provisioning', proxmoxNode: 'pve1', vmid: 751 });
      const jobId = crypto.randomUUID();
      const input = {
        node: 'pve1', templateVmid: 9000, newVmid: 751, hostname: 'noip.example.test',
        storage: 'local-lvm', bridge: 'vmbr0', cores: 1, memoryMb: 2048, diskGb: 20,
        ipCidr: 'dhcp', sshUsername: 'root', startAfterCreate: true,
      };
      database().query(`INSERT INTO proxmox_provision_jobs
        (id, service_id, actor_account_id, node, vmid, phase, task_id, input_json, status, created_at, updated_at)
        VALUES (?, ?, ?, 'pve1', 751, 'start', 'UPID:pve1:start751', ?, 'running', ?, ?)`)
        .run(jobId, svc, adminId, JSON.stringify(input), Date.now(), Date.now());
      await shop.processProxmoxProvisionJobsOnce();
      const job = database().query<{ status: string }, [string]>(
        'SELECT status FROM proxmox_provision_jobs WHERE id = ?').get(jobId)!;
      expect(job.status).toBe('failed');
      expect(svcRow(svc).status).toBe('failed');
      expect(cleanupJobs(svc).some((j) => j.kind === 'vm' && j.status === 'pending')).toBe(true);
      database().query('UPDATE resource_cleanup_jobs SET retry_after = ? WHERE service_id = ?')
        .run(Date.now() + 365 * 86_400_000, svc);
    } finally {
      globalThis.fetch = savedFetch;
      delete process.env.MICAHOST_PROXMOX_URL;
      delete process.env.MICAHOST_PROXMOX_TOKEN_ID;
      delete process.env.MICAHOST_PROXMOX_TOKEN_SECRET;
    }
  });
});

describe('lifecycle đợt 23 identity unique indexes', () => {
  test('duplicate VMID/container/public IP blocked; NAT internal IP repeats across nodes only', () => {
    seedService({ proxmoxNode: 'pve1', vmid: 801, ip: '203.0.113.201' });
    expect(() => seedService({ proxmoxNode: 'PVE1', vmid: 801 })).toThrow();
    expect(() => seedService({ ip: '203.0.113.201' })).toThrow();

    seedService({ panelType: 'game', kind: 'hosting', containerId: 'mica-dup-1', infraNodeId: nodeId });
    expect(() => seedService({
      panelType: 'game', kind: 'hosting', containerId: 'mica-dup-1', infraNodeId: nodeId,
    })).toThrow();

    const otherNode = crypto.randomUUID();
    database().query(`INSERT INTO infra_nodes (id, name, driver, endpoint, auth_token, location, created_at, updated_at)
      VALUES (?, 'lifecycle-node-2', 'docker', 'http://127.0.0.1:9', '', 'Singapore, SG', ?, ?)`)
      .run(otherNode, Date.now(), Date.now());
    seedService({ ip: '10.40.0.5', infraNodeId: nodeId, natPortStart: 21001, sshPort: 21000 });
    // Same internal IP on another node is legitimate NAT reuse.
    seedService({ ip: '10.40.0.5', infraNodeId: otherNode, natPortStart: 21001, sshPort: 21000 });
    // Same node: private IP and NAT slot are unique.
    expect(() => seedService({ ip: '10.40.0.5', infraNodeId: nodeId })).toThrow();
    expect(() => seedService({ infraNodeId: nodeId, natPortStart: 21001 })).toThrow();
  });

  test('legacy duplicate data warns instead of crashing boot', () => {
    const legacyPath = join(tmpdir(), `micahost-lifecycle-legacy-${crypto.randomUUID()}.sqlite`);
    try {
      closeDatabase();
      process.env.MICAHOST_DB = legacyPath;
      const legacyDb = database();
      const acct = Number(legacyDb.query(
        "INSERT INTO accounts (email, password_hash, role, balance) VALUES ('legacy@example.test', 'x', 'customer', 0)",
      ).run().lastInsertRowid);
      legacyDb.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
        VALUES ('legacy-vps', 'vps', 'vps', 'Legacy', '1', '1', '1', '-', 1, '[]', 1, 0, 0)`).run();
      // Simulate pre-index data: drop the index, insert duplicates.
      legacyDb.run('DROP INDEX services_proxmox_vmid_unique');
      for (let i = 0; i < 2; i += 1) {
        const orderId = crypto.randomUUID();
        legacyDb.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
          VALUES (?, ?, 'legacy-vps', 'Legacy', 'vps', 'vps', 'SG', '1', '1', '1', 1, 1, 1, 'active', 0)`).run(orderId, acct);
        legacyDb.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, proxmox_node, proxmox_vmid, created_at, expires_at)
          VALUES (?, ?, ?, 'Legacy', 'vps', 'vps', 'SG', '1', '1', '1', 'active', 'pve1', 901, 0, 9999999999999)`)
          .run(crypto.randomUUID(), orderId, acct);
      }
      closeDatabase();
      // Reboot on duplicate data: no crash, index stays absent.
      const reopened = database();
      const index = reopened.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'services_proxmox_vmid_unique'",
      ).get();
      expect(index ?? null).toBeNull();
      const count = reopened.query<{ n: number }, []>(
        'SELECT COUNT(*) AS n FROM services WHERE proxmox_vmid = 901').get()!;
      expect(count.n).toBe(2);
    } finally {
      closeDatabase();
      process.env.MICAHOST_DB = dbPath;
      database();
      rmSync(legacyPath, { force: true });
      rmSync(`${legacyPath}-wal`, { force: true });
      rmSync(`${legacyPath}-shm`, { force: true });
    }
  });
});

describe('lifecycle đợt 23 orphan container from agent error', () => {
  test('agent error carrying containerId enqueues cleanup', async () => {
    const savedFetch = globalThis.fetch;
    process.env.MICAHOST_IMAGE_PIN_RESOLVE = 'off';
    globalThis.fetch = (async () => Response.json(
      { error: 'container start failed', id: 'agent-orphan-1' },
      { status: 500 },
    )) as unknown as typeof fetch;
    try {
      const productId = 'lifecycle-web-agent';
      database().query(`INSERT OR IGNORE INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
        VALUES (?, 'hosting', 'web', 'Lifecycle Web', '1 vCPU', '2 GB', '20 GB', '-', 99000, '["Singapore, SG"]', 1, 0, ?, 0)`)
        .run(productId, JSON.stringify({ dockerImage: 'example/web:1.0', infraNodeId: nodeId, port: 80 }));
      const svc = seedService({
        status: 'pending', panelType: 'web', kind: 'hosting', productId,
      });
      const result = await shop.autoProvisionService(svc, adminId, true);
      expect(result.status).toBe('failed');
      const jobs = cleanupJobs(svc);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ kind: 'container', status: 'pending', container_id: 'agent-orphan-1' });
      // Sweep deletes the orphan through the queue.
      await shop.deleteTerminatedServiceContainers(Date.now(), 50);
      expect(containerDeleteCalls).toContain('agent-orphan-1');
      expect(cleanupJobs(svc)[0].status).toBe('done');
    } finally {
      globalThis.fetch = savedFetch;
      delete process.env.MICAHOST_IMAGE_PIN_RESOLVE;
    }
  });
});
