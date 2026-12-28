import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'micahost-stock-'));
process.env.MICAHOST_DB = join(dir, 'stock.sqlite');
const accounts = await import('../accounts');
const stock = await import('./stock-watch');

beforeAll(() => {
  accounts.database();
}, 60_000);

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

// Shape captured from the live public API on 2026-12-28 (both plans
// unavailable at sgp at check time).
const liveShape = (planCode: string, availability: string) => ([
  {
    fqn: `${planCode}.ram-32g-ecc-2400.softraid-2x512nvme`,
    memory: 'ram-32g-ecc-2400',
    planCode,
    datacenters: [{ availability, datacenter: 'sgp' }],
  },
  {
    fqn: `${planCode}.ram-64g-ecc-2400.softraid-2x512nvme`,
    memory: 'ram-64g-ecc-2400',
    planCode,
    datacenters: [{ availability, datacenter: 'sgp' }],
  },
]);

const catalogShape = {
  locale: { currencyCode: 'SGD' },
  plans: [
    {
      planCode: '24skgame012-sgp',
      invoiceName: 'KS-GAME | Intel Core i7 7700K',
      pricings: [
        { pricingMode: 'default', interval: 0, price: 4_299_000_000, capacities: ['installation'] },
        { pricingMode: 'default', interval: 1, price: 4_299_000_000, capacities: ['renew'] },
        { pricingMode: 'upfront12', interval: 0, price: 0, capacities: ['installation'] },
      ],
    },
    {
      planCode: '24risegame012-sgp',
      invoiceName: 'RISE-GAME-1 | AMD Ryzen 5 5600X',
      pricings: [
        { pricingMode: 'default', interval: 0, price: 9_624_000_000, capacities: ['installation'] },
        { pricingMode: 'default', interval: 1, price: 9_624_000_000, capacities: ['renew'] },
      ],
    },
  ],
};

test('classifyAvailability: orderable values, coming-soon, out-of-stock, unknown fail-closed', () => {
  expect(stock.classifyAvailability(['unavailable', 'unavailable'])).toBe('out-of-stock');
  expect(stock.classifyAvailability(['unavailable', '1H-low'])).toBe('orderable');
  expect(stock.classifyAvailability(['72H'])).toBe('orderable');
  expect(stock.classifyAvailability(['comingSoon'])).toBe('coming-soon');
  expect(stock.classifyAvailability(['unknown'])).toBe('unknown');
  expect(stock.classifyAvailability([])).toBe('unknown');
  expect(stock.classifyAvailability(['something-new'])).toBe('unknown');
});

test('parseAvailabilities + parseCatalogPrice handle the live payload shapes', () => {
  const parsed = stock.parseAvailabilities(liveShape('24risegame012-sgp', 'unavailable'), 'sgp');
  expect(parsed.values).toEqual(['unavailable', 'unavailable']);
  expect(parsed.variants[0].memory).toBe('ram-32g-ecc-2400');
  expect(stock.parseAvailabilities(liveShape('x', 'unavailable'), 'syd').values).toEqual([]);
  expect(stock.parseAvailabilities('nope', 'sgp').values).toEqual([]);

  expect(stock.parseCatalogPrice(catalogShape, '24skgame012-sgp'))
    .toEqual({ monthly: 42.99, setup: 42.99, currency: 'SGD' });
  expect(stock.parseCatalogPrice(catalogShape, 'missing')).toBeNull();
  expect(stock.parseCatalogPrice(null, '24skgame012-sgp')).toBeNull();
});

test('getStockWatch: mock API, prices from catalog, cache within TTL', async () => {
  stock.resetStockWatchCache();
  let calls = 0;
  const fetchImpl = (async (url: string) => {
    calls += 1;
    if (String(url).includes('/order/catalog/public/eco')) {
      return new Response(JSON.stringify(catalogShape), { status: 200 });
    }
    const planCode = new URL(String(url)).searchParams.get('planCode') ?? '';
    const availability = planCode.startsWith('24rise') ? '1H-high' : 'unavailable';
    return new Response(JSON.stringify(liveShape(planCode, availability)), { status: 200 });
  }) as typeof fetch;

  const now = Date.now();
  const state = await stock.getStockWatch({ env: {}, fetchImpl, now, force: true });
  expect(state.targets.map((t) => t.planCode)).toEqual(['24skgame012-sgp', '24risegame012-sgp']);
  expect(state.targets[0].status).toBe('out-of-stock');
  expect(state.targets[0].monthlyPrice).toBe(42.99);
  expect(state.targets[1].status).toBe('orderable');
  expect(state.targets[1].setupPrice).toBe(96.24);
  expect(state.targets[1].currency).toBe('SGD');
  expect(state.anyOrderable).toBe(true);
  expect(state.checkedAt).toBe(now);

  const callsAfterFirst = calls;
  const cached = await stock.getStockWatch({ env: {}, fetchImpl, now: now + 60_000 });
  expect(calls).toBe(callsAfterFirst); // served from cache, no refetch
  expect(cached.anyOrderable).toBe(true);
});

test('getStockWatch: fetch failure is unknown fail-closed, never orderable', async () => {
  stock.resetStockWatchCache();
  const fetchImpl = (async () => { throw new Error('network down'); }) as unknown as typeof fetch;
  const state = await stock.getStockWatch({
    env: { MICAHOST_OVH_PLAN_CODES: '{"ks-game":"custom-ks","rise-game-1":"custom-rise"}' },
    fetchImpl,
    now: Date.now(),
    force: true,
  });
  expect(state.anyOrderable).toBe(false);
  for (const target of state.targets) {
    expect(target.status).toBe('unknown');
    expect(target.error).toContain('network down');
    // Overridden plan codes have no verified price snapshot: unknown price.
    expect(target.monthlyPrice).toBeNull();
  }
});

test('getStockWatch: disabled flag performs no fetch and reports unknown', async () => {
  let called = false;
  const fetchImpl = (async () => { called = true; throw new Error('must not fetch'); }) as unknown as typeof fetch;
  const state = await stock.getStockWatch({
    env: { MICAHOST_OVH_STOCK_WATCH: '0' },
    fetchImpl,
    now: Date.now(),
    force: true,
  });
  expect(called).toBe(false);
  expect(state.targets.every((t) => t.status === 'unknown')).toBe(true);
  expect(state.anyOrderable).toBe(false);
});
