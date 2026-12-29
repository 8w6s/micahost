/**
 * Canonical route map + legacy redirect resolver (IA dedup, 2026-12-26).
 * Full rationale: docs/ia-audit.md.
 *
 * One canonical route per concept:
 * - Shop/catalog:      /services/ (all plans) · /hosting/ /vps/ /game-server/
 *                      (per-kind product pages) · /games/ (per-game discovery)
 *                      · /code/ (code/bot eggs) · /recipes/ (public gallery)
 * - Checkout:          /order/ (public, signed-out preview) ->
 *                      /customer/order/ (signed-in checkout)
 * - Owned services:    /customer/services/ (billing/list/detail) for money,
 *                      /panel/ + /panel/<id>/ for runtime control of EVERY
 *                      kind (game/hosting/code/vps). There is no separate
 *                      game-server panel: /panel/game-servers/* and
 *                      /panel/servers/* are legacy aliases of /panel/<id>/.
 * - Play sessions:     /customer/sessions/* (guest links stay /sessions/guest/*)
 * - My recipes:        /customer/recipes/ (public gallery is /recipes/)
 * - Customer/admin:    English section slugs only (/customer/wallet/,
 *                      /admin/customers/ …). The Vietnamese internal section
 *                      names (vi-tien, khach-hang …) are implementation
 *                      detail and redirect to the canonical slug.
 *
 * legacyRedirect() is pure so the map is unit-tested (routes.test.ts) and
 * the middleware stays a thin 308 wrapper that preserves query + trailing
 * slash. 308 (not 301/302) keeps the method for any form still posting to
 * a legacy path. Token/callback paths (/wake/*, /sessions/guest/*,
 * /api/**, OAuth callbacks) are NEVER redirected.
 */

/** Prefix aliases: [legacy prefix, canonical prefix]. Suffix is preserved. */
const PREFIX_ALIASES: Array<[string, string]> = [
  // Vietnamese customer area (pre-English-slug URLs)
  ['/khach-hang/ho-tro-moi', '/customer/support/new'],
  ['/khach-hang/mua-server', '/customer/order'],
  ['/khach-hang/don-hang', '/customer/orders'],
  ['/khach-hang/dich-vu', '/customer/services'],
  ['/khach-hang/hoa-don', '/customer/invoices'],
  ['/khach-hang/ho-tro', '/customer/support'],
  ['/khach-hang/tai-khoan', '/customer/account'],
  ['/khach-hang/vi', '/customer/wallet'],
  ['/khach-hang', '/customer'],
  // Vietnamese admin area
  ['/quan-tri/goi-dich-vu', '/admin/products'],
  ['/quan-tri/ma-giam-gia', '/admin/coupons'],
  ['/quan-tri/don-hang', '/admin/orders'],
  ['/quan-tri/hoa-don', '/admin/invoices'],
  ['/quan-tri/dich-vu', '/admin/services'],
  ['/quan-tri/ha-tang', '/admin/infrastructure'],
  ['/quan-tri/nhat-ky', '/admin/audit'],
  ['/quan-tri/ho-tro', '/admin/support'],
  ['/quan-tri/cai-dat', '/admin/settings'],
  ['/quan-tri/tai-khoan', '/admin/account'],
  ['/quan-tri', '/admin'],
  // Internal VI section slugs under /customer (were live duplicate URLs)
  ['/customer/ho-tro-moi', '/customer/support/new'],
  ['/customer/mua-server', '/customer/order'],
  ['/customer/don-hang', '/customer/orders'],
  ['/customer/dich-vu', '/customer/services'],
  ['/customer/hoa-don', '/customer/invoices'],
  ['/customer/ho-tro', '/customer/support'],
  ['/customer/tai-khoan', '/customer/account'],
  ['/customer/ten-mien', '/customer/domains'],
  ['/customer/vi-tien', '/customer/wallet'],
  ['/customer/vi', '/customer/wallet'],
  ['/customer/buoi-choi', '/customer/sessions'],
  ['/customer/cong-thuc-egg', '/customer/recipes'],
  // Internal VI section slugs under /admin (were live duplicate URLs)
  ['/admin/goi-dich-vu', '/admin/products'],
  ['/admin/ma-giam-gia', '/admin/coupons'],
  ['/admin/don-hang', '/admin/orders'],
  ['/admin/hoa-don', '/admin/invoices'],
  ['/admin/dich-vu', '/admin/services'],
  ['/admin/ha-tang', '/admin/infrastructure'],
  ['/admin/nhat-ky', '/admin/audit'],
  ['/admin/ho-tro', '/admin/support'],
  ['/admin/cai-dat', '/admin/settings'],
  ['/admin/tai-khoan', '/admin/account'],
  ['/admin/khach-hang', '/admin/customers'],
  ['/admin/can-xu-ly', '/admin/action-required'],
  ['/admin/xuat-ban', '/admin/publish'],
  ['/admin/ra-mat', '/admin/launch'],
  ['/admin/vi-pham', '/admin/abuse'],
  ['/admin/nhan-su', '/admin/staff'],
  ['/admin/bao-cao', '/admin/analytics'],
  ['/admin/tu-dong-hoa', '/admin/automation'],
  ['/admin/cap-nhat', '/admin/updates'],
  ['/admin/nguon-ovh', '/admin/ovh-source'],
  ['/admin/nguon-gia', '/admin/pricing-sync'],
  ['/admin/ten-mien-khach', '/admin/domains'],
  // Panel aliases: runtime control lives at /panel/<id>/ for every kind.
  ['/customer/panel', '/panel'],
  ['/customer/game-servers', '/panel'],
  ['/admin/panel', '/panel'],
  // Auth aliases
  ['/dang-nhap', '/login'],
  ['/dang-ky', '/register'],
  ['/quen-mat-khau', '/forgot-password'],
  ['/dat-lai-mat-khau', '/reset-password'],
];

/** Exact-only aliases (no suffix carry-over). */
const EXACT_ALIASES = new Map<string, string>([
  // Shop entry points people guess/bookmark
  ['/cua-hang', '/services'],
  ['/shop', '/services'],
  ['/store', '/services'],
  ['/catalog', '/services'],
  ['/pricing', '/services'],
  ['/bang-gia', '/services'],
  // Plural/typo of the game-server product page (was a 404)
  ['/game-servers', '/game-server'],
  ['/games-server', '/game-server'],
  // Panel list aliases
  ['/panel/servers', '/panel'],
  ['/panel/game-servers', '/panel'],
  // Play sessions live under the customer area; /sessions/ was linked
  // from /order/ but had no page (404). Guest links are exempt below.
  ['/sessions', '/customer/sessions'],
  ['/session', '/customer/sessions'],
]);

/** Paths that must never be redirected (tokens, callbacks, APIs). */
function isExempt(path: string): boolean {
  return (
    path.startsWith('/api/') ||
    path.startsWith('/wake/') ||
    path.startsWith('/sessions/guest/') ||
    path === '/panel/servers/demo' // canonical VPS demo preview page
  );
}

/**
 * Map a legacy pathname to its canonical pathname, or null when the path
 * is already canonical (or unknown — unknown paths 404 as before).
 * Input may carry a trailing slash; output never does (root excepted).
 */
export function legacyRedirect(pathname: string): string | null {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (isExempt(path)) return null;

  const exact = EXACT_ALIASES.get(path);
  if (exact) return exact;

  // /panel/game-servers/<id> and /panel/servers/<id> -> /panel/<id>
  // (game-servers/demo -> /panel/demo, the canonical game demo preview;
  //  servers/demo is exempt above as the canonical VPS demo page).
  const panelAlias = /^\/panel\/(?:game-servers|servers)\/(.+)$/.exec(path);
  if (panelAlias) return `/panel/${panelAlias[1]}`;

  // /game-servers/<id> is a panel deep link people paste; the bare
  // /game-servers (handled above) is the shop product page.
  const gameServers = /^\/game-servers\/(.+)$/.exec(path);
  if (gameServers) return `/panel/${gameServers[1]}`;

  // /sessions/<...> -> /customer/sessions/<...> (guest exempt above),
  // e.g. a shared /sessions/join/<code> lands on the join preview.
  const sessions = /^\/sessions\/(.+)$/.exec(path);
  if (sessions) return `/customer/sessions/${sessions[1]}`;

  // Longest prefix wins so /khach-hang/ho-tro-moi beats /khach-hang.
  let best: [string, string] | null = null;
  for (const alias of PREFIX_ALIASES) {
    const [from] = alias;
    if ((path === from || path.startsWith(`${from}/`)) && (!best || from.length > best[0].length)) {
      best = alias;
    }
  }
  if (best) return `${best[1]}${path.slice(best[0].length)}`;

  return null;
}

/** Canonical public nav (one set for every public page; see ia-audit.md). */
export const PUBLIC_NAV = [
  { href: '/services/', key: 'services' },
  { href: '/games/', key: 'games' },
  { href: '/game-server/', key: 'game-server' },
  { href: '/code/', key: 'code' },
  { href: '/recipes/', key: 'recipes' },
  { href: '/status/', key: 'status' },
  // UX32: FAQ was footer-only, so mobile help meant scrolling the
  // whole page; one nav entry makes it menu -> FAQ (2 taps).
  { href: '/faq/', key: 'faq' },
] as const;

export type PublicNavKey = (typeof PUBLIC_NAV)[number]['key'];
