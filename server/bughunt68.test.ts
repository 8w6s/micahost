import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeTelemetryPath } from './telemetry';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

// Hunt68 adversarial cookies/storage/telemetry.
describe('hunt68 telemetry minimization', () => {
  test('path normalization strips query, ids and token-like segments', () => {
    expect(normalizeTelemetryPath('/customer/invoices/123/?token=secret#x')).toBe('/customer/invoices/:id');
    expect(normalizeTelemetryPath('/sessions/guest/abc123def456/')).toBe('/sessions/guest/:id');
    expect(normalizeTelemetryPath('/customer/sessions/join/XYZ789/')).toBe('/customer/sessions/join/:id');
    expect(normalizeTelemetryPath('/reset-password/abcdef0123456789abcdef')).toBe('/reset-password/:id');
    expect(normalizeTelemetryPath('/customer/support/user@example.com')).toBe('/customer/support/:id');
    expect(normalizeTelemetryPath('https://evil.test/x')).toBe('/');
    expect(normalizeTelemetryPath('/customer/wallet/')).toBe('/customer/wallet');
    expect(normalizeTelemetryPath('/panel/servers/42/console')).toBe('/panel/servers/:id/console');
  });

  test('telemetry POST requires sign-in; retention purge also runs on list', () => {
    const route = read('src/pages/api/telemetry/device.ts');
    expect(route).toContain('if (!locals.account) return new Response(null, { status: 401 });');
    const tel = read('server/telemetry.ts');
    expect(tel).toContain('purgeExpired(db);');
    expect(tel).toContain('normalizeTelemetryPath(String(input.path');
    expect(tel).toContain('account_id IS ?');
  });
});

describe('hunt68 cookie/storage hardening', () => {
  test('oauth cookie deletes mirror setter flags', () => {
    for (const rel of [
      'src/pages/api/auth/oauth/[provider].ts',
      'src/pages/api/auth/oauth/[provider]/callback.ts',
    ]) {
      const src = read(rel);
      expect(src).not.toContain("cookies.delete('micahost_oauth_state', { path: '/' })");
      expect(src).not.toContain("cookies.delete('micahost_oauth_next', { path: '/' })");
      expect(src).toContain("httpOnly: true, sameSite: 'lax', secure");
    }
  });

  test('sign-out clears remembered sign-in name in the tab (shared device)', () => {
    expect(read('src/pages/api/auth/[action].ts')).toContain("redirect('/login/?signed_out=1', 303)");
    const form = read('src/components/AuthForm.astro');
    expect(form).toContain("get('signed_out') === '1'");
    expect(form).toContain('sessionStorage.removeItem(AUTH_ID_KEY)');
    expect(form).toContain('sessionStorage.removeItem(AUTH_USER_KEY)');
  });

  test('baseline CSP + headers on HTML, Turnstile the only external exception', () => {
    const mw = read('src/middleware.ts');
    expect(mw).toContain("img-src 'self' data: blob:");
    expect(mw).toContain("font-src 'self' data:");
    expect(mw).toContain("connect-src 'self' https://challenges.cloudflare.com");
    expect(mw).toContain("form-action 'self'");
    expect(mw).toContain("object-src 'none'");
    // No external hosts other than Turnstile in the baseline policy.
    // Baseline now lives in applyBaselineHeaders (all responses).
    const baseline = (mw.split('function applyBaselineHeaders')[1] ?? '')
      .split('const handleRequest')[0];
    const hosts = [...baseline.matchAll(/https:\/\/[a-z0-9.-]+/g)].map((m) => m[0]);
    expect([...new Set(hosts)]).toEqual(['https://challenges.cloudflare.com']);
  });

  test('privacy/FAQ truth: normalized path + sign-out clearing VI+EN', () => {
    expect(read('src/lib/locales/legal-en.ts')).toContain('token-like segments removed');
    expect(read('src/lib/locales/en.ts')).toContain('token-like segments removed');
    expect(read('src/lib/locales/legal-vi.ts')).toContain('đoạn giống token');
    expect(read('src/lib/locales/vi.ts')).toContain('đoạn giống token');
    expect(read('src/lib/locales/legal-en.ts')).toContain('clears the sign-in name remembered in that tab');
    expect(read('src/lib/locales/legal-vi.ts')).toContain('xóa tên đăng nhập đã nhớ trong tab đó');
  });
});
