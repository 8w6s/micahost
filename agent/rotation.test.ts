import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { AGENT_FEATURES, AGENT_PROTOCOL, AGENT_VERSION, isAuthorizedToken } from './agent';

test('agent dual-token: primary and rotation NEXT both accepted, others rejected', () => {
  const primary = 'a'.repeat(64);
  const next = 'b'.repeat(64);
  expect(isAuthorizedToken(primary, [primary, next])).toBe(true);
  expect(isAuthorizedToken(next, [primary, next])).toBe(true);
  expect(isAuthorizedToken('c'.repeat(64), [primary, next])).toBe(false);
  expect(isAuthorizedToken('', [primary, next])).toBe(false);
  expect(isAuthorizedToken(primary, [primary, ''])).toBe(true);
  expect(isAuthorizedToken(primary, ['', ''])).toBe(false);
  // Length mismatch must not throw (timingSafeEqual guard).
  expect(isAuthorizedToken('short', [primary])).toBe(false);
});

test('agent health contract: version, protocol, feature list', () => {
  expect(AGENT_VERSION).toBe('mica-agent/0.5');
  expect(AGENT_PROTOCOL).toBe(1);
  expect(AGENT_FEATURES).toContain('token-rotation');
  expect(AGENT_FEATURES).toContain('wake');
  expect(AGENT_FEATURES).toContain('egress');
});
