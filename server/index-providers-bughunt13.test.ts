import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { resolveClientIp } from './client-ip';
import { HttpOvhClient, readOvhApiConfig } from './ovh/client';

const h = (init: Record<string, string>) => new Headers(init);
const cfg = {
  endpoint: 'https://eu.api.ovh.com/1.0', appKey: 'ak', appSecret: 'as',
  consumerKey: 'ck', subsidiary: 'SG', allowOrder: true,
};

describe('bughunt13 index: client IP behind Caddy (B1)', () => {
  test('x-real-ip from loopback proxy separates buckets', () => {
    const env = { MICAHOST_TRUST_PROXY: '1' };
    expect(resolveClientIp('127.0.0.1', h({ 'x-real-ip': '198.51.100.1' }), env)).toBe('198.51.100.1');
    expect(resolveClientIp('127.0.0.1', h({ 'x-real-ip': '198.51.100.2' }), env)).toBe('198.51.100.2');
  });
  test('docker sibling-container proxy peer via allowlist', () => {
    const env = { MICAHOST_TRUST_PROXY: '1', MICAHOST_TRUSTED_PROXY_IPS: '172.18.0.2' };
    expect(resolveClientIp('172.18.0.2', h({ 'x-real-ip': '198.51.100.3' }), env)).toBe('198.51.100.3');
    // Unlisted peer cannot spoof.
    expect(resolveClientIp('172.18.0.9', h({ 'x-real-ip': '198.51.100.3' }), env)).toBe('172.18.0.9');
  });
  test('index.ts guards: onError generic, startSafely, suspended recheck, open try/catch', () => {
    const index = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
    expect(index).toContain(".onError(");
    expect(index).toContain("return { error: 'internal error' }");
    expect(index).toContain("startSafely('shop', startShopScheduler)");
    expect(index).toContain("svc.status !== 'active'");
    expect(index).toContain("log.error('vnc.open-failed'");
    expect(index).toContain("log.error('vnc.recheck-failed'");
    expect(index).toContain('resolveClientIp(socket, request.headers)');
    for (const file of ['../deploy/oracle/Caddyfile', '../deploy/docker/Caddyfile']) {
      const caddy = readFileSync(new URL(file, import.meta.url), 'utf8');
      // 6 handlers: health/metrics/catalog/vnc/_astro/catch-all
      // (round4 added the _astro overwrite).
      expect(caddy.split('header_up X-Real-IP').length - 1).toBe(6);
    }
  });
});

describe('bughunt13 providers: OVH cart/checkout fail-closed', () => {
  test('endpoint env allowlist: non-OVH host disables client', () => {
    const base = {
      MICAHOST_ENABLE_INFRA: '1', MICAHOST_OVH_APP_KEY: 'ak',
      MICAHOST_OVH_APP_SECRET: 'as', MICAHOST_OVH_CONSUMER_KEY: 'ck',
    };
    expect(readOvhApiConfig({ ...base, MICAHOST_OVH_ENDPOINT: 'http://169.254.169.254/latest' })).toBeNull();
    expect(readOvhApiConfig({ ...base, MICAHOST_OVH_ENDPOINT: 'https://eu.api.ovh.com/1.0' })).not.toBeNull();
  });

  test('cart item GET failure aborts instead of adding a second server', async () => {
    const calls: string[] = [];
    const client = new HttpOvhClient(cfg, async (url, init) => {
      const path = String(url).replace(cfg.endpoint, '');
      calls.push(`${init?.method ?? 'GET'} ${path}`);
      if (path === '/order/cart') return Response.json(['cart-1']);
      if (path === '/order/cart/cart-1') return Response.json({ description: 'micahost:key-1' });
      if (path.endsWith('/assign')) return Response.json({});
      if (path.endsWith('/item')) return new Response('boom', { status: 500 });
      return Response.json({});
    }, { 'rise-game-1': 'plan-code' });
    await expect(client.createCart('rise-game-1', 'sgp', 'key-1')).rejects.toBeTruthy();
    expect(calls.some((c) => c.includes('/eco'))).toBe(false);
  });

  test('datacenter configuration rejection aborts cart creation', async () => {
    const client = new HttpOvhClient(cfg, async (url, init) => {
      const path = String(url).replace(cfg.endpoint, '');
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (path === '/order/cart' && init?.method === 'POST') return Response.json({ cartId: 'cart-2' });
      if (path === '/order/cart') return Response.json([]);
      if (path.endsWith('/assign')) return Response.json({});
      if (path.endsWith('/item') && init?.method === 'GET') return Response.json([]);
      if (path.endsWith('/eco')) return Response.json({ itemId: 7 });
      if (path.endsWith('/configuration') && body.label === 'dedicated_datacenter') {
        return new Response(JSON.stringify({ errorCode: 'INVALID_REGION' }), { status: 400 });
      }
      return Response.json({});
    }, { 'rise-game-1': 'plan-code' });
    await expect(client.createCart('rise-game-1', 'sgp', 'key-2'))
      .rejects.toMatchObject({ code: 'INVALID_REGION' });
  });

  test('checkout refuses a cart without exactly one item', async () => {
    let checkoutPosted = false;
    const client = new HttpOvhClient(cfg, async (url, init) => {
      const path = String(url).replace(cfg.endpoint, '');
      if (path.endsWith('/item')) return Response.json([1, 2]);
      if (path.endsWith('/checkout') && init?.method === 'POST') checkoutPosted = true;
      return Response.json({});
    });
    await expect(client.checkoutCart('cart-9', 'key-9'))
      .rejects.toMatchObject({ code: 'cart_item_count' });
    expect(checkoutPosted).toBe(false);
  });

  test('provisioning never adopts a machine by snapshot diff; node-op counts suspended', () => {
    const prov = readFileSync(new URL('./ovh/provisioning.ts', import.meta.url), 'utf8');
    expect(prov).not.toContain('fresh.length === 1');
    expect(prov).toContain("status NOT IN ('terminated', 'failed')");
    expect(prov).toContain('Đã có provisioning cho node');
    const admin = readFileSync(
      new URL('../src/pages/admin/[...section].astro', import.meta.url), 'utf8');
    expect(admin).toContain("'save-ovh-settings', 'test-ovh-connection', 'sync-ovh-prices'");
  });
});
