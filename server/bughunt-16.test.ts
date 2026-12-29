import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { guestRateLimited } from '../src/pages/api/sessions/_shared';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

describe('hunt16 guest poll rate limit', () => {
  test('status polls do not burn the page-view bucket', () => {
    const ip = '203.0.113.16';
    // A 30-min QR polled every 5s = 360 status hits: all allowed.
    for (let i = 0; i < 360; i += 1) {
      expect(guestRateLimited(ip, 'status', 'token-a')).toBe(false);
    }
    // Page views still have their own untouched bucket.
    expect(guestRateLimited(ip, 'view')).toBe(false);
    // A different guest link from the same IP gets its own status bucket.
    expect(guestRateLimited(ip, 'status', 'token-b')).toBe(false);
  });
});

describe('hunt16 source guards', () => {
  test('invoice status endpoint is rate limited', () => {
    const src = read('src/pages/api/invoices/[id]/status.ts');
    expect(src).toContain('invoice-status:');
    expect(src).toContain('429');
  });

  test('admin orders row links target the order, not every row of the customer', () => {
    const src = read('src/components/AdminCommerce.astro');
    expect(src).toContain('/admin/invoices/?q=${encodeURIComponent(order.id)}');
    expect(src).toContain('/admin/services/?q=${encodeURIComponent(order.id)}');
    expect(src).toContain('${item.order_id}');
    expect(src).toContain('${service.order_id}');
  });

  test('admin queue card actions require full admin at the route', () => {
    const src = read('src/pages/admin/[...section].astro');
    for (const intent of ['card-resolve', 'card-resolve-bulk', 'card-settings']) {
      const at = src.indexOf(`intent === '${intent}'`);
      expect(at).toBeGreaterThan(-1);
      expect(src.slice(at, at + 220)).toContain('isFullAdmin(account.id)');
    }
  });

  test('guest poll has in-flight guard and skips hidden tabs', () => {
    const src = read('src/pages/sessions/guest/[token]/index.astro');
    expect(src).toContain('statusInFlight');
    expect(src).toContain('if (!document.hidden) void checkStatus()');
  });
});
