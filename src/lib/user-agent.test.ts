import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { formatClientIp, parseUserAgent } from './user-agent';

describe('parseUserAgent', () => {
  test('identifies Android WebView before the Chrome token', () => {
    const result = parseUserAgent(
      'Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.81 Mobile Safari/537.36',
    );

    expect(result.browser).toBe('Android WebView 131');
    expect(result.device).toBe('Điện thoại');
  });

  test('identifies Firefox on iPhone as iOS', () => {
    const result = parseUserAgent(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/128.0 Mobile/15E148 Safari/605.1.15',
    );

    expect(result.os).toBe('iOS 17.5 (iPhone)');
    expect(result.browser).toBe('Mozilla Firefox (iOS) 128');
    expect(result.device).toBe('Điện thoại');
  });

  test('recognizes Safari on iPadOS when the browser requests desktop sites', () => {
    const result = parseUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
      'en',
    );

    expect(result.os).toBe('iPadOS');
    expect(result.browser).toBe('Safari 17');
    expect(result.device).toBe('Tablet');
  });

  test('identifies Wget and HTTPie as command-line clients', () => {
    expect(parseUserAgent('Wget/1.21.4').browser).toBe('Wget 1');
    expect(parseUserAgent('HTTPie/3.2.4').browser).toBe('HTTPie 3');
    expect(parseUserAgent('HTTPie/3.2.4').device).toBe('CLI / Script');
    expect(parseUserAgent('Wget/1.21.4').os).toBe('Môi trường dòng lệnh / API');
  });
});

describe('formatClientIp', () => {
  test('recognizes Brave before its Chromium token', () => {
    expect(parseUserAgent('Mozilla/5.0 Chrome/120.0.0.0 Brave/120.1.2.3').browser).toBe('Brave 120');
  });

  test('recognizes expanded IPv6 loopback as localhost', () => {
    expect(formatClientIp('0:0:0:0:0:0:0:1')).toBe('0:0:0:0:0:0:0:1 (Localhost)');
  });

  test('recognizes IPv4-mapped IPv6 loopback regardless of hex casing', () => {
    expect(formatClientIp('::FFFF:127.0.0.1')).toBe('::FFFF:127.0.0.1 (Localhost)');
    expect(formatClientIp('::FFFF:7F00:1')).toBe('::FFFF:7F00:1 (Localhost)');
    expect(formatClientIp('0:0:0:0:0:ffff:7f00:1')).toBe('0:0:0:0:0:ffff:7f00:1 (Localhost)');
  });
});
