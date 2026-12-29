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

## Residuals (known, documented)
- Disk sampler is reactive (<=60s); hard quota needs xfs project quotas.
- Image-pinning DNS-rebinding TOCTOU (validate then fetch re-resolves).
- Docker archive-read daemon resolution race (one round trip).
- Seccomp is denylist, not allowlist (Wine/Java compat).
- Bridge isolation parsing should be confirmed on first real root node;
  failure mode is fail-closed.
