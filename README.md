# Micahost

Micahost is a game-server-first storefront and custom control panel built with **Astro SSR**, **Elysia**, **Bun**, and **SQLite (WAL)**. Astro serves the storefront, customer workspace, and admin panel; Elysia serves the health check, public catalog API, and background schedulers on port `3001`. Both services share the same SQLite database.

Game servers run on Micahost's own Docker-core panel: the **Mica Agent** daemon on each node (`agent/`) executes **Mica Egg** recipes (`docs/mica-egg.md`, samples in `eggs/`). There is no Pterodactyl panel dependency — only egg import/export compatibility with the PTDL_v2 format. VPS and infrastructure management code still exists but stays hidden unless explicitly enabled with `MICAHOST_ENABLE_VPS=1` / `MICAHOST_ENABLE_INFRA=1` (see `src/lib/features.ts`).

All routes use English slugs such as `/services/`, `/login/`, `/customer/`, and `/admin/`. Legacy Vietnamese paths automatically redirect to the canonical URLs.

## Local Development

Requires [Bun](https://bun.sh/) and a Node.js version supported by Astro.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run dev
```

`bun run dev` starts Astro and Elysia in parallel:
- Web UI: `http://127.0.0.1:4328/`
- API: `http://127.0.0.1:3001/`

You can also run them separately with `bun run dev:web` or `bun run dev:api`.

Copy `.env.example` to `.env` and fill in only real values for the integrations you use. Do not keep example origins or placeholder secrets in production.

```sh
bun run build
bun run check:api
bun test
```

## Database & Backups

Accounts, sessions, orders, invoices, payments, and services are stored in `data/micahost.sqlite` (override with `MICAHOST_DB`). SQLite runs in WAL mode while the server is active, so avoid copying the `.sqlite` file directly during runtime. Use the backup command to create a consistent snapshot:

```powershell
$stamp = Get-Date -Format yyyyMMdd-HHmmss
bun run db:backup -- ".\backups\micahost-$stamp.sqlite"
```

The command creates the target directory if needed, refuses to overwrite existing files, and verifies snapshot integrity. Restore with `bun run db:restore -- <backup.sqlite> [--force] [--verify-only]` (stop the services first; `--force` keeps a pre-restore snapshot).

## Creating an Admin Account

```sh
MICAHOST_ADMIN_PASSWORD='a-long-secure-password' bun run admin:create admin@example.com
```

On PowerShell, set `$env:MICAHOST_ADMIN_PASSWORD` before running the command. Make sure `MICAHOST_DB` matches the database used by the server.

## Production

After running `bun run build`, start both services with `bun run start` on a persistent Bun host. Elysia handles renewal invoicing, overdue invoice cleanup, health checks, and the catalog API. The noVNC WebSocket bridge (`/ws/vnc`) is only relevant when the VPS family is enabled (`MICAHOST_ENABLE_VPS=1`).

- Default API bind address: `127.0.0.1:3001` (override with `MICAHOST_API_HOST` and `MICAHOST_API_PORT`, e.g., `0.0.0.0` inside containers).
- Behind an HTTPS reverse proxy, set `MICAHOST_ORIGIN` to the exact public origin (no trailing slash) to enable `Secure` cookies and strict `Origin` checks.
- Set `MICAHOST_TRUST_CLOUDFLARE=1` **only** when all public traffic goes exclusively through Cloudflare.
- Deployment templates for Oracle Cloud (Caddy, systemd, automated backups, rollback) are available in `deploy/oracle/`.
- Full production runbook (env checklist, OVH node bootstrap, firewall, backup/restore, monitoring, incidents): `docs/deploy.md`. Validate config with `bun run env:check` (production boot fails fast on invalid env) and verify a deploy with `bun run smoke -- https://micahost.space`.

## Catalog & Billing Flow

- Seeded catalog rows stay unpublished drafts with no locations assigned: web/VPS templates have no price, game/code drafts carry suggested prices from the approved ladder (`docs/pricing.md`). Review prices, locations and stock in **Admin → Publish & quota** (and the catalog editor) before publishing any plan.
- New invoices snapshot payment instructions at creation time so changing bank settings later does not affect existing invoices.
- **VietQR (offline)**: Providing a 6-digit bank BIN renders an offline VietQR code with the exact amount and transfer memo—no external API key required.
- **SePay (automated VietQR)**: Configure `SEPAY_BANK_CODE`, `SEPAY_ACCOUNT_NUMBER`, `SEPAY_ACCOUNT_NAME`, `SEPAY_WEBHOOK_TOKEN`, and `SEPAY_MEMO_PREFIX` in `.env` (or in **Admin → Settings**), then point your SePay webhook to `https://<domain>/api/payments/sepay/webhook` with header `Authorization: Apikey <SEPAY_WEBHOOK_TOKEN>`.
- **Renewal & lifecycle**: Active services can generate renewal invoices 7 days before expiry (1, 3, 6, or 12 calendar months). Overdue invoices without pending payment verification close automatically after 3 days.
- **Transactional email & password reset**: Optional SMTP (`MICAHOST_SMTP_URL` and `MICAHOST_EMAIL_FROM`). Orders still work without SMTP; password reset links (`/forgot-password/`) require SMTP, expire after 30 minutes, are single-use, and revoke existing sessions.

## Integrations

| Integration | Configuration | Status in Micahost |
| --- | --- | --- |
| **Mica Agent + Mica Egg (Game Servers)** | Per-node bearer token (≥32 chars) configured in Admin; eggs in `eggs/` | Custom Docker-core panel: container lifecycle, console/logs, stats, and file API on each node over HTTPS + token; Docker itself is only reachable via the node's unix socket. Egg recipes round-trip with Pterodactyl PTDL_v2 import/export (`docs/mica-egg.md`). See `agent/README.md`. |
| **OVHcloud dedicated source (behind flags)** | `MICAHOST_ENABLE_INFRA=1`, `MICAHOST_OVH_APP_KEY/APP_SECRET/CONSUMER_KEY` (empty = mock), `MICAHOST_OVH_ALLOW_ORDER=0` | KS-GAME/RISE-GAME-1 Singapore node provisioning adapter (SYS-GAME has no Singapore variant in the SG catalog — see `docs/ovh-source.md`) + margin calculator in Admin → OVH source; real ordering hard-locked by default. See `docs/ovh-source.md`. |
| **Proxmox VE (VPS, behind flags)** | `MICAHOST_ENABLE_VPS=1`, `MICAHOST_ENABLE_INFRA=1`, `MICAHOST_PROXMOX_URL`, `MICAHOST_PROXMOX_TOKEN_ID`, `MICAHOST_PROXMOX_TOKEN_SECRET` | Hidden by default. When enabled: template cloning, Cloud-Init, task tracking, power controls, RRD stats, snapshots, backups, schedules, `onboot`, and WebSocket **noVNC** bridge (`/ws/vnc`). |
| **DirectAdmin (Shared Hosting)** | `MICAHOST_DIRECTADMIN_URL`, `MICAHOST_DIRECTADMIN_USERNAME`, `MICAHOST_DIRECTADMIN_LOGIN_KEY` | Backend support for automated account creation using a restricted Login Key. Not the current product focus (game servers first). |
| **Automated Payments** | SePay webhook token; NOWPayments API key & IPN secret; PayPal client ID, secret & webhook ID | Webhooks verify signatures, amounts, and currencies before settling invoices. Manual bank transfer and direct crypto wallets require admin confirmation. |
| **SMTP Email** | `MICAHOST_SMTP_URL`, `MICAHOST_EMAIL_FROM` | Optional transactional notifications and password reset links. |

## License

Micahost is open-source software licensed under the [MIT License](LICENSE).
