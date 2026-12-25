import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { RateLimiter } from './rate-limit';

test('buckets are scoped per key: exhausting one never blocks another (no global lockout)', () => {
  const limiter = new RateLimiter();
  const now = 1_000_000;
  for (let i = 0; i < 600; i++) limiter.allow('login-ip:203.0.113.9', 30, 900_000, now);
  expect(limiter.allow('login-ip:203.0.113.9', 30, 900_000, now)).toBe(false);
  // A different user/IP/flow is unaffected.
  expect(limiter.allow('login-ip:198.51.100.2', 30, 900_000, now)).toBe(true);
  expect(limiter.allow('register-ip:203.0.113.9', 10, 900_000, now)).toBe(true);
  expect(limiter.allow('forgot-email:victim@example.com', 4, 900_000, now)).toBe(true);
});

test('window expiry resets the bucket; record/exhausted/clear support failure-only counting', () => {
  const limiter = new RateLimiter();
  const now = 2_000_000;
  for (let i = 0; i < 5; i++) limiter.record('change-password:7', 900_000, now);
  expect(limiter.exhausted('change-password:7', 5, now)).toBe(true);
  expect(limiter.exhausted('change-password:8', 5, now)).toBe(false);
  expect(limiter.exhausted('change-password:7', 5, now + 900_001)).toBe(false);
  limiter.clear('change-password:7');
  expect(limiter.exhausted('change-password:7', 5, now)).toBe(false);
});
