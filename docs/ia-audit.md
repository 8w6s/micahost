# IA audit — route/nav deduplication (2026-12-26)

Goal: one canonical route per concept; anything redundant is deleted or
merged, everything else keeps a clear, named role. Redirect map lives in
`src/lib/routes.ts` (`legacyRedirect`, pure + unit-tested in
`src/lib/routes.test.ts`); middleware answers **308** (method-preserving)
with query string and trailing slash preserved. Token/callback/API paths
(`/wake/*`, `/sessions/guest/*`, `/api/**`, OAuth callbacks) are never
redirected. Demo previews keep production 404 semantics even via legacy
aliases (middleware checks the demo guard before redirecting).

## Canonical map

| Concept | Canonical | Notes |
|---|---|---|
| Catalog (all plans, compare) | `/services/` | shop entry point |
| Product page per kind | `/hosting/` · `/vps/` · `/game-server/` | `[service].astro`; `/vps/` 302s to `/hosting/` while VPS is flag-off |
| Per-game discovery | `/games/` · `/games/<slug>/` | game-first browsing, links into `/game-server/` + order |
| Code/bot eggs | `/code/` | distinct catalog (tiers, TOS, egress) |
| Public egg recipes | `/recipes/` · `/recipes/<id>/` | gallery; mine = `/customer/recipes/` |
| Checkout | `/order/` → `/customer/order/` | public preview/selection, signed-in checkout (shop-flow worker owns steps) |
| Owned services (money) | `/customer/services/` · `/customer/services/<id>/` | billing, renewal, upgrade, domains |
| Runtime control (all kinds) | `/panel/` · `/panel/<id>/` | **the** panel: game/hosting/code/VPS in one place |
| Demo previews | `/panel/demo/` (game) · `/panel/servers/demo/` (VPS) | prod: 404 except full admin (demo guard) |
| Play sessions | `/customer/sessions/*` | guest split-bill links stay `/sessions/guest/<token>/` |
| Customer area | `/customer/<en-slug>/` | services, domains, order, orders, invoices, wallet, support, account, sessions, recipes |
| Admin area | `/admin/<en-slug>/` | see admin table below |
| Status / legal / auth | `/status/` · `/terms/` `/privacy/` `/refund/` `/sla/` `/contact/` · `/login/` `/register/` … | unchanged |
| Wake link | `/wake/<token>/` | token page, never redirected |

Public nav (one set, `src/components/PublicNav.astro`, VI/EN labels from
i18n): **Dịch vụ/Services · Game hot/Hot games · Game Server · Code / Bot ·
Công thức egg/Egg recipes · Trạng thái/Status**. Hosting/VPS product pages
are reached from `/services/` and in-page content, not the top nav.

## Deleted

| What | Why |
|---|---|
| `src/pages/panel/servers/index.astro` (redirect stub) | middleware map now owns `/panel/servers` → `/panel/` |
| `src/pages/panel/servers/[id].astro` (redirect stub) | middleware: `/panel/servers/<id>` → `/panel/<id>/` (demo exempt) |
| `src/pages/panel/game-servers/[id].astro` (redirect stub) | middleware: `/panel/game-servers/<id>` → `/panel/<id>/` |
| Per-page hand-rolled public nav link sets (9 pages/shells) | replaced by shared `PublicNav` (sets differed in items + order; LegalPage even linked `/vps/` unconditionally) |
| Dead `vpsEnabled` decl/import in `code/index.astro` | only used by the deleted nav copy |

No dead components/CSS/API endpoints found: every `src/components/**`
file has ≥1 importer, every stylesheet is reachable (`@import` chains
included), every API route has a caller or is a tested surface (below).

## Merged / redirected (308, query preserved)

| Legacy | Canonical | Why |
|---|---|---|
| `/game-servers/` | `/game-server/` | plural guess was a 404 (user-reported confusion) |
| `/game-servers/<id>/` | `/panel/<id>/` | pasted panel deep link |
| `/games-server/` | `/game-server/` | typo alias |
| `/panel/game-servers/<id>/`, `/panel/servers/<id>/` | `/panel/<id>/` | no separate game/VPS panel |
| `/panel/servers/`, `/panel/game-servers/` | `/panel/` | one panel list |
| `/panel/game-servers/demo/` | `/panel/demo/` | one game demo (guard-checked first) |
| `/customer/panel/*`, `/customer/game-servers/*`, `/admin/panel/*` | `/panel/*` | panel is not nested under an area |
| `/sessions/`, `/session/` | `/customer/sessions/` | `/order/` linked `/sessions/` → 404 (broken link, now also fixed at source) |
| `/sessions/<rest>` (non-guest) | `/customer/sessions/<rest>` | shared join links land on join preview |
| `/shop/` `/store/` `/catalog/` `/pricing/` `/bang-gia/` `/cua-hang/` | `/services/` | guessed shop entry points |
| `/customer/<vi-slug>/*` (vi-tien, ten-mien, dich-vu, hoa-don, don-hang, ho-tro, ho-tro-moi, tai-khoan, mua-server, buoi-choi, cong-thuc-egg, vi) | `/customer/<en-slug>/*` | internal VI section names were live duplicate URLs |
| `/admin/<vi-slug>/*` (khach-hang, can-xu-ly, xuat-ban, ra-mat, vi-pham, nhan-su, bao-cao, tu-dong-hoa, cap-nhat, nguon-ovh, nguon-gia, ten-mien-khach, + previously mapped ones) | `/admin/<en-slug>/*` | same duplicate-URL problem; admin fallback redirect now generates EN slugs too |
| `/khach-hang/*`, `/quan-tri/*`, `/dang-nhap` etc. | EN canonical | pre-existing aliases, moved into `routes.ts` unchanged |

Internal links updated to canonical at source: EggRecipes/SessionRental
panel links, `/order/` session links, admin staff fallback. A test scans
every `href` in `src/**` and fails if any targets a legacy alias.

## Kept with clear role (looks overlapping, is not)

| Pair | Roles |
|---|---|
| `/services/` vs `/hosting/` `/vps/` `/game-server/` vs `/games/` | compare-all vs per-kind product vs per-game discovery |
| `/order/` vs `/customer/order/` | signed-out selection/preview vs signed-in checkout; login `next` carries selection |
| `/customer/services/<id>/` vs `/panel/<id>/` | money/lifecycle (renew, upgrade, domains, delete) vs runtime (console, files, power, backups) |
| `/recipes/` vs `/customer/recipes/` | public gallery vs my recipes (same `EggRecipes` component, `mode` prop) |
| `/customer/sessions/` vs `/sessions/guest/<token>/` | owner area vs token guest split-bill (no account) |
| `/panel/demo/` vs `/panel/servers/demo/` | game-panel demo vs VPS-panel demo; both demo-guarded |
| `/customer/domains/` vs service-detail domains tab | all-domains overview vs per-service management (same data, different scope) |
| `/admin/services/` vs `/customer/services/` vs `/panel/` | staff fleet view vs owner billing vs runtime control |
| `/admin/settings/?tab=mail` nav item vs `/admin/settings/` | deep link into a settings tab, not a second page |
| `/admin/pricing-sync/` (OVH pricing) vs `/admin/ovh-source/` | margin/pricing sync vs node provisioning source (OVH worker owns) |
| `/ui-kit/` | component gallery, demo-guarded in prod |
| `GET/POST /api/code/<id>/env`, `/usage` | tested code-hosting API surface; panel UI caller pending (real-logic scope) — not dead, do not delete |
| Admin sections duplicating customer views (orders/invoices/support/account) | staff scope + permissions differ; shared `Workspace` shell, separate components — keep |

## Counts

- Routes audited: 32 page files + 35 API files + 23 admin sections +
  10 customer sections.
- Deleted: 3 stub pages, 9 duplicated nav copies, 1 dead decl/import.
- Merged via redirect map: ~55 legacy prefixes/exact aliases
  (incl. pre-existing VI aliases now centralized).
- Kept-with-role: 13 overlapping pairs documented above.
- New: `src/lib/routes.ts`, `src/lib/routes.test.ts`,
  `src/components/PublicNav.astro`, this doc. No sitemap existed to update.
