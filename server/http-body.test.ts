import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { BodyTooLargeError, readTextBody } from './http-body';
import { publicCatalogProduct } from './catalog-public';
import type { CatalogProduct } from './shop';

function streamRequest(chunks: Uint8Array[], headers: Record<string, string> = {}) {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return new Request('http://localhost/', { method: 'POST', body, headers, duplex: 'half' } as RequestInit);
}

async function rejection(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return null;
}

test('identifies body size errors by name', () => {
  expect(new BodyTooLargeError().name).toBe('BodyTooLargeError');
});

test('reads a body within the limit', async () => {
  const request = new Request('http://localhost/', { method: 'POST', body: 'hello' });
  expect(await readTextBody(request, 16)).toBe('hello');
});

test('returns empty string without a body', async () => {
  expect(await readTextBody(new Request('http://localhost/'), 16)).toBe('');
});

test('rejects invalid body size limits', async () => {
  const request = new Request('http://localhost/', { method: 'POST', body: 'hello' });
  for (const maxBytes of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(await rejection(readTextBody(request.clone(), maxBytes))).toBeInstanceOf(RangeError);
  }
});

test('rejects declared Content-Length above the limit', async () => {
  const request = new Request('http://localhost/', { method: 'POST', body: 'x'.repeat(10), headers: { 'content-length': '10' } });
  expect(await rejection(readTextBody(request, 5))).toBeInstanceOf(BodyTooLargeError);
});

test('rejects invalid declared Content-Length values', async () => {
  for (const contentLength of ['-1', '+1', '1.5', '1e1', '9007199254740992', 'not-a-number']) {
    const request = streamRequest([], { 'content-length': contentLength });
    expect(await rejection(readTextBody(request, 8))).toBeInstanceOf(BodyTooLargeError);
  }
});

test('reads a body when Content-Length is explicitly zero', async () => {
  const request = streamRequest([new TextEncoder().encode('hello')], { 'content-length': '0' });
  expect(await readTextBody(request, 8)).toBe('hello');
});

test('rejects chunked streams that exceed the limit without Content-Length', async () => {
  const encoder = new TextEncoder();
  const request = streamRequest([encoder.encode('abcd'), encoder.encode('efgh')]);
  expect(await rejection(readTextBody(request, 6))).toBeInstanceOf(BodyTooLargeError);
});

test('counts UTF-8 bytes rather than JavaScript characters against the limit', async () => {
  const request = streamRequest([new TextEncoder().encode('é')]);
  expect(await rejection(readTextBody(request, 1))).toBeInstanceOf(BodyTooLargeError);
});

test('keeps the size error when cancelling an oversized stream fails', async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('too large'));
    },
    cancel() {
      throw new Error('cancel failed');
    },
  });
  const request = new Request('http://localhost/', { method: 'POST', body, duplex: 'half' } as RequestInit);

  expect(await rejection(readTextBody(request, 4))).toBeInstanceOf(BodyTooLargeError);
});

test('accepts chunked stream exactly at the limit', async () => {
  const encoder = new TextEncoder();
  expect(await readTextBody(streamRequest([encoder.encode('abc'), encoder.encode('def')]), 6)).toBe('abcdef');
});

test('decodes multi-byte UTF-8 split across chunks', async () => {
  const bytes = new TextEncoder().encode('Việt Nam ✓');
  const chunks = Array.from(bytes, (byte) => new Uint8Array([byte]));
  expect(await readTextBody(streamRequest(chunks), 64)).toBe('Việt Nam ✓');
});

test('rejects invalid UTF-8 instead of replacing bytes', async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([0xc3, 0x28]));
    },
    cancel() {
      cancelled = true;
    },
  });
  const request = new Request('http://localhost/', { method: 'POST', body, duplex: 'half' } as RequestInit);

  expect(await rejection(readTextBody(request, 8))).toBeInstanceOf(TypeError);
  expect(cancelled).toBe(true);
});

test('publicCatalogProduct strips provision_config and internal fields', () => {
  const product = {
    id: 'p1',
    name: 'VPS',
    monthly_price: 100000,
    provision_config: { ovhPlanCode: 'secret-plan', ovhSourcePrice: 4.2 },
    stock_limit: 3,
  } as unknown as CatalogProduct;
  const result = publicCatalogProduct(product) as Record<string, unknown>;
  expect(result.id).toBe('p1');
  expect(result.monthly_price).toBe(100000);
  expect('provision_config' in result).toBe(false);
  expect('stock_limit' in result).toBe(false);
  expect(JSON.stringify(result)).not.toContain('secret-plan');
});

import { bodyCapForPath, withBodyCap } from './http-body';

test('H11: chunked body without Content-Length is capped while streaming', async () => {
  const encoder = new TextEncoder();
  const over = streamRequest([encoder.encode('x'.repeat(40)), encoder.encode('y'.repeat(40))]);
  const capped = withBodyCap(over, 64);
  expect(await rejection(capped.text())).not.toBeNull();
  const under = streamRequest([encoder.encode('hello ') , encoder.encode('world')]);
  expect(await withBodyCap(under, 64).text()).toBe('hello world');
  expect(bodyCapForPath('/api/panel/svc1/file-upload')).toBe(65 * 1024 * 1024);
  expect(bodyCapForPath('/api/recipes')).toBe(2 * 1024 * 1024);
  /* Raw-file panel uploads stream to disk with their own caps;
     snap-preview/world-preview must not fall back to 2 MiB. */
  expect(bodyCapForPath('/api/panel/svc1/snap-preview')).toBe(4 * 1024 ** 3);
  expect(bodyCapForPath('/api/panel/svc1/snap-import')).toBe(4 * 1024 ** 3);
  expect(bodyCapForPath('/api/panel/svc1/world-preview')).toBe(4 * 1024 ** 3);
  expect(bodyCapForPath('/api/panel/svc1/world-import')).toBe(4 * 1024 ** 3);
});
