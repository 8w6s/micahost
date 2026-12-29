import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { canonicalUrl, isNoindexPath, publicOrigin, robotsTxt, sitemapPaths, sitemapXml } from './seo';

describe('publicOrigin: production origin from env, not localhost', () => {
  test('MICAHOST_ORIGIN wins over the loopback request origin', () => {
    expect(publicOrigin({ MICAHOST_ORIGIN: 'https://micahost.example' }, 'http://127.0.0.1:4328'))
      .toBe('https://micahost.example');
    expect(publicOrigin({ MICAHOST_ORIGIN: 'https://micahost.example/' }, 'http://localhost:4321'))
      .toBe('https://micahost.example');
  });
  test('unset/invalid env falls back to request origin (dev only)', () => {
    expect(publicOrigin({}, 'http://127.0.0.1:4328')).toBe('http://127.0.0.1:4328');
    expect(publicOrigin({ MICAHOST_ORIGIN: 'https://x.example/path' }, 'http://127.0.0.1:4328'))
      .toBe('http://127.0.0.1:4328');
    expect(publicOrigin({ MICAHOST_ORIGIN: 'not a url' }, 'http://127.0.0.1:4328'))
      .toBe('http://127.0.0.1:4328');
  });
});

describe('canonicalUrl', () => {
  test('trailing slash, query/hash stripped', () => {
    expect(canonicalUrl('https://micahost.example', '/')).toBe('https://micahost.example/');
    expect(canonicalUrl('https://micahost.example', '/games')).toBe('https://micahost.example/games/');
    expect(canonicalUrl('https://micahost.example', '/games/minecraft-paper/?interest=registered#presets'))
      .toBe('https://micahost.example/games/minecraft-paper/');
    expect(canonicalUrl('https://micahost.example', '/order/?type=game&plan=x'))
      .toBe('https://micahost.example/order/');
  });
});

describe('isNoindexPath', () => {
  test('admin/panel/auth/demo/ui-kit/customer/token/api are noindex', () => {
    for (const path of ['/admin/', '/admin/support/3/', '/panel/', '/panel/abc/', '/panel/demo/',
      '/panel/servers/demo/', '/customer/', '/login/', '/register/', '/forgot-password/',
      '/reset-password/abc/', '/ui-kit/', '/wake/token/', '/sessions/guest/token/', '/api/health']) {
      expect(isNoindexPath(path)).toBe(true);
    }
  });
  test('public pages stay indexable (prefix lookalikes included)', () => {
    for (const path of ['/', '/games/', '/games/minecraft-paper/', '/code/', '/services/',
      '/hosting/', '/game-server/', '/contact/', '/terms/', '/status/', '/order/', '/administrator/']) {
      expect(isNoindexPath(path)).toBe(false);
    }
  });
});

describe('robots + sitemap', () => {
  test('robots disallows private areas and points at absolute sitemap', () => {
    const robots = robotsTxt('https://micahost.example');
    expect(robots).toContain('Disallow: /admin/');
    expect(robots).toContain('Disallow: /panel/');
    expect(robots).toContain('Disallow: /ui-kit/');
    expect(robots).toContain('Sitemap: https://micahost.example/sitemap.xml');
    expect(robots).not.toContain('localhost');
  });
  test('sitemap lists public pages + game details, no private paths', () => {
    const paths = sitemapPaths({ gameSlugs: ['minecraft-paper', 'terraria', 'bad slug!'], vpsEnabled: false });
    expect(paths).toContain('/');
    expect(paths).toContain('/games/minecraft-paper/');
    expect(paths).not.toContain('/vps/');
    expect(paths.some((p) => p.includes('bad'))).toBe(false);
    expect(paths.some((p) => isNoindexPath(p))).toBe(false);
    expect(sitemapPaths({ gameSlugs: [], vpsEnabled: true })).toContain('/vps/');
    const xml = sitemapXml('https://micahost.example', paths);
    expect(xml).toContain('<loc>https://micahost.example/games/terraria/</loc>');
    expect(xml).not.toContain('127.0.0.1');
  });
});
