# Real-logic audit — mock/demo/placeholder/fake-success sweep (2026-12-26)

Workstream 2 of the autonomous dev loop, base `98af4a8`. Method: grep
`mock|demo|placeholder|fake|simulated|sample|TODO|FIXME|stub|coming soon`
across `server/ src/ agent/` (327 .ts/.astro files), then read every
non-test hit in context, plus targeted fake-success hunts (success toast
without fetch, `href="#"`, `ok:true` without work, hardcoded stats,
unconfigured-integration claims, fallback data presented as live).

## Inventory counts (non-test / total incl. tests)

| term | non-test | total | note |
|---|---:|---:|---|
| demo | 610 | 659 | mostly legacy-demo fencing in `server/shop.ts` + preview panels + locale copy |
| mock | 102 | 246 | card + OVH providers, waitlist channel, test seams |
| placeholder | ~260 | 501 | 234 are HTML `placeholder=` attrs; rest SQL `?` placeholders, egg `{{VAR}}`, console empty-state class |
| fake | 3 | 87 | env-validation warnings (PayPal sandbox), wake-proxy comment |
| simulated | 2 | 2 | SePay test-webhook warning text |
| stub | 1 | 1 | comment about the removed synthesized egg stub |
| coming soon | 2 | 2 | `priceSoon`/`eggSoon` locale labels (VI: "Sắp mở bán") |
| TODO | 1 | 1 | inside OVH bootstrap script template (operator copies agent file) |
| FIXME | 0 | 0 | |

Headline: six bughunt rounds already fenced most of this. No customer or
admin surface was found showing a fake success state for money, auth,
provisioning or backups. What remained was one production mock gate
(OVH), a few dishonest/stale labels, one fake contact email, and dead
demo code. Details below; verdicts: **wire** (connect to real logic),
**gate** (block/label when unconfigured), **label** (copy fix only),
**remove**, **ok** (already honest — recorded so it is not re-hunted).

## Findings implemented in this round

| # | Path / surface | Before | Verdict |
|---|---|---|---|
| R1 | `src/pages/admin/[...section].astro` OVH provisioning + `src/components/AdminOvhSource.astro` | No OVH API keys → clicking "create mock" in **production** silently created a mock provisioning + disabled infra node. Button/note were labeled, but there was no operator flag: any full admin could mint mock infra on the live host, and "advance" kept running the mock. | **gate**: production requires explicit `MICAHOST_OVH_MOCK=1`; env-validation warns loudly when it is on in prod; admin source page shows a warning banner in mock mode and disables the create button in prod without the flag with an honest "chưa cấu hình/chưa mở" note. Helper `ovhMockAllowed()` in `server/demo-guard.ts` + tests. |
| R2 | `src/components/AdminCardTopups.astro` | Mock card provider only appeared as small header text (`provider: mock`); no warning banner, unlike the customer panel (`CardTopupPanel` mock note) and launch-readiness blocker. Settings mode=mock in prod (provider resolves null) showed just `none`. | **label**: warning banner when provider is mock; honest note when settings say mock but production blocks it. (Gate already existed: prod boot refuses `MICAHOST_CARD_MOCK`, settings-only mock resolves to null in prod — stricter than flag+banner, kept.) |
| R3 | `src/pages/contact/index.astro` | Unconfigured `MICAHOST_EMAIL_FROM` fell back to presenting `support@micahost.local` as the support email — a fake address customers would mail into the void. | **gate/label**: no fake fallback; bullet reads "chưa cấu hình — gửi ticket trong Khu vực khách hàng" (VI/EN) until a real From is configured. |
| R4 | `src/components/AdminSecuritySettings.astro` | Copy said login OTP "will be skipped until SMTP is ready". Real behavior (auth action) fails closed: login is **blocked** with `otp-unavailable` when OTP is on and SMTP is not ready. Admin could enable OTP believing it degrades gracefully and lock everyone out. | **label**: copy now states login is blocked until SMTP works; turn OTP off or configure SMTP. |
| R5 | `src/components/AdminPublish.astro` waitlist | Entries held with `notify_channel='mock'`/`'pending'` rendered "Đã báo (mock) · giữ tới …" — claims notified when no email was sent. | **label**: email channel keeps "Đã báo (email)"; mock/pending renders "Giữ slot · chưa gửi email (mock/pending) · giữ tới …". |
| R6 | `src/lib/test-mode.ts` | `isTestMode()` dead code (zero imports in server/src/agent/scripts); its docblock promised TEST_MODE "auto-loads demo preview components and sample data" — a trap for future wiring. Env-validation already refuses TEST_MODE/MICAHOST_DEMO_MODE in prod. | **remove** file. Demo previews stay behind `server/demo-guard.ts`. |
| R7 | `src/components/AdminCommerce.astro` OVH margin KPI | SGD cost used a hardcoded 19,000 ₫/SGD fallback when no rate was configured, presenting a margin computed from an invented rate. Profit calculator prefills 25,500/27,500 with no "assumption" label. | **gate/label**: SGD rate comes only from configured FX/OVH settings (0 → KPI hidden, like USD/EUR already); calculator rates labeled as editable assumptions. |
| R8 | `src/pages/index.astro` hero copy | Hero description claimed "instant VietQR or Crypto checkout" unconditionally, even with no payment method configured / checkout paused. | **wire**: claim is built from `getPaymentAvailability()` + `isCheckoutAvailable()`; when nothing is open it says payment methods open at checkout / are being set up, matching the existing preview notice. |

## Already honest — verified, no change (ok)

- **Legacy demo records** (`server/shop.ts`, `shop/orders.ts`,
  `shop/wallet.ts`, `shop/sleep.ts`, `shop/analytics.ts`): demo
  product/invoices/services are read-only, excluded from catalog,
  analytics, auto-renew, refunds, payment settlement (`DEMO-` refs
  rejected); admin/customer UI badges them (`demoRecordBadge`,
  `demoNotice`). Launch readiness counts demo accounts/products as
  blockers.
- **Demo preview panels** (`/panel/demo`, `/panel/servers/demo`,
  `/panel/game-servers/demo`, `/ui-kit`): `server/demo-guard.ts` +
  middleware 404 them in production for everyone except full admin.
  Sample files/backups/console (`game-file-preview.ts`,
  `GameServerPanel` sample backups, `TerminalDemo`, `ui-client`
  terminal replies) render only under `preview`, actions disabled.
- **Card mock provider** (`server/card-topup.ts`): prod boot refuses
  `MICAHOST_CARD_MOCK`; DB-settings mock alone resolves null in prod;
  customer panel shows mock warning; launch readiness blocks.
- **SePay test webhook / PayPal sandbox**: env-validation refuses both
  in production (simulated/fake money cannot settle real invoices).
- **Waitlist notify** (`server/publish.ts`): pure mock/off mode does
  not hold real slots; auto mode with SMTP down records channel
  `mock` (now labeled honestly per R5) and the customer sees the
  in-account slot banner on the order page.
- **Payments availability** (`payment-availability.ts`,
  `PaymentMethodStrip`): VietQR card only with SePay auto-verify
  (desc claims auto-confirm), crypto/PayPal only when ready incl.
  configured FX rates (defaults are 0 = unconfigured, never invented
  rates). Manual-bank VietQR is under-claimed on marketing pages —
  see notes for checkout worker.
- **OAuth buttons** (`AuthForm`): rendered only for configured
  providers. **Forgot password**: "sent" state gated on
  `emailDeliveryReady()`. **OTP**: fails closed (R4 was copy only).
- **Email sending** (`notifications.ts`): unconfigured SMTP returns
  `ok:false` + logs `failed`; test-mail/verify report real results.
- **Status page**: derived from catalog/checkout/Proxmox/node state,
  no hardcoded uptime. **Homepage/services**: plan counts/prices from
  orderable catalog; empty/paused states labeled "Chưa mở bán".
- **Games/code pages**: unorderable items labeled "Sắp mở bán";
  draft prices labeled "dự kiến/draft"; deploy links only for
  published eggs/plans.
- **Seed data**: catalog/game/code seeds are `enabled=0, is_template=1`
  drafts with suggested prices; promo coupons are real, admin-editable,
  `INSERT OR IGNORE` (never re-enabled over admin edits).
- **Backups**: offsite `none` when no hook configured (badge hidden,
  never claimed); sample rows preview-only. **Egress/code-abuse**:
  sampler/agent counters, zeroed period before first sample is labeled
  by source. **Sleep/wake**: wake link null when secret unconfigured;
  blocked reasons explicit. **Sessions/split-bill**: refunds/holds are
  real ledger writes; guest QR invoice link is set from the API result
  (the lone `href="#"` is replaced before use).
- **Recipes**: publish/like/artifact fetch go through real APIs with
  error surfacing; artifact URL failures say "chưa trừ tiền".
- **Updates**: signed packages, real apply/rollback journal.
  **Telemetry**: real DB insert. **Health**: real checks, public view
  coarse. **Webhook `ok:true, ignored:…`**: correct ack semantics,
  reconciliation holds recorded — not fake success.
- **OVH curated catalog**: source labeled live/cache/curated in admin
  (`AdminOvhPricing`), unverified plans badged. **FX defaults**: 0.
- **Egg placeholder admin passwords**: admin-only ports (RCON/txAdmin/…)
  are never published (`server/mica-agent.ts`).

## Notes for parallel workers (not edited here)

- **Checkout worker**: order-page waitlist `notifyNote` ("Micahost sẽ
  báo và giữ slot") overpromises when waitlist notify mode is
  mock/off or SMTP is down — no hold/notification happens then. Gate
  the copy on `getPublishConfig().waitlistNotifyMode` +
  `emailDeliveryReady()`, or show "thông báo tự động chưa mở".
  Also `PaymentMethodStrip` hides manual-bank VietQR (under-claim);
  if shown, its desc must not claim auto-confirm.
- **OVH provisioning worker**: bootstrap script template still contains
  `# TODO: copy agent/agent.ts …` (`server/ovh/provisioning.ts:199`) —
  a real provisioning run would register a node whose agent was never
  installed; health check should fail it, but the template should ship
  the agent or fail loudly. R1 gates mock creation at the admin
  handler only; `runProvisioning` itself still accepts a mock client
  from any caller.
- **Design/hero worker**: hero fallback card shows fabricated live-ish
  stats (12/40 players, TPS 20.0, "Online", backup-saved log) —
  `aria-hidden` illustration, but visually indistinguishable from a
  live server. Consider an "minh họa/illustration" cue. Hero title
  "triển khai trong vài phút / deployed in minutes" also claims instant
  provisioning even when checkout is paused or provisioning is manual.
- **Subdomain worker**: `serviceHostname()` defaults to
  `micahost.local` — ensure customer-facing hostnames never render the
  `.local` fallback as a connect address when no domain is configured.
- **Owner decision**: contact page "phản hồi mục tiêu dưới 30 phút"
  and legal refund promises are policy claims, not code — keep only
  if operations can honor them.

## Remaining placeholders and why

- HTML `placeholder=` attributes (234): input hints, not data.
- Demo preview surfaces: kept for dev/screenshots, 404 in prod except
  full admin (demo guard). Sample file/backup/terminal content lives
  only there.
- Mock card/OVH providers: kept for dev/test; card impossible in prod,
  OVH mock now needs `MICAHOST_OVH_MOCK=1` in prod + banners.
- Curated OVH catalog + suggested draft prices: labeled curated/draft;
  admin publishes real prices before anything is orderable.
- Calculator assumption rates (AdminCommerce): editable inputs, now
  labeled as assumptions; they never write prices by themselves.
