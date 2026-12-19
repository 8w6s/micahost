/*
 * Parse HTTP User-Agent strings into structured OS, browser, and device labels
 * for the account security and login history table.
 */

import type { Lang } from './i18n';

export interface ParsedUserAgent {
  os: string;
  browser: string;
  device: string;
  raw: string;
}

function cleanVersion(raw: string): string {
  return raw.replace(/_/g, '.').replace(/[^0-9.]/g, '');
}

function majorVersion(raw: string): string {
  const parts = raw.split('.');
  return parts[0] || '';
}

function detectOs(ua: string, lang: Lang): string {
  if (!ua) return lang === 'en' ? 'Unknown OS' : 'Không rõ hệ điều hành';

  if (/Windows NT 10\.0/i.test(ua)) {
    const arch = /ARM64|WOA/i.test(ua) ? 'ARM64' : /Win64|x64|WOW64/i.test(ua) ? '64-bit' : '';
    return arch ? `Windows 10 / 11 (${arch})` : 'Windows 10 / 11';
  }
  if (/Windows NT 6\.3/i.test(ua)) return 'Windows 8.1';
  if (/Windows NT 6\.2/i.test(ua)) return 'Windows 8';
  if (/Windows NT 6\.1/i.test(ua)) return 'Windows 7';
  if (/Windows/i.test(ua)) return 'Windows';

  const iosMatch = /(?:iPhone|CPU iPhone) OS ([\d_]+)/i.exec(ua)
    ?? /iPhone OS ([\d_]+)/i.exec(ua);
  if (iosMatch) return `iOS ${cleanVersion(iosMatch[1])} (iPhone)`;

  const ipadMatch = /(?:iPad; CPU OS|CPU OS) ([\d_]+)/i.exec(ua);
  if (/iPad/i.test(ua)) {
    return ipadMatch ? `iPadOS ${cleanVersion(ipadMatch[1])}` : 'iPadOS (iPad)';
  }
  if (/Macintosh/i.test(ua) && /Mobile\//i.test(ua)) return 'iPadOS';

  const macMatch = /Mac OS X ([\d_]+)/i.exec(ua);
  if (macMatch) return `macOS ${cleanVersion(macMatch[1])}`;
  if (/Macintosh/i.test(ua)) return 'macOS';

  const androidMatch = /Android\s+([\d.]+)/i.exec(ua);
  if (androidMatch) {
    const ver = cleanVersion(androidMatch[1]);
    return ver ? `Android ${ver}` : 'Android';
  }
  if (/Android/i.test(ua)) return 'Android';

  if (/CrOS\s+([^\s)]+)/i.test(ua)) return 'ChromeOS';
  if (/Ubuntu/i.test(ua)) return 'Linux · Ubuntu';
  if (/Fedora/i.test(ua)) return 'Linux · Fedora';
  if (/Debian/i.test(ua)) return 'Linux · Debian';
  if (/Linux/i.test(ua)) {
    const arch = /aarch64|arm64/i.test(ua) ? 'ARM64' : /x86_64|amd64/i.test(ua) ? 'x86_64' : '';
    return arch ? `Linux (${arch})` : 'Linux';
  }

  if (/curl|wget|httpie|Bun\/|node|undici|python-requests|PostmanRuntime/i.test(ua)) {
    return lang === 'en' ? 'CLI / API Runtime' : 'Môi trường dòng lệnh / API';
  }

  return lang === 'en' ? 'Other OS' : 'Hệ điều hành khác';
}

function detectBrowser(ua: string, lang: Lang): string {
  if (!ua) return lang === 'en' ? 'Unknown browser' : 'Không rõ trình duyệt';

  const checks: [RegExp, string][] = [
    [/EdgA\/([\d.]+)/i, 'Microsoft Edge Mobile'],
    [/EdgiOS\/([\d.]+)/i, 'Microsoft Edge (iOS)'],
    [/Edg\/([\d.]+)/i, 'Microsoft Edge'],
    [/OPR\/([\d.]+)/i, 'Opera'],
    [/Vivaldi\/([\d.]+)/i, 'Vivaldi'],
    [/SamsungBrowser\/([\d.]+)/i, 'Samsung Internet'],
    [/HeadlessChrome\/([\d.]+)/i, 'Headless Chrome'],
    [/;\s*wv\).*Chrome\/([\d.]+)/i, 'Android WebView'],
    [/CriOS\/([\d.]+)/i, 'Google Chrome (iOS)'],
    [/Brave\/([\d.]+)/i, 'Brave'],
    [/FxiOS\/([\d.]+)/i, 'Mozilla Firefox (iOS)'],
    [/Firefox\/([\d.]+)/i, 'Mozilla Firefox'],
    [/Chrome\/([\d.]+)/i, 'Google Chrome'],
    [/Version\/([\d.]+).*Safari\//i, 'Safari'],
    [/curl\/([\d.]+)/i, 'cURL'],
    [/Wget\/([\d.]+)/i, 'Wget'],
    [/HTTPie\/([\d.]+)/i, 'HTTPie'],
    [/Bun\/([\d.]+)/i, 'Bun Runtime'],
    [/node(?:\.js)?\/([\d.]+)/i, 'Node.js Runtime'],
    [/undici/i, 'Undici'],
    [/python-requests\/([\d.]+)/i, 'Python Requests'],
    [/PostmanRuntime\/([\d.]+)/i, 'Postman'],
  ];

  for (const [pattern, name] of checks) {
    const match = pattern.exec(ua);
    if (match) {
      const maj = majorVersion(match[1]);
      return maj ? `${name} ${maj}` : name;
    }
  }

  if (/Safari\//i.test(ua) && !/Chrome/i.test(ua)) return 'Safari';
  if (/Mozilla\//i.test(ua)) return lang === 'en' ? 'Web browser' : 'Trình duyệt web';
  return ua.slice(0, 42);
}

function detectDevice(ua: string, lang: Lang): ParsedUserAgent['device'] {
  if (!ua) return lang === 'en' ? 'Desktop' : 'Máy tính';
  if (/curl|wget|httpie|Bun\/|PostmanRuntime|python-requests|undici|node-fetch/i.test(ua)) return 'CLI / Script';
  if (/Macintosh/i.test(ua) && /Mobile\//i.test(ua)) return lang === 'en' ? 'Tablet' : 'Máy tính bảng';
  if (/iPad|Tablet|PlayBook|Silk/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua))) {
    return lang === 'en' ? 'Tablet' : 'Máy tính bảng';
  }
  if (/Mobi|iPhone|iPod|Android.*Mobile|Windows Phone/i.test(ua)) {
    return lang === 'en' ? 'Mobile' : 'Điện thoại';
  }
  return lang === 'en' ? 'Desktop' : 'Máy tính';
}

export function parseUserAgent(ua: string, lang: Lang = 'vi'): ParsedUserAgent {
  return {
    os: detectOs(ua, lang),
    browser: detectBrowser(ua, lang),
    device: detectDevice(ua, lang),
    raw: ua,
  };
}

export function formatClientIp(ip: string, lang: Lang = 'vi'): string {
  const clean = ip.trim();
  if (!clean) return lang === 'en' ? 'Not recorded' : 'Không ghi nhận';
  const normalized = clean.toLowerCase();
  if (normalized === '::1' || normalized === '0:0:0:0:0:0:0:1' || normalized === '127.0.0.1'
    || normalized === '::ffff:127.0.0.1' || normalized === '::ffff:7f00:1'
    || normalized === '0:0:0:0:0:ffff:7f00:1') {
    return `${clean} (Localhost)`;
  }
  return clean;
}
