import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactFields } from './logger';
import { healthTokenMatches } from './health';
import { isAllowedVncOrigin } from './vnc-bridge';

const index = readFileSync(join(import.meta.dir, 'index.ts'), 'utf8');

describe('external review server/index.ts', () => {
  test('shutdown awaits app.stop and closes both ws ends', () => {
    const shutdown = index.slice(index.indexOf('const shutdown'));
    expect(shutdown).toContain('state.client?.close(1001');
    expect(shutdown).toContain('state.upstream.close(1001');
    expect(shutdown.indexOf('app.stop()')).toBeLessThan(shutdown.indexOf('process.exit(stopFailed'));
    expect(shutdown).not.toContain('void app.stop()');
    // Đợt 23: intervals cleared, drain budget, checkpoint+close.
    expect(shutdown).toContain('clearInterval(vncSweepTimer)');
    expect(shutdown).toContain('clearInterval(rentalSweepTimer)');
    expect(shutdown).toContain('drainWithBudget([');
    expect(shutdown).toContain('emailDrainTask()');
    expect(shutdown.indexOf('checkpointAndCloseDatabase()'))
      .toBeGreaterThan(shutdown.indexOf('drainWithBudget(['));
  });
  test('I1: rental sweep flag held until settle, watchdog only warns', () => {
    expect(index).toContain('RENTAL_SWEEP_TIMEOUT_MS = 50_000');
    expect(index).not.toContain('Promise.race([');
    const sweep = index.slice(index.indexOf('const rentalSweep'));
    // Flag released only in the settle finally, never by the watchdog.
    expect(sweep.indexOf('rentalSweepRunning = false')).toBeGreaterThan(sweep.indexOf('.finally'));
    expect(sweep).toContain('next tick skipped until it settles');
  });
  test('I2: VNC max age, session recheck, idle counts client input only', () => {
    expect(index).toContain('VNC_MAX_AGE_MS = 60 * 60_000');
    expect(index).toContain('sessionAccount(state.sessionToken)?.id === state.accountId');
    const toClient = index.slice(index.indexOf('toClient: (chunk)'), index.indexOf('toUpstream: sendUpstream'));
    expect(toClient).not.toContain('state.lastActivityAt = Date.now()');
  });
  test('I3: upstream.send wrapped, teardown on throw', () => {
    const send = index.slice(index.indexOf('const sendUpstream'), index.indexOf('const bridge = new RfbAuthBridge'));
    expect(send).toContain('try {');
    expect(send).toContain('upstream.send(');
    expect(index).toContain('for (const chunk of state.pending) upstream.send(');
    expect(index.slice(index.indexOf('upstream.onopen'))).toContain('catch {');
  });
  test('I4: VNC open rate-limited per IP and per account before token work', () => {
    expect(index).toContain('vnc-open:${remoteIp}');
    expect(index).toContain('vnc-open-account:${account.id}');
    expect(index.indexOf('vnc-open:${remoteIp}')).toBeLessThan(index.indexOf('const peeked = verifyVncWsToken'));
  });
  test('health token: empty/unset never matches (verified)', () => {
    expect(healthTokenMatches(undefined, undefined)).toBe(false);
    expect(healthTokenMatches('', '')).toBe(false);
    expect(healthTokenMatches('x', undefined)).toBe(false);
    expect(healthTokenMatches(undefined, 'x')).toBe(false);
  });
  test('VNC origin: configured origin is sole allowlist, host spoof fails', () => {
    expect(isAllowedVncOrigin('https://evil.example', 'evil.example', 'https://micahost.space')).toBe(false);
    expect(isAllowedVncOrigin('https://micahost.space', 'evil.example', 'https://micahost.space')).toBe(true);
    expect(isAllowedVncOrigin(null, 'micahost.space', 'https://micahost.space')).toBe(false);
  });
  test('metrics: no non-null assertion, empty auth header falls back', () => {
    expect(index).not.toContain('account!.id');
    expect(index).toContain("headers.authorization || headers['x-metrics-token']");
  });
  test('vnc pending cleared and frame types checked', () => {
    expect(index).toContain('function clearVncState');
    expect(index).toContain('data instanceof ArrayBuffer');
    expect(index).toContain('vnc.unexpected-frame');
  });
  test('clientIp trusts cf-connecting-ip only when configured; timing keyed by request id', () => {
    // Shared resolver (server/client-ip.ts) owns the cf/proxy trust rules.
    expect(index).toContain('resolveClientIp(socket, request.headers)');
    const clientIp = readFileSync(join(import.meta.dir, 'client-ip.ts'), 'utf8');
    expect(clientIp).toContain("envFlagOn(env, 'MICAHOST_TRUST_CLOUDFLARE')");
    expect(index).toContain('new Map<string, number>()');
    expect(index).not.toContain('WeakMap<Request');
  });
  test('logger serializes Error fields (review bug 9 not real)', () => {
    const out = redactFields({ err: new Error('boom token=abc123') }) as { err: { message: string } };
    expect(out.err.message).toContain('boom');
    expect(out.err.message).not.toContain('abc123');
  });
});
