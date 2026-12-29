import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { createLogger, redactFields, scrubSecrets } from './logger';
import {
  counterValue, incCounter, MAX_METRIC_SERIES, observeHistogram,
  recordPaymentWebhook, recordSchedulerRun, recordSleepTransition,
  renderPrometheus, resetMetrics,
} from './metrics';
import { normalizeTelemetryPath } from './telemetry';
import { canonicalUrl, isNoindexPath, publicOrigin, robotsTxt, sitemapXml } from '../src/lib/seo';
import { localizeCatalogUseCase, localizePaymentCopy, resolveLang } from '../src/lib/i18n';
import { splitLegalText } from '../src/lib/legal-links';
import type { AstroCookies } from 'astro';

/* Round 6: observability / telemetry / analytics / public stats /
   SEO / sitemap / robots / legal / i18n attack surface. */

describe('round6 logger scrub: prefixed secret names', () => {
  test('env-style and cookie-style prefixed names are redacted', () => {
    const out = scrubSecrets(
      'MICAHOST_HEALTH_TOKEN=AAA111 MICAHOST_METRICS_TOKEN=BBB222 '
      + 'SEPAY_API_KEY=CCC333 MICA_AGENT_TOKEN=DDD444 '
      + 'MICAHOST_CONFIG_ENCRYPTION_KEY=EEE555 OVH_APP_SECRET=FFF666 '
      + 'micahost_session=GGG777 healthToken=HHH888 sessionSecret=III999 '
      + 'smtp_password=JJJ000 dbPassword=KKK111',
    );
    for (const v of ['AAA111', 'BBB222', 'CCC333', 'DDD444', 'EEE555', 'FFF666',
      'GGG777', 'HHH888', 'III999', 'JJJ000', 'KKK111']) {
      expect(out).not.toContain(v);
    }
  });

  test('non-secret lookalikes stay visible', () => {
    const out = scrubSecrets('token_count=5 password_hint=shown session_count=3 status code 200 secretary=lan');
    expect(out).toContain('token_count=5');
    expect(out).toContain('status code 200');
    expect(out).toContain('secretary=lan');
  });

  test('cookie chain with "; " separator is fully eaten', () => {
    const out = scrubSecrets('Cookie: micahost_lang=en; __Host-micahost_session=AAA111; theme=dark');
    expect(out).not.toContain('AAA111');
    const out2 = scrubSecrets('cookie: a=b; micahost_session=BBB222');
    expect(out2).not.toContain('BBB222');
  });

  test('authorization schemes beyond Bearer/Basic are redacted', () => {
    expect(scrubSecrets('Authorization: Token AAA111')).not.toContain('AAA111');
    const digest = scrubSecrets('Authorization: Digest username="u", response="BBB222", nonce="CCC333"');
    expect(digest).not.toContain('BBB222');
    expect(digest).not.toContain('CCC333');
  });

  test('token-bearing URLs are redacted in prose', () => {
    const out = scrubSecrets(
      'reset https://micahost.example/reset-password/AAA111 wake https://micahost.example/wake/BBB222 '
      + 'guest https://micahost.example/sessions/guest/CCC333 pay '
      + 'join https://micahost.example/customer/sessions/join/DDD444 '
      + 'api https://micahost.example/api/sessions/guest/EEE555/pay',
    );
    for (const v of ['AAA111', 'BBB222', 'CCC333', 'DDD444', 'EEE555']) {
      expect(out).not.toContain(v);
    }
    expect(out).toContain('/reset-password/');
  });

  test('code prose and JSON numeric/single-quoted secrets are redacted', () => {
    expect(scrubSecrets('otp code is 123456')).not.toContain('123456');
    expect(scrubSecrets('join code ABC12345')).not.toContain('ABC12345');
    expect(scrubSecrets('invite code: XYZ98765')).not.toContain('XYZ98765');
    expect(scrubSecrets('{"otp":123456,"pin":9876}')).not.toContain('123456');
    expect(scrubSecrets('{"otp":123456,"pin":9876}')).not.toContain('9876');
    expect(scrubSecrets("{'password':'hunter2'}")).not.toContain('hunter2');
  });

  test('provider key formats are redacted bare', () => {
    // Built by concatenation so push-protection secret scanning does
    // not flag these deliberately fake samples.
    const samples = [
      're_' + 'AbCdEfGh12345678', // Resend (SMTP password)
      'sk_' + 'live_51H7exampleSecretKey123456',
      'ghp_' + 'AbCdEfGh1234567890abcd',
      'github_' + 'pat_11ABCDEFG0aBcDeFgHiJkL',
      'AKIA' + 'IOSFODNN7EXAMPLE',
      'xoxb-' + '123456789012-AbCdEfGhIjKl',
      'AGE-SECRET-' + 'KEY-1' + 'Q'.repeat(51) + 'SY96KRD',
      'AIza' + 'SyAbCdEfGh1234567890AbCdEfGh12345',
      'glpat-' + 'AbCdEfGh1234567890',
    ];
    for (const s of samples) {
      expect(scrubSecrets(`key ${s} failed`), s).not.toContain(s);
    }
  });

  test('error name is scrubbed and capped; field keys are capped', () => {
    const err = new Error('boom');
    err.name = `token=AAA111 ${'x'.repeat(5000)}`;
    const out = redactFields({ err }) as { err: { name: string } };
    expect(out.err.name).not.toContain('AAA111');
    expect(out.err.name.length).toBeLessThanOrEqual(200);

    const bigKey = 'k'.repeat(100_000);
    const fields = redactFields({ [bigKey]: 'v', normal: 'x' });
    expect(Math.max(...Object.keys(fields).map((k) => k.length))).toBeLessThanOrEqual(128);
    const lines: string[] = [];
    createLogger({ sink: (l) => lines.push(l) }).info('x', { [bigKey]: 'v' });
    expect(lines[0].length).toBeLessThan(1000);
  });

  test('__proto__ field cannot become the output prototype', () => {
    const out = redactFields(JSON.parse('{"__proto__":{"polluted":1},"a":2}'));
    expect((out as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(JSON.stringify(out)).toContain('"a":2');
  });
});

describe('round6 metrics exposition hardening', () => {
  test('label keys cannot forge samples; bad keys are dropped', () => {
    resetMetrics();
    incCounter('micahost_test_total', { 'evil"} 999\nmicahost_forged_total{x="y': 'v', ok: '1' });
    const text = renderPrometheus([{ name: 'g', help: 'h', labels: { 'bad key!': 'v', '': 'e', fine: '1' }, value: 1 }]);
    expect(text).not.toContain('micahost_forged_total');
    expect(text).not.toContain('bad key');
    expect(text).toContain('micahost_test_total{ok="1"} 1');
    expect(text).toContain('g{fine="1"} 1');
    resetMetrics();
  });

  test('series key cannot collide across label shapes', () => {
    resetMetrics();
    incCounter('micahost_test_total', { a: 'b,c=d' });
    incCounter('micahost_test_total', { a: 'b', c: 'd' });
    expect(counterValue('micahost_test_total', { a: 'b,c=d' })).toBe(1);
    expect(counterValue('micahost_test_total', { a: 'b', c: 'd' })).toBe(1);
    const lines = renderPrometheus().split('\n').filter((l) => l.startsWith('micahost_test_total'));
    expect(lines).toHaveLength(2);
    resetMetrics();
  });

  test('distinct metric names cannot bypass the series cap', () => {
    resetMetrics();
    for (let i = 0; i < MAX_METRIC_SERIES + 200; i++) {
      incCounter(`micahost_name_${i}_total`, { x: 'y' });
    }
    const counterLines = renderPrometheus().split('\n')
      .filter((l) => /^micahost_(name_|metrics_overflow)/.test(l));
    expect(counterLines.length).toBeLessThanOrEqual(MAX_METRIC_SERIES + 1);
    resetMetrics();
    for (let i = 0; i < MAX_METRIC_SERIES + 200; i++) {
      observeHistogram(`micahost_hist_${i}`, { x: 'y' }, 0.1);
    }
    const histLines = renderPrometheus().split('\n').filter((l) => l.startsWith('micahost_hist_'));
    expect(histLines.length).toBeLessThanOrEqual((MAX_METRIC_SERIES + 1) * 14);
    resetMetrics();
  });

  test('label count and value length are bounded', () => {
    resetMetrics();
    const labels: Record<string, string> = {};
    for (let i = 0; i < 200; i++) labels[`k${i}`] = 'v'.repeat(5000);
    incCounter('micahost_test_total', labels);
    const line = renderPrometheus().split('\n').find((l) => l.startsWith('micahost_test_total')) ?? '';
    expect(line.length).toBeLessThan(4096);
    resetMetrics();
  });

  test('domain recorders fold non-vocabulary label values to other', () => {
    resetMetrics();
    recordSchedulerRun('job with spaces and SECRET=AAA111', 'ok', 0.1);
    recordPaymentWebhook('provider\nmicahost_forged_total 1', 'ok');
    recordSleepTransition('sleep', 'reason/with/slashes');
    const text = renderPrometheus();
    expect(text).not.toContain('AAA111');
    expect(text).not.toContain('micahost_forged_total 1');
    expect(text).toContain('job="other"');
    expect(text).toContain('provider="other"');
    expect(text).toContain('reason="other"');
    resetMetrics();
  });
});

describe('round6 telemetry path normalization', () => {
  test('short private identifiers collapse, route shapes stay', () => {
    expect(normalizeTelemetryPath('/customer/hoa-don/INV-ABC123/')).toBe('/customer/hoa-don/:id');
    expect(normalizeTelemetryPath('/panel/myserver1/files')).toBe('/panel/:id/files');
    expect(normalizeTelemetryPath('/panel/abc123def456/power')).toBe('/panel/:id/power');
    expect(normalizeTelemetryPath('/customer/sessions/ABC12345/')).toBe('/customer/sessions/:id');
    expect(normalizeTelemetryPath('/admin/khach-hang/12345/')).toBe('/admin/khach-hang/:id');
    expect(normalizeTelemetryPath('/customer/wallet/')).toBe('/customer/wallet');
    expect(normalizeTelemetryPath('/games/minecraft-paper/')).toBe('/games/minecraft-paper');
    expect(normalizeTelemetryPath('/recipes/my-recipe/')).toBe('/recipes/my-recipe');
    expect(normalizeTelemetryPath('/customer/support/new/')).toBe('/customer/support/new');
  });
});

describe('round6 SEO / robots / sitemap', () => {
  test('noindex covers encoded/dot-segment spellings and fragments', () => {
    for (const p of ['/%61dmin/', '/admin/../admin/', '/./admin/', '//admin//settings/',
      '/plan-cards/game/', '/%70anel/abc/', '/sessions/guest', '/wake']) {
      expect(isNoindexPath(p), p).toBe(true);
    }
    for (const p of ['/', '/games/', '/order/', '/recipes/', '/administrator/']) {
      expect(isNoindexPath(p), p).toBe(false);
    }
  });

  test('robots disallows exact private paths, not only prefixes', () => {
    const robots = robotsTxt('https://micahost.example');
    expect(robots).toContain('Disallow: /admin$');
    expect(robots).toContain('Disallow: /admin/');
    expect(robots).toContain('Disallow: /login$');
    expect(robots).toContain('Disallow: /plan-cards/');
  });

  test('canonical URL cannot break out of its attribute or origin', () => {
    expect(canonicalUrl('https://micahost.example', '//evil.example/x'))
      .toBe('https://micahost.example/evil.example/x/');
    expect(canonicalUrl('https://micahost.example', '/games/"onclick="x'))
      .not.toContain('"');
    expect(canonicalUrl('https://micahost.example', '/games/<script>'))
      .not.toContain('<');
    expect(canonicalUrl('https://micahost.example', '/games/minecraft-paper/'))
      .toBe('https://micahost.example/games/minecraft-paper/');
  });

  test('publicOrigin validates the request-origin fallback too', () => {
    expect(publicOrigin({}, 'https://evil.example/path?x=1')).toBe('https://evil.example');
    expect(publicOrigin({}, 'javascript:alert(1)')).toBe('');
    expect(publicOrigin({ MICAHOST_ORIGIN: 'https://micahost.example' }, 'https://evil.example'))
      .toBe('https://micahost.example');
  });

  test('sitemap XML escapes quotes in loc text', () => {
    const xml = sitemapXml('https://micahost.example', ['/games/a"b/']);
    expect(xml).not.toContain('a"b');
  });
});

describe('round6 i18n', () => {
  test('localize lookups are prototype-safe', () => {
    expect(localizeCatalogUseCase('__proto__', 'en')).toBe('__proto__');
    expect(localizeCatalogUseCase('constructor', 'en')).toBe('constructor');
    expect(localizePaymentCopy('toString', 'en')).toBe('toString');
    expect(localizeCatalogUseCase('Bot và ứng dụng nhỏ', 'en')).toBe('Bots and small apps');
  });

  test('lang cookie is Secure when either origin or request is https', () => {
    const writes: Array<{ options: Record<string, unknown> }> = [];
    const store = {
      get: () => undefined,
      set: (_name: string, _value: string, options: Record<string, unknown>) => writes.push({ options }),
    } as unknown as AstroCookies;
    const prev = process.env.MICAHOST_ORIGIN;
    process.env.MICAHOST_ORIGIN = 'http://localhost:4321';
    try {
      expect(resolveLang(store, new URL('https://micahost.example/?lang=en'))).toBe('en');
    } finally {
      if (prev === undefined) delete process.env.MICAHOST_ORIGIN;
      else process.env.MICAHOST_ORIGIN = prev;
    }
    expect(writes[0].options.secure).toBe(true);
  });
});

describe('round6 legal linkify', () => {
  test('truncated external query values are not linkified as same-site', () => {
    const parts = splitLegalText('x /order/?next=https://evil.example y');
    expect(parts.some((p) => p.href)).toBe(false);
  });

  test('documented prefill links still linkify', () => {
    const parts = splitLegalText('ticket /customer/support/new/?department=Technical&subject=%5BB%E1%BA%A3o%20m%E1%BA%ADt%5D%20 ghi');
    expect(parts.some((p) => p.href?.startsWith('/customer/support/new/?department=Technical'))).toBe(true);
  });
});
