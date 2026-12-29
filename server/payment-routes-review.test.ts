import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { configuredPublicOrigin } from './public-origin';
import { paymentCheckoutRateLimited } from './rate-limit';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

describe('payments routes review R1-R3', () => {
  test('R1: configured origin required, no request-origin fallback', () => {
    expect(configuredPublicOrigin({})).toBeNull();
    expect(configuredPublicOrigin({ MICAHOST_ORIGIN: '  ' })).toBeNull();
    expect(configuredPublicOrigin({ MICAHOST_ORIGIN: 'not a url' })).toBeNull();
    expect(configuredPublicOrigin({ MICAHOST_ORIGIN: 'https://micahost.space/' })).toBe('https://micahost.space');
    expect(configuredPublicOrigin({ MICAHOST_ORIGIN: 'https://micahost.space/path' })).toBeNull();
    expect(configuredPublicOrigin({ MICAHOST_ORIGIN: 'https://user:pass@micahost.space' })).toBeNull();
    expect(configuredPublicOrigin({ MICAHOST_ORIGIN: 'http://127.0.0.1:4328' })).toBe('http://127.0.0.1:4328');
    expect(configuredPublicOrigin({ NODE_ENV: 'production', MICAHOST_ORIGIN: 'http://micahost.space' })).toBeNull();
    for (const route of [
      'src/pages/api/payments/crypto/create.ts',
      'src/pages/api/payments/paypal/create-order.ts',
    ]) {
      const source = read(route);
      expect(source).toContain('configuredPublicOrigin()');
      expect(source).not.toContain('url.origin');
    }
  });

  test('R2: checkout create/capture limited per account', () => {
    const request = new Request('https://micahost.space/api/payments/paypal/capture', { method: 'POST' });
    const account = `acct-${crypto.randomUUID()}`;
    for (let i = 0; i < 10; i++) {
      expect(paymentCheckoutRateLimited('paypal-capture', account, '203.0.113.9', request)).toBe(false);
    }
    expect(paymentCheckoutRateLimited('paypal-capture', account, '203.0.113.9', request)).toBe(true);
    // A different account/action is not locked out by this bucket.
    expect(paymentCheckoutRateLimited('paypal-capture', `acct-${crypto.randomUUID()}`, '198.51.100.4', request)).toBe(false);
    for (const [route, action] of [
      ['src/pages/api/payments/crypto/create.ts', 'crypto-create'],
      ['src/pages/api/payments/paypal/create-order.ts', 'paypal-create'],
      ['src/pages/api/payments/paypal/capture.ts', 'paypal-capture'],
    ] as const) {
      expect(read(route)).toContain(`paymentCheckoutRateLimited('${action}'`);
    }
  });

  test('R3: every webhook process call is wrapped, JSON 500 on throw', () => {
    for (const route of [
      'src/pages/api/payments/sepay/webhook.ts',
      'src/pages/api/payments/crypto/webhook.ts',
      'src/pages/api/payments/paypal/webhook.ts',
      'src/pages/api/payments/card/callback.ts',
    ]) {
      const source = read(route);
      expect(source).toContain('payment.webhook-error');
      expect(source).toContain("reason: 'internal_error'");
      expect(source).toContain('status: 500');
    }
  });
});
