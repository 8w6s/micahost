# Security audit 2026-12-29 (deep, local only)

Attacked locally in five directions: auth/IDOR/OTP/CSRF, payments/wallet/coupons,
panel/files/console/XSS, SSRF/injection/secrets/rate-limit/headers,
provisioning/eggs/micasnap/agent. No external targets.

## Broken and patched
- Bit-6 staff could repoint SMTP and intercept OTP/reset mail -> full-admin only;
  stored SMTP password no longer carries to a changed endpoint.
- Limited staff could plant SSH key / cloud-init password on customer VPS
  (panel + admin services/infra) -> owner-or-full-admin / full-admin for
  credential fields; audit attribution uses the real actor.
- FIFO in server dir hung the whole node agent -> O_NONBLOCK + fstat checks;
  chmod symlink-swap TOCTOU -> fd-based fchmod.
- Docker-direct guard/operation TOCTOU -> single-exec guard scripts, staged writes.
- OAuth/payment rate limits collapsed to one global bucket behind Caddy ->
  shared resolveClientIp. Session/telemetry/Turnstile IP likewise.
- NOWPayments/card webhooks ignored disable/kill-switch; cleared gateway
  credentials resurrected from env -> gated + null sentinel. SePay token
  clearable; rotation re-snapshots unpaid invoices; session/guest QR uses
  invoice snapshot.
- Micasnap redaction bypasses (YAML block scalar, XML element, JSON next-line,
  php/lua/js/ts/env) -> state-machine redaction. Snap file-under-file order
  conflict rejected in all validators. Trust-bearing files warned on import.
- Image-pinning registry SSRF via auth realm -> public-DNS validation,
  redirect:error, body caps. Infra endpoint metadata/link-local variants rejected.
- Logger webhook/DSN scrubbing; baseline security headers on every response;
  DirectAdmin redirect:error + body cap.
- Disk quota on bind mount was not enforced -> agent sampler stops over-quota
  containers, honest diskQuotaEnforced. Youki bridge port isolation +
  bridge-family nft drop + seccomp; host-network refused for sold services.
- OVH/bootstrap private-egress firewall persisted via systemd oneshot.
- Recipe/snap startup variable delimiter injection (ARK `?ServerAdminPassword=`)
  -> charset validation. Heredoc placeholders rejected.
- Egress counter-reset evasion -> sample-on-exit + minimum charge.
- Agent env/port denylists (LD_PRELOAD, NODE_OPTIONS, reserved ports).
- OTP guessing budget now cumulative per account per hour across challenges.

## Checked clean (no exploit found)
SQL injection, XSS sinks, CSRF/Origin, session fixation/revocation, password
reset, OAuth state, customer IDOR, wallet double-spend race, coupon race,
webhook idempotency duplicate/concurrent, file traversal/symlink (agent),
upload validation, console command injection, VNC tokens, backup download IDOR,
micasnap traversal/zip-bomb caps, egg import privileged/mount injection,
command injection, CORS/open redirect, secret leakage in public catalog.

## Rounds 2-8 (patched after this audit, summary)
Auth/OTP/session binding, admin/support permissions, DB/deploy,
frontend, domain/eggs/startup/modpack/world, billing lifecycle,
multi-tenancy/team/sharing, observability/telemetry/analytics/SEO/i18n,
race/concurrency/idempotency, time/money/pagination,
dependencies/supply-chain/scripts, privacy/retention/export,
files/archives/media, and regression/CI hardening. Each round landed
with its own `server/sec-*.test.ts` guard tests; commit messages carry
the per-round detail.

## Final residual audit (2026-12-30)
Re-ranked the residuals below by tenant-triggerability. Highest was
the docker archive-read race: a confined tenant controls swap timing
and could loop a symlink swap against editor reads to land in the
guard-to-daemon round-trip gap and read outside the confine root
(image files, `/proc/<pid>/environ`). Patched: confined
`readDockerFile` never uses the archive API; it runs one fd-pinned
exec (component guard + open once + `/proc/self/fd/3` target verified
under the root + base64 exact bytes, so the editor version hash is
over exact bytes on every path). Missing readlink//proc fails closed
(502), never falls back to the archive. Unconfined own-container
reads (no boundary to escape) keep the archive API so shell-less
images still open. Guard tests: `server/sec-final-residual.test.ts`
(swap-after-open, fd-escape, unverifiable-fd, cap/missing/symlink,
unconfined archive preserved).

## Round 9 (patched, summary)
Accessibility/mobile UX: auth bfcache dead-submit + revealed-password
re-hide, admin OTP paste-strip/submit-lock/error association, guest QR
countdown live-region (announce state changes only), custom-select
reposition on resize/scroll, iOS focus-zoom floor, forced-colors
focus outline, clipboard fallback that no longer claims copied on
failure, table/progressbar/slider semantics, 44px toast target.
Performance/DoS: in-flight joins for modpack metadata, OVH live
catalog, stock-watch and agent stats/logs (stampede); backup tick
3N queries folded into one scan; waitlist positions, quota,
allocation and analytics aggregation in SQL; bounded rental sweep,
wake sync, op-progress/throttle/image-token memory; cached bank
list, settings readers select only consumed keys; analytics/
allocation indexes. Guard tests: `server/sec-round9-perf.test.ts`.

## Final summary (round 10, 2026-12-30)
Rounds 1-9 plus the final residual audit are all merged to `main`.
CI on `main` verified green (run 52602340070, head `eb7b588`:
typecheck, full test suite, dependency audit, Astro build). No CI
failure to fix. Stale merged branches/worktrees cleaned; unmerged
`loop/*` branches and worktrees with untracked screenshots kept.
Open Dependabot PRs (#26 checkout 7, #29 @types/bun, #30
typescript 7 — its CI fails) left for a separate decision, not
merged into this round. Remaining exposure is exactly the ranked
residuals below; items 1, 2 and 4 need node/registry work, not
panel patches.

## Round 11 crypto (patched, summary)
Rotation sweep now covers `service_generated_secrets` (dropping
PREVIOUS after a "successful" rotation bricked stored RCON/admin
passwords) and legacy-plaintext `paypal_settings_previous.client_secret`;
OTP HMAC fallback key encrypted at rest (`{secret: enc:v1:…}`, legacy
bare-hex migrated preserving the value, sweep wraps bare rows too);
wake-link secret floor 16→32 chars at runtime and in env validation;
email-change invite rotation uses the full 31-char invite alphabet
instead of 8 hex chars (32 bits). Guard tests:
`server/sec-round11-crypto.test.ts`.

## Round 11 error handling (patched, summary)
Corrupt stored config no longer resurrects replaced env/default
config: present-but-corrupt or undecryptable `sepay_settings`,
`paypal_settings`, `crypto_settings`, `fx_rates` (payments sentinel,
incl. shop checkout/invoice snapshot), `smtp_config`, `ovhcloud_settings`,
`proxmox_api_config` all read as disabled/blank instead of
"not configured"; corrupt `pricing_config_v1` keeps default prices
but promo/top-up-bonus fail closed. Missing rows keep env/default
behavior; explicit clear still reverts to env.
Poison-row/phase isolation: rental sweep per-item + per-phase
(one trigger-poisoned session no longer head-of-line blocks refunds/
stops/retention; stale-payment cancel+expire atomic), billing
scheduler phases, rental share-sync vs session sweep, subdomain
holds/orphan/sync tick (claim-release failure no longer masks sync).
External-success-then-record-failure: schedule action marked sent
before event insert so a record failure cannot re-fire power/
snapshot/backup; per-group isolation.
Fail-closed guards: restore-lock and IP-cleanup quarantine on DB
error (missing table only = open), code-egress hold once code
service confirmed, VNC recheck budget (3 consecutive DB failures
close the bridge instead of fail-open until max age).
Inconsistent state: corrupt idempotency result replays generic
success/failure instead of 500-poisoning the key or re-running;
unserializable settle result stores a marker instead of leaving a
pending claim that lease-expiry re-executes; micasnap rollback
addon/env rows and variable apply are transactional and rollback
bookkeeping failure is reported, not claimed clean; pay-by-play
conversion enables auto-sleep in the same claim transaction.
Guard tests: `server/sec-round11-errors.test.ts` (13 tests).

## Residuals (known, documented, ranked)
1. Disk sampler is reactive (<=60s); hard quota needs xfs project
   quotas. A tenant can fill node disk inside one sampler interval;
   the sampler then stops the container. Needs node filesystem work,
   not a panel patch.
2. Image-pinning DNS-rebinding TOCTOU (validate then fetch
   re-resolves; validated hosts are also cached for the client
   lifetime). Exploitation needs DNS control of an allowlisted
   registry (docker.io/ghcr.io or operator-added) or its token realm,
   which is why it ranks below the tenant-triggerable items. Fix is
   the egg-recipes DNS-pinned HTTPS pattern applied to
   `RegistryClient`, preserving the proxy-env path.
3. Seccomp is denylist, not allowlist (Wine/Java compat).
4. Bridge isolation parsing should be confirmed on first real root
   node; failure mode is fail-closed.
5. Confined docker file ops still fold guard+operation into one exec
   script (microsecond in-script swap window; POSIX sh has no
   openat), and a FIFO swap between the read script's `-f` check and
   its open can block that exec until timeout. Neither redirects a
   read/write outside the root after the fd verification above.
