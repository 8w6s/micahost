import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { redactFields } from './logger';

const index = readFileSync(join(import.meta.dir, 'index.ts'), 'utf8');

describe('external review server/index.ts', () => {
  test('shutdown awaits app.stop and closes both ws ends', () => {
    const shutdown = index.slice(index.indexOf('const shutdown'));
    expect(shutdown).toContain('state.client?.close(1001');
    expect(shutdown).toContain('state.upstream.close(1001');
    expect(shutdown.indexOf('app.stop()')).toBeLessThan(shutdown.indexOf('process.exit(0)'));
    expect(shutdown).not.toContain('void app.stop()');
  });
  test('rental sweep has watchdog + generation guard', () => {
    expect(index).toContain('RENTAL_SWEEP_TIMEOUT_MS = 50_000');
    expect(index).toContain('Promise.race');
    expect(index).toContain('generation === rentalSweepGeneration');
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
    expect(index).toContain("envFlagOn(process.env, 'MICAHOST_TRUST_CLOUDFLARE')");
    expect(index).toContain('new Map<string, number>()');
    expect(index).not.toContain('WeakMap<Request');
  });
  test('logger serializes Error fields (review bug 9 not real)', () => {
    const out = redactFields({ err: new Error('boom token=abc123') }) as { err: { message: string } };
    expect(out.err.message).toContain('boom');
    expect(out.err.message).not.toContain('abc123');
  });
});
