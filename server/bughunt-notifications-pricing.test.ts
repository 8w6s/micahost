import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { compareSemver } from './updates';
import { scrubSecrets, createLogger } from './logger';
import { isSecurityTicketSubject } from './support-notifications';
import { isValidEmailAddressSpec } from './email-address';
import { isPinnedDockerImage, liveLineupEntry } from './games-catalog';
import { DEFAULT_PRICING_CONFIG, savePricingConfig, getPricingConfig } from './pricing';
import { RateLimiter, paymentCheckoutRateLimited } from './rate-limit';
import { smtpRequireTls } from './notifications';

describe('dot15 notifications/pricing', () => {
  test('semver prerelease ordering', () => {
    expect(compareSemver('2.0.0-beta.2', '2.0.0-beta.11')).toBe(-1);
    expect(compareSemver('1.0.0-alpha-1', '1.0.0-alpha-2')).toBe(-1);
    expect(compareSemver('1.0.0-alpha', '1.0.0-alpha.1')).toBe(-1);
    expect(compareSemver('1.0.0-alpha.1', '1.0.0-alpha.beta')).toBe(-1);
    expect(compareSemver('1.0.0', '1.0.0-rc.1')).toBe(1);
  });
  test('logger scrubs JSON/JWT/PEM/compound secrets', () => {
    expect(scrubSecrets('{"password":"hunter2"}')).not.toContain('hunter2');
    expect(scrubSecrets('client_secret=abc123')).not.toContain('abc123');
    expect(scrubSecrets('passwordHash=abc123')).not.toContain('abc123');
    expect(scrubSecrets('?sig=abc123&x=1')).not.toContain('abc123');
    const jwt = `eyJ${'a'.repeat(12)}.${'b'.repeat(12)}.${'c'.repeat(12)}`;
    expect(scrubSecrets(`tok ${jwt}`)).not.toContain(jwt);
    expect(scrubSecrets('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----')).not.toContain('abc');
  });
  test('logger fields cannot forge ts/level/msg', () => {
    const lines: string[] = [];
    const log = createLogger({ sink: (l) => lines.push(l), now: () => 0 });
    log.info('real', { level: 'error', msg: 'fake', ts: 'x' });
    const row = JSON.parse(lines[0]);
    expect(row.level).toBe('info');
    expect(row.msg).toBe('real');
  });
  test('security subject detection anywhere', () => {
    expect(isSecurityTicketSubject('Báo cáo bảo mật: IDOR ở panel')).toBe(true);
    expect(isSecurityTicketSubject('Critical security issue')).toBe(true);
    expect(isSecurityTicketSubject('[Bảo-mật] x')).toBe(true);
    expect(isSecurityTicketSubject('Server lag quá')).toBe(false);
  });
  test('email validator label/display rules', () => {
    expect(isValidEmailAddressSpec('a,b <x@example.com>')).toBe(false);
    expect(isValidEmailAddressSpec('"a,b" <x@example.com>')).toBe(true);
    expect(isValidEmailAddressSpec(`x@${'a'.repeat(64)}.com`)).toBe(false);
    expect(isValidEmailAddressSpec('x@example.123')).toBe(false);
    expect(isValidEmailAddressSpec("o'brien@example.com")).toBe(true);
  });
  test('pinned image tag must lead with version', () => {
    expect(isPinnedDockerImage('repo:nightly-1.2')).toBe(false);
    expect(isPinnedDockerImage('repo:1.2-latest')).toBe(false);
    expect(isPinnedDockerImage('repo:v1.2@sha256:xyz')).toBe(false);
    expect(isPinnedDockerImage('repo:1.2.3-alpine')).toBe(true);
  });
  test('hero hourly only from pay-by-play, stock-out excluded', () => {
    const base = {
      id: 'game-factorio-small', panel_type: 'game', enabled: 1, is_template: 0,
      monthly_price: 55_000, ram: '2 GB', locations: ['Singapore, SG'],
      provision_config: { eggId: 'factorio', dockerImage: 'example/factorio:1.0' },
    } as never;
    expect(liveLineupEntry([base], DEFAULT_PRICING_CONFIG).minHourlyVnd).toBeNull();
    const pbp = { ...(base as object), provision_config: { eggId: 'factorio', dockerImage: 'example/factorio:1.0', billingType: 'pay_by_play' } } as never;
    expect(liveLineupEntry([pbp], DEFAULT_PRICING_CONFIG).minHourlyVnd).not.toBeNull();
    const out = { ...(pbp as object), location_remaining: { 'Singapore, SG': 0 } } as never;
    expect(liveLineupEntry([out], DEFAULT_PRICING_CONFIG).minHourlyVnd).toBeNull();
    expect(liveLineupEntry([out], DEFAULT_PRICING_CONFIG).minSession3hVnd).toBeNull();
  });
  test('pricing config rejects fractional money fields and bad ladders', () => {
    const cfg = getPricingConfig();
    expect(() => savePricingConfig({ ...cfg, topupBonusBps: 999.5 })).toThrow();
    expect(() => savePricingConfig({ ...cfg, hourlyLadderVnd: { '4': -5 } })).toThrow();
    expect(() => savePricingConfig({ ...cfg, monthlyCapLadderVnd: { '4': 999_999_999 } })).toThrow();
  });
  test('rate limiter limit 0 never allows; checkout respects allow()', () => {
    const rl = new RateLimiter(10);
    expect(rl.allow('k', 0, 60_000)).toBe(false);
    const req = new Request('http://x/');
    expect(paymentCheckoutRateLimited('dot15', 424242, '203.0.113.9', req)).toBe(false);
  });
  test('smtp requireTLS for no-auth unless private relay opt-in', () => {
    const prev = process.env.MICAHOST_ALLOW_PRIVATE_SMTP;
    delete process.env.MICAHOST_ALLOW_PRIVATE_SMTP;
    expect(smtpRequireTls(false, false)).toBe(true);
    expect(smtpRequireTls(true, false)).toBe(false);
    process.env.MICAHOST_ALLOW_PRIVATE_SMTP = '1';
    expect(smtpRequireTls(false, false)).toBe(false);
    expect(smtpRequireTls(false, true)).toBe(true);
    if (prev === undefined) delete process.env.MICAHOST_ALLOW_PRIVATE_SMTP;
    else process.env.MICAHOST_ALLOW_PRIVATE_SMTP = prev;
  });
});
