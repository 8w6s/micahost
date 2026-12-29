import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { legacyRedirect, PUBLIC_NAV } from './routes';

describe('legacyRedirect: panel is the one runtime-control home', () => {
  test('game-servers/servers panel aliases collapse to /panel/<id>', () => {
    expect(legacyRedirect('/panel/game-servers/abc')).toBe('/panel/abc');
    expect(legacyRedirect('/panel/game-servers/abc/')).toBe('/panel/abc');
    expect(legacyRedirect('/panel/servers/abc')).toBe('/panel/abc');
    expect(legacyRedirect('/panel/servers')).toBe('/panel');
    expect(legacyRedirect('/panel/game-servers')).toBe('/panel');
    expect(legacyRedirect('/customer/panel/abc')).toBe('/panel/abc');
    expect(legacyRedirect('/customer/game-servers')).toBe('/panel');
  });

  test('bare /game-servers is the shop page, /game-servers/<id> is panel', () => {
    expect(legacyRedirect('/game-servers')).toBe('/game-server');
    expect(legacyRedirect('/game-servers/')).toBe('/game-server');
    expect(legacyRedirect('/game-servers/abc')).toBe('/panel/abc');
  });

  test('demo previews: game alias canonicalizes, VPS demo is canonical', () => {
    expect(legacyRedirect('/panel/game-servers/demo')).toBe('/panel/demo');
    expect(legacyRedirect('/panel/servers/demo')).toBeNull();
    expect(legacyRedirect('/panel/demo')).toBeNull();
  });
});

describe('legacyRedirect: sessions + shop aliases', () => {
  test('sessions live under /customer, guest token links untouched', () => {
    expect(legacyRedirect('/sessions')).toBe('/customer/sessions');
    expect(legacyRedirect('/sessions/join/CODE')).toBe('/customer/sessions/join/CODE');
    expect(legacyRedirect('/sessions/guest/token123')).toBeNull();
    expect(legacyRedirect('/customer/sessions')).toBeNull();
    expect(legacyRedirect('/customer/sessions/join/CODE')).toBeNull();
  });

  test('shop guesses land on the catalog', () => {
    for (const p of ['/shop', '/store', '/catalog', '/pricing', '/bang-gia', '/cua-hang']) {
      expect(legacyRedirect(p)).toBe('/services');
    }
  });
});

describe('legacyRedirect: VI section slugs are not duplicate live URLs', () => {
  test('customer VI slugs -> EN canonical, suffix preserved', () => {
    expect(legacyRedirect('/customer/vi-tien')).toBe('/customer/wallet');
    expect(legacyRedirect('/customer/vi')).toBe('/customer/wallet');
    expect(legacyRedirect('/customer/ten-mien')).toBe('/customer/domains');
    expect(legacyRedirect('/customer/dich-vu/abc')).toBe('/customer/services/abc');
    expect(legacyRedirect('/customer/ho-tro-moi')).toBe('/customer/support/new');
    expect(legacyRedirect('/customer/buoi-choi')).toBe('/customer/sessions');
    expect(legacyRedirect('/customer/cong-thuc-egg')).toBe('/customer/recipes');
    expect(legacyRedirect('/khach-hang/vi')).toBe('/customer/wallet');
    expect(legacyRedirect('/khach-hang')).toBe('/customer');
  });

  test('admin VI slugs -> EN canonical', () => {
    expect(legacyRedirect('/admin/khach-hang')).toBe('/admin/customers');
    expect(legacyRedirect('/admin/can-xu-ly')).toBe('/admin/action-required');
    expect(legacyRedirect('/admin/xuat-ban')).toBe('/admin/publish');
    expect(legacyRedirect('/admin/ra-mat')).toBe('/admin/launch');
    expect(legacyRedirect('/admin/vi-pham')).toBe('/admin/abuse');
    expect(legacyRedirect('/admin/nhan-su')).toBe('/admin/staff');
    expect(legacyRedirect('/admin/bao-cao')).toBe('/admin/analytics');
    expect(legacyRedirect('/admin/tu-dong-hoa')).toBe('/admin/automation');
    expect(legacyRedirect('/admin/cap-nhat')).toBe('/admin/updates');
    expect(legacyRedirect('/admin/nguon-ovh')).toBe('/admin/ovh-source');
    expect(legacyRedirect('/admin/nguon-gia')).toBe('/admin/pricing-sync');
    expect(legacyRedirect('/admin/ten-mien-khach')).toBe('/admin/domains');
    expect(legacyRedirect('/quan-tri')).toBe('/admin');
  });
});

describe('legacyRedirect: canonical + exempt paths never redirect', () => {
  test('canonical routes are stable (no chains, no loops)', () => {
    const canonical = [
      '/', '/services', '/hosting', '/vps', '/game-server', '/games',
      '/games/minecraft', '/code', '/recipes', '/recipes/abc', '/order',
      '/status', '/login', '/register', '/panel', '/panel/abc',
      '/customer', '/customer/services', '/customer/services/abc',
      '/customer/order', '/customer/wallet', '/customer/sessions',
      '/customer/recipes', '/admin', '/admin/customers', '/admin/services',
      '/admin/action-required', '/ui-kit', '/terms', '/contact',
    ];
    for (const p of canonical) expect(legacyRedirect(p)).toBeNull();
  });

  test('every redirect target is itself canonical', () => {
    const legacy = [
      '/game-servers', '/game-servers/abc', '/sessions', '/sessions/join/X',
      '/panel/servers/abc', '/panel/game-servers/demo', '/shop',
      '/customer/vi-tien', '/admin/khach-hang', '/khach-hang/ho-tro-moi',
      '/quan-tri/don-hang', '/dang-nhap', '/customer/panel/abc',
    ];
    for (const p of legacy) {
      const target = legacyRedirect(p);
      expect(target).not.toBeNull();
      expect(legacyRedirect(target!)).toBeNull();
    }
  });

  test('token/callback/API paths are exempt', () => {
    expect(legacyRedirect('/wake/token123')).toBeNull();
    expect(legacyRedirect('/api/wake/token123')).toBeNull();
    expect(legacyRedirect('/api/payments/sepay/webhook')).toBeNull();
    expect(legacyRedirect('/api/auth/oauth/google/callback')).toBeNull();
    expect(legacyRedirect('/api/sessions/guest/token123/pay')).toBeNull();
  });

  test('unknown paths stay unknown (404 as before)', () => {
    expect(legacyRedirect('/khong-ton-tai')).toBeNull();
    expect(legacyRedirect('/admin/khong-co')).toBeNull();
  });
});

describe('internal links point at canonical routes only', () => {
  function astroFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? astroFiles(path) : path.endsWith('.astro') ? [path] : [];
    });
  }

  test('no href in src/** targets a legacy alias', () => {
    const offenders: string[] = [];
    for (const file of astroFiles(join(import.meta.dir, '..'))) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(/href=(?:"(\/[^"#?]*)"|\{`(\/[^`$#?]*))/g)) {
        const href = (match[1] ?? match[2] ?? '').replace(/\/$/, '') || '/';
        if (href.startsWith('/api/')) continue;
        if (legacyRedirect(href) !== null) offenders.push(`${file}: ${href}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('public nav hrefs are canonical', () => {
    for (const item of PUBLIC_NAV) {
      expect(legacyRedirect(item.href)).toBeNull();
    }
  });
});

test('L5: demo aliases canonicalize to demo previews (middleware 404s them in prod)', () => {
  expect(legacyRedirect('/game-servers/demo')).toBe('/panel/demo');
  expect(legacyRedirect('/customer/panel/servers/demo')).toBe('/panel/servers/demo');
  expect(legacyRedirect('/admin/panel/demo')).toBe('/panel/demo');
  expect(legacyRedirect('/sessions/join/AB3K9XYZ')).toBe('/customer/sessions/join/AB3K9XYZ');
});
