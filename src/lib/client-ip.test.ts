import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { resolveClientIp } from './client-ip';

const h = (init: Record<string, string>) => new Headers(init);

describe('resolveClientIp (api-authz H1)', () => {
  test('socket address by default; spoofed headers ignored', () => {
    expect(resolveClientIp('203.0.113.9', h({ 'x-real-ip': '198.51.100.1', 'cf-connecting-ip': '198.51.100.2' }), {}))
      .toBe('203.0.113.9');
  });

  test('x-real-ip honoured only with trust flag + loopback peer', () => {
    const env = { MICAHOST_TRUST_PROXY: '1' };
    expect(resolveClientIp('127.0.0.1', h({ 'x-real-ip': '198.51.100.7' }), env)).toBe('198.51.100.7');
    expect(resolveClientIp('::1', h({ 'x-real-ip': '2001:db8::1' }), env)).toBe('2001:db8::1');
    // Non-loopback peer: header is client-controlled, ignore it.
    expect(resolveClientIp('203.0.113.9', h({ 'x-real-ip': '198.51.100.7' }), env)).toBe('203.0.113.9');
    // Garbage header never mints a bucket key.
    expect(resolveClientIp('127.0.0.1', h({ 'x-real-ip': 'not-an-ip' }), env)).toBe('127.0.0.1');
    expect(resolveClientIp('127.0.0.1', h({ 'x-real-ip': '198.51.100.7, 10.0.0.1' }), env)).toBe('127.0.0.1');
  });

  test('cf-connecting-ip only with its own flag, validated', () => {
    const env = { MICAHOST_TRUST_CLOUDFLARE: '1' };
    expect(resolveClientIp('127.0.0.1', h({ 'cf-connecting-ip': '198.51.100.8' }), env)).toBe('198.51.100.8');
    expect(resolveClientIp('127.0.0.1', h({ 'cf-connecting-ip': 'junk' }), env)).toBe('127.0.0.1');
  });

  test('missing socket falls back to unknown, never empty key', () => {
    expect(resolveClientIp('', h({}), {})).toBe('unknown');
    expect(resolveClientIp(undefined, h({}), {})).toBe('unknown');
  });
});
