# Micahost design system — one standard (2026-12-26)

Grounded in the dominant existing style, not a new identity. Audit of
`src/styles/**` + component `<style>` blocks at `db5c349` found **759 unique
hex colors (2,138 uses)**, two color families (neutral zinc in
`global.css`, blue-slate in panel/workspace/`ui-components.css`), radius
values 5–18px + three pill spellings, and half-pixel type sizes
(10.5/11.5/12.5/13.5px ≈ 172 uses). This doc is the canonical standard;
new UI must use these tokens/patterns instead of inventing values.

## Tokens (defined once in `src/styles/global.css` `:root`)

| Token | Value | Use |
|---|---|---|
| `--bg` | `#050507` | page background |
| `--surface` | `#0c0c10` | cards, header, sidebar |
| `--surface-raised` | `#141419` | inputs, raised/hover surfaces |
| `--surface-hover` | `#1f1f27` | hover on raised |
| `--border` | `rgba(255,255,255,.09)` | default 1px border/divider |
| `--border-strong` | `#3f3f46` | input/control borders (dominant solid) |
| `--ink` | `#f5f5f7` | primary text |
| `--muted` | `#bcbcc4` | secondary text (UX34: ≥8.67:1 on all surfaces) |
| `--dim` | `#a6a6b0` | tertiary text (UX34: ≥6.78:1 incl. on `--surface-hover`) |
| `--brand` / `--brand-hover` | `#ffffff` / `#e4e4e7` | primary button bg |
| `--on-brand` | `#09090b` | text on primary |
| `--accent` | `#38bdf8` | links, highlights, focus (most-used accent) |
| `--accent-soft` | `rgba(56,189,248,.12)` | accent tint backgrounds |
| `--success` | `#34d399` | online/paid/ok |
| `--warning` | `#fbbf24` | pending/warning |
| `--danger` / `--danger-solid` | `#f87171` / `#b53b43` | error text / danger button |
| `--violet` | `#a78bfa` | pay-by-play / RAM accents only |
| `--success-soft` / `--success-border` | `rgba(52,211,153,.14)` / `.4` | success badge/status tint pair (text = `--success`) |
| `--warning-soft` / `--warning-border` | `rgba(251,191,36,.14)` / `.4` | warning tint pair (text = `--warning`) |
| `--danger-soft` / `--danger-border` | `rgba(248,113,113,.14)` / `.4` | danger tint pair (text = `--danger`) |
| `--accent-soft` / `--accent-border` | `rgba(56,189,248,.12)` / `.4` | info tint pair (text = `--accent`) |
| `--violet-soft` / `--violet-border` | `rgba(167,139,250,.14)` / `.4` | violet tint pair (text = `--violet`) |
| `--radius-sm` / `--radius` / `--radius-lg` / `--radius-pill` | `8px` / `12px` / `16px` / `999px` | controls / cards / hero+dialogs / badges+chips only |
| `--shadow-card` | `0 12px 32px rgb(0 0 0 / 45%)` | floating cards/menus |
| `--shadow-pop` | `0 18px 44px rgb(0 0 0 / 55%)` | dropdowns/dialogs |
| `--focus-ring` | `0 0 0 3px rgb(56 189 248 / 70%)` | focus-visible on controls (hunt70: 45% alpha measured ~2.6:1, 70% clears ≥3:1 non-text) |
| `--content` | `1200px` | shop content width |
| `--font-mono` | `ui-monospace, SFMono-Regular, Menlo, Consolas, monospace` | console, addresses, codes |

Rules: no raw hex in new CSS except game/egg identity colors and chart
series (data colors, not chrome). No new CSS custom properties outside
`:root` except component-local layout vars (e.g. `--range-pct`).

## Typography & spacing

- UI font: `'Google Sans Flex Variable', 'Varela Round', system-ui`
  (UX37: body paints Google Sans Flex latin+vietnamese subsets;
  Varela Round is fallback-only and never downloads while Flex
  loads. Rounded look = `'ROND' 100` variation on body — never set
  body font via the `font:` shorthand, it resets variation settings
  to normal and the rounded terminals silently disappear.)
- Scale (px, no half sizes): 10 eyebrow · 11 caption/badge · 12 meta ·
  13 control/body-small (dominant) · 14 body · 15 workspace body ·
  16 lead · 18/20/22 headings · `clamp()` for hero/section titles.
- Weights: 500 nav, 600 headings/emphasis, 700 buttons/labels, 800 eyebrows.
- Spacing: 4px grid; gaps 6/8/10/12/14/16/24 (14px is the canonical
  card gap/padding step, ui-audit3); card padding 18 (compact 13),
  section padding-block 72 desktop. Numbers: `tabular-nums`.

## Component patterns (use `src/components/ui/*` + these classes)

- **Buttons**: `.ui-button` (+ `Button.astro`): min-height 40, padding
  9×16, radius `--radius-sm` (pill is badges/chips only — the old pill
  `.ui-button`/`.header-link` vs 8px `.button`/`.header-login` split is
  retired). Primary = white bg/`--on-brand`; secondary = raised +
  `--border`; danger = `--danger-solid`; ghost/icon = transparent,
  hover `--surface-hover`. Disabled: opacity .48 + not-allowed.
  Shop hero CTAs (`.button`, `.plain-link`) match the same geometry at 44px.
- **Cards**: `--surface`, 1px `--border`, radius `--radius`, padding 18
  (`.mica-ui-card`); hover = border-strong only, no lift except plan cards.
- **Badges/status**: `.mica-ui-badge` pill, 11px/700, dot optional;
  tones neutral/info(accent)/success/warning/danger with tinted bg +
  colored border + light text. Status words come from locales, never raw
  status codes.
- **Tables**: 12–13px, header 11px/700 `--dim`, row divider `--border`,
  hover `rgba(255,255,255,.03)`, numeric right/tabular, skeleton rows
  while loading (`.ui-table-skeleton-*`).
- **Forms/inputs**: min-height 40, radius `--radius-sm`, bg
  `--surface-raised`, border `--border-strong`, focus = accent border +
  `--focus-ring`; label 12px/700, hint/error 12px (`--dim`/`--danger`).
  Custom select = `.mica-dd-*`; checkbox/radio/range styles in global.css.
- **Tabs/filters**: container `--surface` + `--border`, radius 9→sm,
  active = white bg/`--on-brand` (shop) or raised + ink (panel); keep
  `aria-pressed`/`aria-selected` in sync.
- **Empty/loading/error**: `EmptyState` (dashed `--border-strong`,
  radius `--radius`, icon + title + one-line hint + optional action);
  loading = skeleton shimmer (disabled under reduced-motion);
  error = `Notice` danger tone with a human sentence + retry action.
- **Toasts/alerts**: `Notice` (inline) + `Notification` (toast stack,
  `window.micaNotify`) — tinted tone bg,
  1px tone border, radius `--radius-sm`, 13px; never raw error codes.
- **Dialogs/menus**: radius `--radius-lg`/`--radius`, `--shadow-pop`,
  border `--border-strong`.

## Charts

User preference (2026-12-26): sine-like smooth curves over sawtooth
polylines and square/step or bar shapes for time series.

- Time series (revenue/spending, CPU/RAM/network/disk) render as a smooth
  curve with soft area fill under it, via `smoothPath`/`smoothAreaPath`
  in `src/lib/chart.ts` — monotone cubic interpolation (Fritsch–Carlson).
  The curve passes through every data point and never leaves a segment's
  endpoint band: no invented peaks or valleys between samples, zero
  stays zero. Do not hand-roll Catmull-Rom (it overshoots) or `L`-segment
  zigzags in new chart code.
- Alignment: each point is centred in its own equal slot
  (`slotCenters`); point, axis tick, gridline and date label share one x.
  Never spread points edge-to-edge with extra inner padding — that made
  bars look shifted right of their labels (circled 2026-12-26).
- Data points stay visible; every point has a hover/tap/focus tooltip
  with the exact date + value (VI/EN), and the peak/latest values are
  labelled on the chart. Y-axis maximum is a readable round number
  (`niceCeil`).
- Labels: every date while they fit (`showLabel`, ≤15); thin by stride
  beyond that. On phones the chart keeps a minimum width and scrolls
  sideways (starting at the latest day) instead of shrinking labels to
  illegible size.
- Bars stay only where discrete comparison is genuinely clearer than a
  curve: breakdown shares (payment method, product kind, monthly totals)
  as horizontal proportion bars. A day-by-day or sample-by-sample series
  is a curve, not bars.

## Icons

Original hand-drawn `mica-*` SVG only (`src/components/Icon.astro`,
24×24, stroke 2, round caps, `currentColor`). No premium/leaked icon or
CSS sets, no emoji as icons. Sizes: 14 inline-meta, 15–16 controls/nav,
18–20 feature, 48 service badges. Hover micro-interactions already in
global.css; all disabled under `prefers-reduced-motion`.

## Copy tone (VI first, EN parity)

Voice: a real shop writing plainly. Short sentences. Concrete numbers
instead of adjectives. Say what happens, what it costs, and what happens
if it fails. If a claim can't be measured yet (speed, uptime, ping,
DDoS), don't claim it — say what is true now.

Rules:
- No hype words: đỉnh cao, siêu mượt, bùng nổ, đẳng cấp, hoàn hảo,
  tuyệt vời, vượt trội, hàng đầu, số 1, rẻ/nhanh/mạnh nhất, hot,
  xịn, premium, ultimate, seamless, effortless, world-class, amazing.
- No instant promises: tức thì, ngay lập tức, trong vài giây, 1-click,
  một chạm — unless the step literally completes in that click.
  Prefer the mechanism: "hệ thống đối soát khi ngân hàng báo về".
- No fake urgency or activity: nhanh tay, kẻo lỡ, countdown pressure,
  "đăng mỗi ngày", "người đầu tiên". Real deadlines are fine, with the
  exact time and what happens after.
- No exclamation marks in UI copy. No emoji. No cute particles in
  errors/empty states (nhé, thôi, bạn ơi, "bấm hơi nhanh"). Friendly =
  clear + next step, not jokes.
- Buttons say the action, not the excitement: "Đặt gói", "Thanh toán",
  "Tạo buổi" — not "Đặt ngay", "Triển khai ngay", "Pay & Activate Now".
- Empty states: what is empty + the one action that fills it.
  Errors: what failed + whether anything changed (tiền/dữ liệu) +
  next step. Never raw codes, never blame ("quá nhanh" → state the
  limit and wait time).
- Actor is "Micahost" in customer copy, not "hệ thống/admin/đội ngũ".
  Internal names (MicaPanel, quota, slot, waitlist, pay-by-play,
  quản trị tối cao) stay in admin/code.
- EN mirrors VI meaning and plainness; don't add buzzwords in EN
  (ideal, tailored, lightweight, real-time, just) that VI doesn't have.
- All copy in src/lib/locales/*, VI+EN keys together (i18n-scan test
  enforces). Demo/preview data is labelled as such.

Canonical terms:
| VI | EN | Not |
|---|---|---|
| buổi chơi / buổi | play session / session | phiên (login only) |
| chia tiền | split-bill | |
| tự ngủ / đánh thức | auto-sleep / wake | |
| trả theo giờ chơi, trần 30 ngày | pay-by-play, 30-day cap | |
| ví Micahost, số dư ví | Micahost wallet, wallet balance | Ví Số Dư |
| gói | plan | |
| server game; máy chủ (formal) | game server; server | Game Server (prose) |
| panel | panel | MicaPanel, bảng điều khiển |
| sao lưu / bản sao lưu | backup | Backup (prose) |
| tệp | file | File (prose) |
| hóa đơn, hủy | invoice, cancel | hoá đơn, huỷ |
| danh sách chờ, hết chỗ | waitlist, full | quota/slot (customer) |
| chủ buổi, khách mời | host, guest | |

Numbers & prices:
- VI money: 20.000 ₫ · 360 ₫/giờ · 8.000 ₫/buổi 3h. EN: 20,000 ₫.
  Always a space before ₫; no "k" in customer copy.
- VI decimals use comma (99,5% · 0,25 vCPU · 1,5×); EN uses dot.
- Durations: "3h" in compact labels, "3 giờ" in sentences.
  Ranges with en dash: 10–25 giây, 08:30–22:30 (GMT+7).
- Prices in copy must match current pricing config (session from
  8.000 ₫/3h ≤4GB — `docs/pricing.md`); when pricing changes, grep
  locales for the old numbers in the same change.

Error pattern: "[Việc] chưa [xong]. [Tiền/dữ liệu có đổi không].
[Bước tiếp theo]." — e.g. "Chưa tạo được hóa đơn nạp ví. Số tiền bạn
nhập vẫn được giữ nguyên; thử lại sau ít phút."

## Drift found (examples, fixed in loop/design)

- Pill vs 8px buttons: `global.css` `.ui-button`/`.header-link` (9999px)
  vs `.button`/`.header-login`/`.plain-link` (8px) on the same homepage.
- Two grays for everything: `--muted #bcbcc4` vs `#94a3b8/#9aa3b2/#7e8798`
  (workspace/panel), `--ink` vs `#f4f5f7/#eef2f8/#f8fafc`.
- Accent split: `#38bdf8` (56×) vs `#54b2fc` (42×) vs `#7db4f5` (hero)
  vs focus blue `#5b7eff`.
- Card surfaces: `#12151b` (ui-components) vs `--surface #0c0c10` vs
  `#0a0a0a/#000` (game panel) vs `#090c12` (ui-kit).
- Radius soup: 6/7/9/10/11px controls & cards; pills as 99/100/999/9999px.
- Half-pixel type: 12.5px (78×), 11.5px (62×), 13.5px (22×).
- Mono stacks: 6 variants of ui-monospace stacks.
- Hero: SSR status card was replaced by the WebGL globe once it painted,
  leaving a near-empty dark globe ("floating shard"); the product preview
  is the permanent hero visual. Globe removed again 2026-12-29 at user
  direction (no globe.gl dep/backdrop).

## Residual drift (intentional / follow-up)

- Game/egg identity colors and chart series stay as data colors.
- Monaco/console theme colors inside the editor stay editor-local.
- Admin status tint pairs migrated in loop/slop2 (2026-12-26): the old
  dark-text-on-dark pairs (`#15803d`/`#b45309`/`#b91c1c`/`#1d4ed8` text,
  `#16a34a`/`#dc2626`/`#d97706`/`#2563eb`/`#7c3aed` color-mix tints in
  AdminLaunch/AdminPublish, badge hex in ui-components/workspace
  `.ws-status`) now use the soft/border/text token pairs above; admin
  inline `style=` colors became `.u-dim`/`.u-muted`/`.u-danger`/
  `.u-input`/`.u-pre` utilities in global.css. Remaining admin hex is
  only the brand-color config placeholders in AdminUpdates (data).
  Panel/workspace/game-panel one-off clusters migrated in loop/slop3
  (2026-12-26, below).
- Panel/workspace/game-panel/console+editor-adjacent chrome migrated in
  loop/slop3: ~900 one-off hex/rgba in `game-server-panel.css`,
  `server-panel/*`, `workspace/*`, `ui-components.css`, `ui-kit.css`,
  HostingPanel/Workspace/SessionRental/CardTopupPanel and ui
  ConfirmDialog/Notification/ShortcutHelp/SftpAccess/PasswordInput now use
  the tokens/tint pairs above (semantic map by property + hue family;
  blue-slate neutrals → surface/raised/hover/border/muted/dim, status
  hues → soft/border/text pairs). ServerControlPanel docker-shell +
  file-manager inline `style=` colors became `.docker-shell-*`/`.fm-*`
  classes; editor drag-ghost/drop-overlay use accent/warning tokens.
  Forms unified (raised bg + `--border-strong` + accent/`--focus-ring`),
  badges 11px/700 pill tint pairs, file-table header 11px/700 `--dim`,
  radius literals → `--radius-*`, half-pixel sizes → scale, mono stacks
  → `--font-mono`, decorative gradients → flat token surfaces, empty-state
  icon boxes removed (plain `--dim` icon). Contrast fixes (computed,
  WCAG ratio): slate text `#5b6b7f`/`#616979`/`#64748b` on surface
  3.5–4.1:1 → `--dim` 5.20:1 (raised 4.89:1; `--dim` on
  `--surface-hover` is 4.36:1, so hover text uses muted/ink); white on
  start-green `#23a55a` 3.18:1 → `--on-brand` on `--success`; confirm
  primary was white-on-white (`--brand` is white, blue fallback dead)
  → `--on-brand` on `--brand` 19.9:1; status text on soft tints
  5.9–9.1:1. Remaining hex in scope is intentional data/theme only:
  console/ANSI/log + Monaco/editor surfaces, chart series (CPU/RAM/net/
  disk, tx blue), file-type/folder icon identity, print invoice sheet,
  mask gradients, QR white, black shadow/scrim rgba, white-alpha
  table-row hover, and the standalone invalid-panel page (canonical
  hex values, no token sheet).

- ui-audit3 fix round (loop/uifix3, 2026-12-26): one `PublicHeader`
  (brand + `PublicNav` link set + lang toggle + bordered sign-in/white
  sign-up) for home and every public page — no hand-rolled headers.
  Admin-infra/EggRecipes/order/OrderFlowDiagram/AuthForm palettes moved
  to the tint pairs (infra primary was 2.53:1, now white/on-brand
  19.9:1). `--brand-muted` alias deleted; `--ink-soft`/`--border-strong`
  revalued to neutral zinc. Undefined `--surface-2`/`--panel`/`--text`
  fixed. Disabled opacity is `.48` everywhere; focus is accent border +
  `--focus-ring` everywhere; radio/checkbox checked is white/on-brand
  like primary buttons. Radius: no 5px tier exists in code (audit count
  did not reproduce); 4px remains for micro chips/code, pill is
  `--radius-pill` only. `zy-*` classes renamed `gp-*`. `/ui-kit/` is
  admin-only + noindex; Card/DangerCard/DataTable/Dialog/FlowHint/Toast
  deleted (Button/Skeleton/TerminalDemo/BrandLoader stay — real
  surfaces use them). `minimal-polish.css` merged into
  `workspace/mobile.css`. Remaining literal shadows are scrims, inset
  rings and status-dot halos (data/effect, not card elevation);
  remaining hex is the intentional data set above plus standalone
  pages (invalid panel, PayPal capture) that cannot load the token
  sheet. Button/badge/card class families remain per-surface
  (geometry/tones converged; renaming 35 families is churn without
  visual change — revisit only when a surface is rewritten).

## Design method — combined skills (design1, 2026-12-28)

Six design skills adapted (text only, attribution + license in each
folder) into `~/workspace/custom-skills/`, alongside the existing
`adhd` (MIT) and `unslop` (CC BY 4.0): `animate` + `emilkowalski-skills`
(Emil Kowalski, MIT — upstream `animate` merged into `emil-design-eng`),
`frontend-design` (Anthropic, Apache-2.0), `taste-skill` (Leonxlnx
2.6, MIT; scripts/hook not installed), `impeccable` (Paul Bakaus
4.13.21, Apache-2.0; engine/detector not installed),
`web-design-guidelines` (Vercel 1.1.0, MIT per repo README).

How they combine on a micahost UI round:

1. **Direction** (`frontend-design` + `taste-skill`): ground in the
   subject (game/code hosting, panel is the hero visual), one
   memorable element, rest quiet; anti-default checklist (eyebrow
   chrome, accent-word headline, SaaS-card kit, `→` everywhere) is a
   review lens, not a redesign order — incumbent identity is pinned
   by the brief. Taste's section quotas/scripts yield to freeze/IA.
2. **Mode** (`impeccable`): Persuade = landing/pricing (bold, demo),
   Operate = panel/account/invoice (scanability, restraint),
   Read = legal/FAQ (comprehension, 15px/1.75, ≤72ch). Commands:
   `critique` heuristic review, `audit` technical scored checks,
   `polish` final pass; verification is bounded — screenshots at
   shipped sizes, state what stayed untested.
3. **Code review** (`web-design-guidelines`): terse `file:line`
   findings against the 100+ rules (a11y, focus, forms, typography
   `tabular-nums`/`text-wrap: balance`, touch, CLS, copy).
4. **Motion** (`animate`): frequency gate → purpose → cheapest tool
   → `transform`/`opacity` → `--ease-out`/`--ease-in-out` tokens,
   UI <300ms, never slow-start easing, interruption/exit symmetry,
   reduced-motion + `(hover: hover) and (pointer: fine)` gating ship
   with the animation. Library motion (anime.js) only at the
   rare/explanation tier (landing hero price-facts stagger), lazy-loaded,
   static visible content without it / under reduced-motion.
5. **Copy** (`unslop` + frontend-design writing): plain VI+EN, active
   voice, CTA says what happens, errors give the fix, no cringe.
6. **Divergence** (`adhd`): only for open-ended, high-stakes,
   open-phrased design questions — never for canonical fixes.

Conflict order (who wins): user brief/identity > feature freeze +
truth-in-copy > accessibility/readability floors (contrast, target
size, reduced motion) > `animate` gate (can veto motion outright) >
impeccable mode restraint (Operate/Read beat Persuade boldness) >
web-guidelines details > taste/frontend-design direction > adhd
divergence. Guard tests: `src/lib/design-motion.test.ts`.


## Color1 (2026-12-29, user: monotonous, then AI-like)

White/sky identity from the user's reference image (2026-12-29):
white surfaces, airy sky-blue wash, no decorative circles or
sparkles in the hero (user removed 2026-12-29). Dark navy ink
(`--ink #0b2545`) on white, one brand blue (`--brand/--accent
#0284c7`, solid, white text), quiet chrome, one memorable element
per screen (landing hero is typographic since 2026-12-29:
headline plus plain price facts, no console demo and no
receipt/board visual, both removed at user request). Console/log material stays deep navy in the panel. Category hues are information, not decoration:
game = sky, code = violet, session/split = coral, hosting = mint,
status = success/warning/danger pairs. Plain `.button` always has
a real surface + ink (never UA grey); primary = solid brand;
ghost = sign-out/tertiary. Readability tokens unchanged.

## Color2 (2026-12-29, user: white too bright, hides content)

Keep the white/sky direction, remove the glare: blue-grey page
(`--bg #dde8f1`), off-white cards (`--surface #f3f7fa`, never pure
white), deeper hero wash (`#bfd9ee` -> `--bg`), darker ink/muted/dim
(`#071c33` / `#1a3a5c` / `#24486b`), stronger borders
(`rgba(11,60,110,.34)`, `--border-strong #5f93ba`), deeper brand
(`#075985`). Header is blue-grey `--header-surface #b9d0e4`
(nav refine 2026-12-29 — darker than `--bg`, `--header-border #3f759f`,
nav links are 40px pills with soft hover and inset-ring active state,
actions split by a hairline divider, mobile rows 48px with the open
menu button in brand) so logo/nav read clearly without glare; hero has no circle/sparkle decoration. Pure white is reserved for text on brand and
QR codes.


## Color3 (2026-12-29, user: background too blue)

Desaturate the canvas toward neutral grey/off-white: `--bg #e0e3e6`,
`--surface #f2f3f4`, `--surface-raised #e7eaec`, header
`--header-surface #ccd4da` with `--header-border #687b89`, neutral
borders/shadows, hero sky wash halved. Sky blue remains only where it
means something: primary buttons, nav active state, links, focus and
status/category accents — not the page background. Not brighter:
canvas stays mid-light grey so content keeps contrast. Hero top
darkened 2026-12-29 (user: hero area too white): wash runs
`#c2ccd3` -> `#d2d8dc` -> `--bg`, sky radials deepened/halved, so
the hero sits at/below canvas tone instead of glaring above it.

## Dark everywhere (2026-12-29, user: "quay ve nen den het di")

Whole site — landing, panel, admin, customer, auth: black canvas
`--bg #0a0b0d`, cards `--surface #141619`, raised `#1b1e22`, nav
`--header-surface #0d0e10`, ink `#f2f4f6` (17.9:1), muted `#b8bfc8`
(10.6:1), accent sky `#7dd3fc` (11.8:1), primary `--brand #0369a1`
with white text (5.9:1). Tokens live in `:root`, `color-scheme: dark`.
Pure white stays only for QR codes and print. Typographic hero stays —
no receipt, console, globe, sparkles or circles.
