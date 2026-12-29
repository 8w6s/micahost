/**
 * Share/SEO readiness (prod5): one place for the public origin,
 * canonical URLs, noindex paths, robots.txt and sitemap paths.
 *
 * Production origin comes from MICAHOST_ORIGIN (required https origin
 * in production, server/env-validation.ts) — never the loopback Host
 * the panel sees behind Caddy. The request origin is only a dev
 * fallback when the env var is unset/invalid.
 */
function validHttpOrigin(raw: string): string {
  try {
    const url = new URL(raw.trim());
    if ((url.protocol === 'https:' || url.protocol === 'http:')
      && !url.username && !url.password) {
      return url.origin;
    }
  } catch { /* not an origin */ }
  return '';
}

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
  // Round6: validate the fallback too — a raw request origin with a
  // path/query (or a non-http scheme) must never land in canonical,
  // robots or sitemap output verbatim.
  return validHttpOrigin(requestOrigin);
}

/** Canonical page URL: origin + path with trailing slash, no query
 *  (except the language variant: EN pages canonicalize to ?lang=en
 *  instead of pointing at the Vietnamese page, round6). */
export function canonicalUrl(origin: string, pathname: string, lang?: string): string {
  const safeOrigin = validHttpOrigin(origin);
  const rawPath = pathname.split(/[?#]/)[0] ?? '/';
  // Round6: collapse duplicate slashes (//evil.example became a
  // protocol-relative-looking canonical) and percent-encode the
  // characters that could break out of the href attribute.
  const segments = rawPath.split('/').filter(Boolean).map((segment) =>
    segment.replace(/["<>\\^`{|}\s\u0000-\u001f\u007f]/g, (ch) => encodeURIComponent(ch)));
  const path = segments.length ? `/${segments.join('/')}/` : '/';
  return `${safeOrigin}${path}${lang === 'en' ? '?lang=en' : ''}`;
}

/** Areas that must never be indexed/shared: admin, panel, customer,
 *  auth, demo/ui-kit, token links, plan-card fragments and the API. */
const NOINDEX_PREFIXES = [
  '/admin', '/admin-otp', '/panel', '/customer', '/api',
  '/login', '/register', '/forgot-password', '/reset-password',
  '/ui-kit', '/wake', '/sessions/guest', '/sessions/join', '/plan-cards',
];

export function isNoindexPath(pathname: string): boolean {
  // Round6: normalize like the router does — percent-decoded
  // segments, dot segments resolved, duplicate slashes collapsed —
  // so /%61dmin/, /./admin/ and //admin//settings/ cannot dodge the
  // X-Robots-Tag header (Astro decodes before routing; this keeps
  // the unit-level contract honest for any other caller).
  const segments: string[] = [];
  for (const raw of pathname.split('/')) {
    if (!raw) continue;
    let segment = raw;
    try { segment = decodeURIComponent(raw); } catch { /* keep raw */ }
    if (segment === '.') continue;
    if (segment === '..') { segments.pop(); continue; }
    segments.push(segment.toLowerCase());
  }
  const path = `/${segments.join('/')}`;
  return NOINDEX_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

export function robotsTxt(origin: string): string {
  return [
    'User-agent: *',
    'Allow: /',
    // Round6: Disallow: /admin/ never matched the exact /admin (no
    // trailing slash) — list both spellings for every private area.
    ...NOINDEX_PREFIXES.flatMap((prefix) => [`Disallow: ${prefix}$`, `Disallow: ${prefix}/`]),
    '',
    `Sitemap: ${validHttpOrigin(origin)}/sitemap.xml`,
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
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  const urls = paths
    .map((path) => `  <url><loc>${escapeXml(canonicalUrl(origin, path))}</loc></url>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}
