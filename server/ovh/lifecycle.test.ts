import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockOvhClient, OvhApiError } from './client';
import { ManualProvider, MockProvider, OvhProvider } from '../providers';

const dbPath = join(tmpdir(), `micahost-lifecycle-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
let prov: typeof import('./provisioning');
let shop: typeof import('../shop');
let closeDatabase: typeof import('../accounts').closeDatabase;
let database: typeof import('../accounts').database;
let adminId = 0;

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  prov = await import('./provisioning');
  shop = await import('../shop');
  ({ closeDatabase, database } = await import('../accounts'));
  closeDatabase();
  adminId = Number(database().query(
    "INSERT INTO accounts (email, password_hash, role) VALUES ('admin@lifecycle.test', 'test', 'admin')",
  ).run().lastInsertRowid);
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

const actor = () => ({ id: adminId, email: 'admin@lifecycle.test' });
let seq = 0;
const nodeName = () => `lc-node-${++seq}`;

test('lifecycle: failure at every stage records state, guidance, retry resumes', async () => {
  const stages = [
    { method: 'createCart', failedFrom: 'selected' },
    { method: 'checkoutCart', failedFrom: 'cart_created' },
    { method: 'getOrder', failedFrom: 'awaiting_delivery' },
    { method: 'installOs', failedFrom: 'installing_os' },
  ] as const;
  for (const stage of stages) {
    const mock = new MockOvhClient();
    // Definite HTTP rejection: safe to retry, no ambiguous billing.
    mock.failNext.set(stage.method, new OvhApiError(503, 'unavailable', `fail ${stage.method}`));
    const p = prov.createProvisioning({
      planId: 'rise-game-1', region: 'sgp', nodeName: nodeName(), mock: true,
    });
    expect(p.providerId).toBe('ovh');
    expect(p.quoteMonthlyUsd).toBe(72);
    expect(p.quoteSetupUsd).toBe(72);
    const failed = await prov.runProvisioning(p.id, { client: mock });
    expect(failed.state).toBe('failed');
    expect(failed.failedFrom).toBe(stage.failedFrom);
    expect(failed.error).toContain(stage.method);
    const guidance = prov.provisioningGuidance(failed);
    expect(guidance.billing).toBe('mock');
    expect(guidance.canRetry).toBe(true);
    prov.retryProvisioning(p.id);
    const done = await prov.runProvisioning(p.id, { client: mock });
    expect(done.state).toBe('ready');
    expect(mock.orders.size).toBe(1); // never a duplicate order
    // Idempotent re-run: ready is terminal, no more provider calls.
    const callsBefore = mock.calls.length;
    expect((await prov.runProvisioning(p.id, { client: mock })).state).toBe('ready');
    expect(mock.calls.length).toBe(callsBefore);
  }
});

test('lifecycle: health-check failure keeps node disabled, retry passes', async () => {
  const mock = new MockOvhClient();
  const p = prov.createProvisioning({
    planId: 'rise-game-1', region: 'sgp', nodeName: nodeName(), mock: true,
  });
  let healthy = false;
  const failed = await prov.runProvisioning(p.id, {
    client: mock, healthCheck: async () => healthy,
  });
  expect(failed.state).toBe('failed');
  expect(failed.failedFrom).toBe('health_check');
  expect(shop.getInfraNode(failed.infraNodeId)!.enabled).toBe(0);
  healthy = true;
  prov.retryProvisioning(p.id);
  const done = await prov.runProvisioning(p.id, {
    client: mock, healthCheck: async () => healthy,
  });
  expect(done.state).toBe('ready');
  expect(shop.getInfraNode(done.infraNodeId)!.enabled).toBe(0); // still gated
});

test('guidance: billing risk escalates none -> possible -> active (real records)', async () => {
  const p = prov.createProvisioning({
    planId: 'rise-game-1', region: 'sgp', nodeName: nodeName(), mock: false,
  });
  expect(prov.provisioningGuidance(p)).toMatchObject({ billing: 'none', code: 'BeforeOrder' });
  // Cancel before checkout is free and needs no ack.
  const cancelled = prov.cancelProvisioning(p.id, { actor: actor() });
  expect(cancelled.state).toBe('cancelled');
  expect(prov.provisioningGuidance(cancelled).code).toBe('Cancelled');
  // Cancelled is terminal for advance.
  expect((await prov.runProvisioning(p.id, { client: new MockOvhClient() })).state).toBe('cancelled');

  const ambiguous = prov.createProvisioning({
    planId: 'rise-game-1', region: 'sgp', nodeName: nodeName(), mock: false,
  });
  database().query('UPDATE ovh_provisioning SET checkout_attempted_at = ? WHERE id = ?')
    .run(Date.now(), ambiguous.id);
  const g = prov.provisioningGuidance(prov.getProvisioning(ambiguous.id)!);
  expect(g).toMatchObject({ billing: 'possible', code: 'CheckoutAmbiguous', cancelNeedsBillingAck: true });
  expect(() => prov.cancelProvisioning(ambiguous.id)).toThrow('không dừng hóa đơn');
  expect(prov.cancelProvisioning(ambiguous.id, { acknowledgeBilling: true }).state).toBe('cancelled');
});

test('cancel after order requires billing ack and disables the node', async () => {
  const provider = new MockProvider();
  const p = prov.createProvisioning({
    planId: 'rise-game-1', region: 'sgp', nodeName: nodeName(), mock: false, providerId: 'mock',
  });
  const done = await prov.runProvisioning(p.id, { provider });
  expect(done.state).toBe('ready');
  expect(done.orderRef).toBeTruthy();
  expect(prov.provisioningGuidance(done)).toMatchObject({ billing: 'active', code: 'ReadyDisabled' });
  expect(() => prov.cancelProvisioning(p.id)).toThrow('không dừng hóa đơn');
  const cancelled = prov.cancelProvisioning(p.id, { acknowledgeBilling: true, actor: actor() });
  expect(cancelled.state).toBe('cancelled');
  expect(shop.getInfraNode(done.infraNodeId)!.enabled).toBe(0);
});

test('enable gates: mock never, bare hostname never, unhealthy never, then ok', async () => {
  const mockP = prov.createProvisioning({
    planId: 'rise-game-1', region: 'sgp', nodeName: nodeName(), mock: true,
  });
  await prov.runProvisioning(mockP.id, { client: new MockOvhClient() });
  await expect(prov.enableProvisionedNode(mockP.id, {
    actor: actor(), healthCheck: async () => true,
  })).rejects.toThrow('mock');

  const provider = new MockProvider();
  const p = prov.createProvisioning({
    planId: 'rise-game-1', region: 'sgp', nodeName: nodeName(), mock: false, providerId: 'mock',
  });
  const done = await prov.runProvisioning(p.id, { provider });
  // Endpoint is https://<nodeName> (no dotted hostname) -> blocked.
  await expect(prov.enableProvisionedNode(p.id, {
    actor: actor(), healthCheck: async () => true,
  })).rejects.toThrow('HTTPS hostname');
  const node = shop.getInfraNodeWithToken(done.infraNodeId)!;
  shop.saveInfraNode({
    id: node.id, name: node.name, driver: node.driver,
    endpoint: 'https://node1.example.com', authToken: node.auth_token,
    location: node.location, cpuCores: node.cpu_cores, ramGb: node.ram_gb,
    diskGb: node.disk_gb, enabled: false, actorId: adminId,
  });
  await expect(prov.enableProvisionedNode(p.id, {
    actor: actor(), healthCheck: async () => false,
  })).rejects.toThrow('health check');
  expect(shop.getInfraNode(node.id)!.enabled).toBe(0);
  const enabled = await prov.enableProvisionedNode(p.id, {
    actor: actor(), healthCheck: async () => true,
  });
  expect(enabled.enabled).toBe(1);
  const audit = database().query<{ action: string }, [string]>(
    'SELECT action FROM admin_audit_logs WHERE target_id = ? ORDER BY id DESC LIMIT 1',
  ).get(p.id)!;
  expect(audit.action).toBe('Bật node đã cấp phát');
});

test('node ops: confirmations proportional to danger, audited, reinstall disables', async () => {
  const provider = new MockProvider();
  const p = prov.createProvisioning({
    planId: 'rise-game-1', region: 'sgp', nodeName: nodeName(), mock: false, providerId: 'mock',
  });
  const done = await prov.runProvisioning(p.id, { provider });

  // Read-only ops need no confirmation.
  expect((await prov.runNodeOperation(p.id, 'health', { provider, actor: actor() })).detail)
    .toContain('mock');
  expect((await prov.runNodeOperation(p.id, 'ips', { provider })).ips).toEqual(['203.0.113.10']);

  // Power ops need explicit confirm.
  await expect(prov.runNodeOperation(p.id, 'reboot', { provider })).rejects.toThrow('xác nhận');
  await prov.runNodeOperation(p.id, 'stop', { provider, confirm: true, actor: actor() });
  expect(provider.powerState).toBe('off');
  await prov.runNodeOperation(p.id, 'start', { provider, confirm: true, actor: actor() });
  expect(provider.powerState).toBe('on');

  // Destructive ops need the typed node name.
  await expect(prov.runNodeOperation(p.id, 'reinstall', { provider, confirm: true }))
    .rejects.toThrow('gõ đúng tên node');
  await expect(prov.runNodeOperation(p.id, 'terminate', { provider, confirmText: 'wrong' }))
    .rejects.toThrow('gõ đúng tên node');

  const reinstalled = await prov.runNodeOperation(p.id, 'reinstall', {
    provider, confirmText: done.nodeName, actor: actor(),
  });
  expect(reinstalled.detail).toContain('bootstrap');
  expect(shop.getInfraNode(done.infraNodeId)!.enabled).toBe(0);
  expect(reinstalled.provisioning.lastOp).toBe('reinstall');

  const terminated = await prov.runNodeOperation(p.id, 'terminate', {
    provider, confirmText: done.nodeName, actor: actor(),
  });
  expect(terminated.provisioning.state).toBe('cancelled');
  expect(provider.terminated).toBe(true);

  const actions = database().query<{ action: string }, [string]>(
    'SELECT action FROM admin_audit_logs WHERE target_id = ? ORDER BY id',
  ).all(p.id).map((r) => r.action);
  expect(actions).toContain('Thao tác node: health');
  expect(actions).toContain('Thao tác node: reinstall');
  expect(actions).toContain('Thao tác node: terminate');
});

test('node ops on OVH: start/stop/terminate unsupported with billing guidance, audited failure', async () => {
  const provider = new OvhProvider(new MockOvhClient());
  const p = prov.createProvisioning({
    planId: 'rise-game-1', region: 'sgp', nodeName: nodeName(), mock: true,
  });
  const done = await prov.runProvisioning(p.id, { provider });
  await expect(prov.runNodeOperation(p.id, 'stop', { provider, confirm: true, actor: actor() }))
    .rejects.toThrow('không dừng tính phí');
  await expect(prov.runNodeOperation(p.id, 'terminate', {
    provider, confirmText: done.nodeName, actor: actor(),
  })).rejects.toThrow('vẫn tính phí');
  // Failed ops do not cancel the record or pretend billing stopped.
  expect(prov.getProvisioning(p.id)!.state).toBe('ready');
  const failures = database().query<{ action: string }, [string]>(
    "SELECT action FROM admin_audit_logs WHERE target_id = ? AND action LIKE 'Thao tác node thất bại%'",
  ).all(p.id);
  expect(failures.length).toBe(2);
  // Reboot is supported on bare metal.
  const reboot = await prov.runNodeOperation(p.id, 'reboot', { provider, confirm: true });
  expect(reboot.taskId).toBeTruthy();
});

test('manual provider provisioning: no order, no install, registers disabled node', async () => {
  const provider = new ManualProvider({ machineId: 'home-1', ip: '198.51.100.7' });
  const p = prov.createProvisioning({
    planId: 'manual-node', region: 'manual', nodeName: nodeName(),
    mock: false, providerId: 'manual',
  });
  expect(p.quoteMonthlyUsd).toBe(0);
  const done = await prov.runProvisioning(p.id, {
    provider, healthCheck: async () => true,
  });
  expect(done.state).toBe('ready');
  expect(done.serviceName).toBe('home-1');
  expect(done.ip).toBe('198.51.100.7');
  expect(shop.getInfraNode(done.infraNodeId)!.enabled).toBe(0);
  expect(prov.getProvisioningByNodeId(done.infraNodeId)!.id).toBe(p.id);
});

test('admin gating: every lifecycle/rotation intent is full-admin only in the route', async () => {
  const { readFileSync } = await import('node:fs');
  const page = readFileSync(new URL('../../src/pages/admin/[...section].astro', import.meta.url), 'utf8');
  for (const intent of [
    'create-ovh-provisioning', 'advance-ovh-provisioning', 'node-op',
    'cancel-provisioning', 'enable-provisioned-node', 'show-bootstrap',
  ]) {
    const at = page.indexOf(`intent === '${intent}'`);
    expect(at).toBeGreaterThan(-1);
    // The fullAdmin guard sits in the first lines of each handler.
    expect(page.slice(at, at + 400)).toContain('if (!fullAdmin)');
  }
  const rotationAt = page.indexOf("intent.startsWith('rotate-token-')");
  expect(rotationAt).toBeGreaterThan(-1);
  expect(page.slice(rotationAt, rotationAt + 400)).toContain('if (!fullAdmin)');
  // Secrets render once in-response, never via redirect query params.
  expect(page).not.toContain('ovh_flash=${encodeURIComponent(bootstrap');
  expect(page).not.toContain('rotationSnippet.snippet)}');
});

test('guidance: manual node never reports provider billing', async () => {
  const p = prov.createProvisioning({
    planId: 'manual-node', region: 'manual', nodeName: nodeName(),
    mock: false, providerId: 'manual',
  });
  const done = await prov.runProvisioning(p.id, {
    provider: new ManualProvider({ machineId: 'home-2', ip: '198.51.100.8' }),
    healthCheck: async () => true,
  });
  expect(done.state).toBe('ready');
  expect(prov.provisioningGuidance(done)).toMatchObject({
    billing: 'none', code: 'Manual', cancelNeedsBillingAck: false,
  });
  expect(prov.cancelProvisioning(p.id).state).toBe('cancelled');
});

/* ---- bughunt7 M3/L2/L11 regressions ---- */

test('M3: cancel/retry/node-op refuse while advance claim is live', async () => {
  const p = prov.createProvisioning({
    planId: 'rise-game-1', region: 'sgp', nodeName: nodeName(), mock: false,
  });
  database().query(
    'UPDATE ovh_provisioning SET claim_token = ?, claim_expires_at = ?, service_name = ? WHERE id = ?',
  ).run('claim-x', Date.now() + 60_000, 'svc-1', p.id);
  expect(() => prov.cancelProvisioning(p.id, { acknowledgeBilling: true }))
    .toThrow(/đang được chạy/);
  await expect(prov.runNodeOperation(p.id, 'reinstall', {
    provider: new MockProvider(), confirmText: p.nodeName,
  })).rejects.toThrow(/đang được chạy/);
  expect(prov.getProvisioning(p.id)!.state).toBe('selected');
  database().query('UPDATE ovh_provisioning SET claim_expires_at = 0 WHERE id = ?').run(p.id);
  expect(prov.cancelProvisioning(p.id, { acknowledgeBilling: true }).state).toBe('cancelled');
});

test('M3: cancel landing during checkout is not overwritten by advance', async () => {
  const inner = new MockProvider();
  const p = prov.createProvisioning({
    planId: 'rise-game-1', region: 'sgp', nodeName: nodeName(), mock: false, providerId: 'mock',
  });
  await prov.advanceProvisioning(p.id, { provider: inner }); // -> cart_created
  expect(prov.getProvisioning(p.id)!.state).toBe('cart_created');
  let cancelled = false;
  const provider = Object.create(inner) as typeof inner;
  provider.checkout = async (cartId: string, key: string) => {
    const order = await inner.checkout(cartId, key);
    if (!cancelled) {
      cancelled = true;
      /* Simulate the claim having expired mid-checkout and admin B's
         cancel landing before advance writes back. */
      database().query(
        "UPDATE ovh_provisioning SET state = 'cancelled', claim_expires_at = 0 WHERE id = ?",
      ).run(p.id);
    }
    return order;
  };
  const after = await prov.advanceProvisioning(p.id, { provider });
  expect(after.state).toBe('cancelled');
});

test('L2/L11: cancelled-ambiguous keeps billing warning; ready-enabled label; unknown provider rejected', () => {
  const p = prov.createProvisioning({
    planId: 'rise-game-1', region: 'sgp', nodeName: nodeName(), mock: false,
  });
  database().query('UPDATE ovh_provisioning SET checkout_attempted_at = ? WHERE id = ?')
    .run(Date.now(), p.id);
  const cancelled = prov.cancelProvisioning(p.id, { acknowledgeBilling: true });
  expect(prov.provisioningGuidance(cancelled))
    .toMatchObject({ billing: 'possible', code: 'CheckoutAmbiguous' });
  const ready = { ...cancelled, state: 'ready' as const, orderRef: '123' };
  expect(prov.provisioningGuidance(ready, { nodeEnabled: true }).code).toBe('ReadyEnabled');
  expect(prov.provisioningGuidance(ready, { nodeEnabled: false }).code).toBe('ReadyDisabled');
  expect(() => prov.createProvisioning({
    planId: 'rise-game-1', region: 'sgp', nodeName: nodeName(), mock: false,
    providerId: 'evil-provider',
  })).toThrow(/Provider không hợp lệ/);
});

test('M7: checkout completing after cancel persists orphan order ref + audit', async () => {
  const provider = new MockProvider();
  const p = prov.createProvisioning({
    planId: 'rise-game-1', region: 'sgp', nodeName: nodeName(), mock: false, providerId: 'mock',
  });
  await prov.advanceProvisioning(p.id, { provider }); // selected -> cart_created
  expect(prov.getProvisioning(p.id)!.state).toBe('cart_created');
  const cancellingProvider = new Proxy(provider, {
    get(target, prop, receiver) {
      if (prop === 'checkout') {
        return async (...args: unknown[]) => {
          const order = await (target.checkout as (...a: unknown[]) => Promise<unknown>)(...args);
          // Claim expired + cancel landed during the provider call.
          database().query(
            "UPDATE ovh_provisioning SET state = 'cancelled', claim_expires_at = 0 WHERE id = ?",
          ).run(p.id);
          return order;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const after = await prov.advanceProvisioning(p.id, { provider: cancellingProvider as never });
  expect(after.state).toBe('cancelled');
  expect(after.orderRef).toBe('');
  expect(after.orphanRefs.order_ref).toBeTruthy();
  expect(after.lastOp).toBe('orphan-refs');
  // Guidance treats the orphan order as billing-active, not free.
  const real = { ...after, mock: false };
  expect(prov.provisioningGuidance(real).billing).toBe('active');
  const audit = database().query<{ n: number }, [string]>(
    "SELECT COUNT(*) AS n FROM admin_audit_logs WHERE target_id = ? AND action LIKE '%orphan%'",
  ).get(p.id);
  expect(audit?.n).toBeGreaterThanOrEqual(1);
});

test('M7: re-cancel retries node disable (incl. orphan-registered node)', async () => {
  const provider = new MockProvider();
  const p = prov.createProvisioning({
    planId: 'rise-game-1', region: 'sgp', nodeName: nodeName(), mock: false, providerId: 'mock',
  });
  const done = await prov.runProvisioning(p.id, { provider });
  const node = shop.getInfraNode(done.infraNodeId)!;
  const enable = () => shop.saveInfraNode({
    id: node.id, name: node.name, driver: node.driver, endpoint: node.endpoint,
    defaultNode: node.default_node, location: node.location,
    cpuCores: node.cpu_cores, ramGb: node.ram_gb, diskGb: node.disk_gb,
    enabled: true, actorId: adminId,
  });
  enable();
  prov.cancelProvisioning(p.id, { acknowledgeBilling: true, actor: actor() });
  expect(shop.getInfraNode(done.infraNodeId)!.enabled).toBe(0);
  // Node somehow re-enabled (or first disable threw): re-cancel fixes it.
  enable();
  expect(shop.getInfraNode(done.infraNodeId)!.enabled).toBe(1);
  const again = prov.cancelProvisioning(p.id, { acknowledgeBilling: true, actor: actor() });
  expect(again.state).toBe('cancelled');
  expect(shop.getInfraNode(done.infraNodeId)!.enabled).toBe(0);
});
