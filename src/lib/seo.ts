/**
 * Share/SEO readiness (prod5): one place for the public origin,
 * canonical URLs, noindex paths, robots.txt and sitemap paths.
 *
 * Production origin comes from MICAHOST_ORIGIN (required https origin
 * in production, server/env-validation.ts) — never the loopback Host
 * the panel sees behind Caddy. The request origin is only a dev
 * fallback when the env var is unset/invalid.
 */
export function publicOrigin(env: Record<string, string | undefined>, requestOrigin: string): string {
  const configured = env.MICAHOST_ORIGIN?.trim().replace(/\/+$/, '');
  if (configured) {
    try {
      const url = new URL(configured);
      if ((url.protocol === 'https:' || url.protocol === 'http:')
        && !url.username && !url.password && !url.search && !url.hash
        && (url.pathname === '/' || url.pathname === '')) {
        return url.origin;
      }
    } catch { /* fall through to request origin */ }
  }
  return requestOrigin.replace(/\/+$/, '');
}

/** Canonical page URL: origin + path with trailing slash, no query. */
export function canonicalUrl(origin: string, pathname: string): string {
  const clean = `/${pathname.replace(/^\/+/, '').split(/[?#]/)[0]}`;
  const path = clean === '/' || clean.endsWith('/') ? clean : `${clean}/`;
  return `${origin.replace(/\/+$/, '')}${path}`;
}

/** Areas that must never be indexed/shared: admin, panel, customer,
 *  auth, demo/ui-kit, token links and the API. */
const NOINDEX_PREFIXES = [
  '/admin', '/admin-otp', '/panel', '/customer', '/api',
  '/login', '/register', '/forgot-password', '/reset-password',
  '/ui-kit', '/wake', '/sessions/guest', '/sessions/join',
];

export function isNoindexPath(pathname: string): boolean {
  const path = `/${pathname.replace(/^\/+/, '')}`.replace(/\/+$/, '') || '/';
  return NOINDEX_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

export function robotsTxt(origin: string): string {
  return [
    'User-agent: *',
    'Allow: /',
    ...NOINDEX_PREFIXES.map((prefix) => `Disallow: ${prefix}/`),
    '',
    `Sitemap: ${origin.replace(/\/+$/, '')}/sitemap.xml`,
    '',
  ].join('\n');
}

/** Public, indexable pages only — no auth/panel/order checkout paths. */
export function sitemapPaths(options: { gameSlugs: string[]; vpsEnabled: boolean }): string[] {
  const paths = [
    '/', '/services/', '/games/', '/code/', '/hosting/', '/game-server/',
    ...(options.vpsEnabled ? ['/vps/'] : []),
    '/status/', '/faq/', '/contact/', '/terms/', '/privacy/', '/refund/', '/sla/',
    ...options.gameSlugs
      .filter((slug) => /^[a-z0-9][a-z0-9-]*$/i.test(slug))
      .map((slug) => `/games/${slug}/`),
  ];
  return [...new Set(paths)];
}

export function sitemapXml(origin: string, paths: string[]): string {
  const escapeXml = (value: string) => value
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const urls = paths
    .map((path) => `  <url><loc>${escapeXml(canonicalUrl(origin, path))}</loc></url>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}
