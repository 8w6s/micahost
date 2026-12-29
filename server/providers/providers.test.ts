import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { HttpOvhClient, MockOvhClient } from '../ovh/client';
import {
  ManualProvider,
  MockProvider,
  OvhProvider,
  ProviderUnsupportedError,
  listProviderDescriptors,
  resolveProvider,
  type InfraProvider,
} from './index';

/** One contract, every provider: quote -> cart -> checkout ->
 *  reconcile -> delivery -> machine -> IPs -> health -> ops ->
 *  terminate, with capability-gated branches asserted honestly. */
async function runContract(provider: InfraProvider, planId: string, region: string) {
  const plans = provider.listPlans();
  expect(plans.some((p) => p.id === planId)).toBe(true);

  const quote = await provider.quote(planId, region);
  expect(quote.providerId).toBe(provider.id);
  expect(quote.firstMonthUsd).toBe(quote.monthlyUsd + quote.setupUsd);
  await expect(provider.quote('no-such-plan', region)).rejects.toMatchObject({ code: 'plan_not_found' });

  const request = { planId, region, nodeName: 'contract-1', idempotencyKey: 'contract-key-1' };
  const cartA = await provider.createCart(request);
  const cartB = await provider.createCart(request);
  expect(cartB.cartId).toBe(cartA.cartId); // idempotent cart

  const orderA = await provider.checkout(cartA.cartId, request.idempotencyKey);
  const orderB = await provider.checkout(cartA.cartId, request.idempotencyKey);
  expect(orderB.orderId).toBe(orderA.orderId); // idempotent checkout

  const reconciled = await provider.reconcileOrder(request.idempotencyKey);
  expect(reconciled?.orderId).toBe(orderA.orderId);

  const delivery = await provider.pollDelivery(orderA.orderId);
  expect(delivery.state).toBe('delivered');
  expect(delivery.machineId).toBeTruthy();
  const machineId = delivery.machineId!;

  expect(await provider.listMachines()).toContain(machineId);
  const machine = await provider.getMachine(machineId);
  expect(machine.machineId).toBe(machineId);
  expect(machine.ip).toBeTruthy();

  const ips = await provider.listIps(machineId);
  expect(ips.length).toBeGreaterThan(0);

  const health = await provider.health(machineId);
  expect(typeof health.ok).toBe('boolean');
  expect(health.detail.length).toBeGreaterThan(0);

  if (provider.capabilities.reinstall) {
    const task = await provider.installOs(machineId, 'debian12_64', 'contract-1');
    const polled = await provider.getTask(machineId, task.taskId);
    expect(polled.taskId).toBe(task.taskId);
    expect(Array.isArray(await provider.listTasks(machineId))).toBe(true);
  } else {
    await expect(provider.installOs(machineId, 'debian12_64', 'contract-1'))
      .rejects.toBeInstanceOf(ProviderUnsupportedError);
  }

  if (provider.capabilities.reboot) {
    expect((await provider.reboot(machineId)).taskId).toBeTruthy();
  } else {
    await expect(provider.reboot(machineId)).rejects.toBeInstanceOf(ProviderUnsupportedError);
  }

  for (const op of ['start', 'stop'] as const) {
    if (provider.capabilities[op]) {
      expect((await provider[op](machineId)).taskId).toBeTruthy();
    } else {
      const err = await provider[op](machineId).catch((e) => e) as ProviderUnsupportedError;
      expect(err).toBeInstanceOf(ProviderUnsupportedError);
      expect(err.capability).toBe(op);
      expect(err.guidance.length).toBeGreaterThan(20);
    }
  }

  // Terminate always needs explicit confirmation first.
  await expect(provider.terminate(machineId, { confirm: false }))
    .rejects.toMatchObject({ code: 'terminate_unconfirmed' });
  if (provider.capabilities.terminate) {
    const result = await provider.terminate(machineId, { confirm: true });
    expect(result.terminated).toBe(true);
  } else {
    const err = await provider.terminate(machineId, { confirm: true })
      .catch((e) => e) as ProviderUnsupportedError;
    expect(err).toBeInstanceOf(ProviderUnsupportedError);
    // Billing guidance is mandatory: admin must know money continues.
    expect(err.guidance).toMatch(/tính phí|hóa đơn/);
  }
}

test('contract: mock provider', async () => {
  await runContract(new MockProvider(), 'rise-game-1', 'sgp');
});

test('contract: OVH provider over mock client', async () => {
  const provider = new OvhProvider(new MockOvhClient());
  expect(provider.kind).toBe('mock');
  expect(provider.capabilities.start).toBe(false);
  expect(provider.capabilities.stop).toBe(false);
  expect(provider.capabilities.terminate).toBe(false);
  await runContract(provider, 'rise-game-1', 'sgp');
});

test('contract: manual provider (admin-supplied machine)', async () => {
  const provider = new ManualProvider({ machineId: 'home-node-1', ip: '198.51.100.7' });
  expect(provider.capabilities.order).toBe(false);
  await runContract(provider, 'manual-node', 'manual');
  // Without a machine, delivery stays pending (waiting on admin).
  const empty = new ManualProvider();
  expect((await empty.pollDelivery('manual:x')).state).toBe('pending');
});

/** Fake OVH API v1 over fetch: the full HTTP lifecycle, no network. */
function fakeOvhFetch() {
  const seen: string[] = [];
  let cartCreated = false;
  let orderCreated = false;
  let itemCreated = false;
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? 'GET';
    const path = String(url).replace('https://eu.api.ovh.com/1.0', '');
    seen.push(`${method} ${path}`);
    const json = (body: unknown) => Response.json(body);
    if (method === 'GET' && path === '/order/cart') return json(cartCreated ? ['cart-1'] : []);
    if (method === 'POST' && path === '/order/cart') { cartCreated = true; return json({ cartId: 'cart-1' }); }
    if (method === 'GET' && path === '/order/cart/cart-1') return json({ description: 'micahost:contract-key-1' });
    if (method === 'POST' && path === '/order/cart/cart-1/assign') return json({});
    if (method === 'GET' && path === '/order/cart/cart-1/item') return json(itemCreated ? [11] : []);
    if (method === 'POST' && path === '/order/cart/cart-1/eco') { itemCreated = true; return json({ itemId: 11 }); }
    if (method === 'POST' && path.startsWith('/order/cart/cart-1/item/11/configuration')) return json({});
    if (method === 'GET' && path === '/order/cart/cart-1/checkout') return json({ prices: {} });
    if (method === 'POST' && path === '/order/cart/cart-1/checkout') {
      orderCreated = true;
      return json({ orderId: 42, url: 'https://example.invalid/order/42' });
    }
    if (method === 'GET' && path === '/me/order') return json(orderCreated ? [42] : []);
    if (method === 'GET' && path === '/me/order/42') return json({ orderId: 42, status: 'delivered' });
    if (method === 'GET' && path === '/me/order/42/details') {
      return json([{ domain: 'ns42.ip-203-0-113.example', description: 'contract-key-1' }]);
    }
    if (method === 'GET' && path === '/dedicated/server') return json(['ns42.ip-203-0-113.example']);
    if (method === 'GET' && path === '/dedicated/server/ns42.ip-203-0-113.example') {
      return json({ name: 'ns42.ip-203-0-113.example', ip: '203.0.113.42', state: 'ok', datacenter: 'sgp' });
    }
    if (method === 'POST' && path.endsWith('/reinstall')) return json({ id: 7, status: 'doing', function: 'installOs' });
    if (method === 'POST' && path.endsWith('/reboot')) return json({ id: 8, status: 'doing', function: 'hardReboot' });
    if (method === 'GET' && path.endsWith('/task')) return json([7]);
    if (method === 'GET' && /\/task\/\d+$/.test(path)) return json({ id: 7, status: 'done', function: 'installOs' });
    if (method === 'GET' && path.startsWith('/ip?')) return json(['203.0.113.42']);
    return new Response(JSON.stringify({ errorCode: 'NOT_FOUND' }), { status: 404 });
  };
  return { fetchFn, seen };
}

test('contract: OVH provider over HTTP client (fake OVH API)', async () => {
  const { fetchFn, seen } = fakeOvhFetch();
  const client = new HttpOvhClient(
    {
      endpoint: 'https://eu.api.ovh.com/1.0', appKey: 'ak', appSecret: 'as',
      consumerKey: 'ck', subsidiary: 'SG', allowOrder: true,
    },
    fetchFn as never,
    { 'rise-game-1': 'plan-code-rise-game-1' },
    () => 1_700_000_000,
  );
  const provider = new OvhProvider(client);
  expect(provider.kind).toBe('http');
  await runContract(provider, 'rise-game-1', 'sgp');
  // Checkout really went through cart -> assign -> eco -> checkout.
  expect(seen).toContain('POST /order/cart/cart-1/eco');
  expect(seen).toContain('POST /order/cart/cart-1/checkout');
});

test('OVH HTTP checkout stays locked without ALLOW_ORDER (provider level)', async () => {
  const { fetchFn, seen } = fakeOvhFetch();
  const client = new HttpOvhClient(
    {
      endpoint: 'https://eu.api.ovh.com/1.0', appKey: 'ak', appSecret: 'as',
      consumerKey: 'ck', subsidiary: 'SG', allowOrder: false,
    },
    fetchFn as never,
    { 'rise-game-1': 'plan-code-rise-game-1' },
  );
  const provider = new OvhProvider(client);
  await expect(provider.checkout('cart-1', 'k')).rejects.toMatchObject({ code: 'order_disabled' });
  expect(seen).toHaveLength(0); // guard fires before any network call
});

test('registry: descriptors + resolve (OVH unconfigured = mock demo)', () => {
  const descriptors = listProviderDescriptors({});
  expect(descriptors.map((d) => d.id)).toEqual(['ovh', 'manual', 'mock']);
  expect(descriptors[0].configured).toBe(false);
  expect(descriptors[0].kind).toBe('mock');
  expect(resolveProvider('ovh', {})?.kind).toBe('mock');
  expect(resolveProvider('manual', {})?.id).toBe('manual');
  expect(resolveProvider('nope', {})).toBeNull();
  const configured = listProviderDescriptors({
    MICAHOST_ENABLE_INFRA: '1',
    MICAHOST_OVH_APP_KEY: 'ak', MICAHOST_OVH_APP_SECRET: 'as', MICAHOST_OVH_CONSUMER_KEY: 'ck',
  });
  expect(configured[0].configured).toBe(true);
  expect(configured[0].kind).toBe('http');
});
