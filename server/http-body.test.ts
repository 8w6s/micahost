import { expect, test } from 'bun:test';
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

test('reads a body within the limit', async () => {
  const request = new Request('http://localhost/', { method: 'POST', body: 'hello' });
  expect(await readTextBody(request, 16)).toBe('hello');
});

test('returns empty string without a body', async () => {
  expect(await readTextBody(new Request('http://localhost/'), 16)).toBe('');
});

test('rejects declared Content-Length above the limit', async () => {
  const request = new Request('http://localhost/', { method: 'POST', body: 'x'.repeat(10), headers: { 'content-length': '10' } });
  expect(await rejection(readTextBody(request, 5))).toBeInstanceOf(BodyTooLargeError);
});

test('rejects chunked streams that exceed the limit without Content-Length', async () => {
  const encoder = new TextEncoder();
  const request = streamRequest([encoder.encode('abcd'), encoder.encode('efgh')]);
  expect(await rejection(readTextBody(request, 6))).toBeInstanceOf(BodyTooLargeError);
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
