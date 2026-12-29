# Triển khai & vận hành Micahost (panel host + 1 node OVH)

Runbook để đưa Micahost lên production khi chủ shop mua node: một **panel
host** (Oracle free tier/VPS nhỏ — storefront, admin, billing, SQLite) và
một **node game OVH** (Docker + Mica Agent). Mua node: `docs/ovh-source.md`.
Template sẵn có: `deploy/oracle/` (Caddy, systemd, deploy/backup/rollback).

```
Khách ──HTTPS──> Caddy (panel host) ──> Astro web   127.0.0.1:4321
                                  └──> Elysia API  127.0.0.1:3001  (/health, /api/catalog, /ws/vnc, schedulers)
Panel ──HTTPS + token từng node──> Caddy (node) ──> Mica Agent 127.0.0.1:9710 ──> Docker (unix socket)
Người chơi ──TCP/UDP──> cổng game đã publish trên node; Minecraft auto-sleep: SRV hostname ──> wake proxy trong Mica Agent trên node (mode node, khuyến nghị) hoặc trên panel host (mode panel, fallback)
```

Nguyên tắc: web/API/agent chỉ nghe loopback hoặc sau reverse proxy TLS;
Docker socket không bao giờ mở ra mạng; token agent riêng từng node.

## 1. Checklist biến môi trường production

Danh sách đầy đủ, có chú thích: `.env.example` (mọi biến code đọc) và
template panel: `deploy/oracle/.env.production.example`. Kiểm tra trước
khi boot — lỗi cấu hình nghiêm trọng sẽ **chặn khởi động** kèm danh sách
lỗi cụ thể (API tự kiểm tra lúc boot; cả hai unit systemd chạy
`bun run env:check` ở `ExecStartPre`):

```sh
bun run env:check   # exit 1 nếu có lỗi; cảnh báo = tính năng đang tắt
```

Sinh secret (dùng cho mọi khóa 32+ ký tự):

```sh
bun -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

| Nhóm | Biến | Bắt buộc? |
|---|---|---|
| Core | `NODE_ENV=production`, `MICAHOST_ORIGIN` (https, không `/` cuối), `MICAHOST_CONFIG_ENCRYPTION_KEY` (64 hex) | **Có** — thiếu là không boot |
| Core | `MICAHOST_DB` (đường dẫn tuyệt đối, đĩa bền), `HOST/PORT`, `MICAHOST_API_HOST/PORT` | Có (template đã điền) |
| Core | `MICAHOST_SESSION_SECRET` (32+), `MICAHOST_WAKE_LINK_SECRET` (32+), `MICAHOST_WAKE_MODE` (`node`/`panel`/`off`) + `MICAHOST_WAKE_NODE_PORT`/`MICAHOST_WAKE_PROXY_PORT`, `MICAHOST_DISCORD_WAKE_WEBHOOK_URL` | Nên có / tùy tính năng |
| Cấm ở prod | `MICAHOST_DEMO_MODE`, `TEST_MODE`, `MICAHOST_ALLOW_SEPAY_TEST`, `MICAHOST_CARD_MOCK` phải tắt; `MICAHOST_ADMIN_PASSWORD` xóa sau khi tạo admin | env:check chặn |
| Thanh toán | `SEPAY_*` (bank/account/token 16+), `PAYPAL_*`, `NOWPAYMENTS_*` | Tùy kênh; mỗi nhóm đủ-hoặc-không |
| Auth | `TURNSTILE_*`, `GOOGLE_*`, `DISCORD_*` (từng cặp) | Nên có Turnstile |
| Email | `MICAHOST_SMTP_URL` + `MICAHOST_EMAIL_FROM` | Cần cho quên mật khẩu |
| Cờ sản phẩm | `MICAHOST_ENABLE_VPS/INFRA/DOMAINS` (mặc định 0) | Chỉ bật khi dùng |
| OVH | `MICAHOST_OVH_APP_KEY/APP_SECRET/CONSUMER_KEY/ENDPOINT/SUBSIDIARY/PLAN_CODES`; `MICAHOST_OVH_ALLOW_ORDER=0` trừ lúc mua đã duyệt | Chỉ khi `ENABLE_INFRA=1` |
| Khác | `MICAHOST_PROXMOX_*`, `MICAHOST_DIRECTADMIN_*`, `MICAHOST_UPDATE_PUBLIC_KEY` (private key **không** để trên panel) | Tùy tính năng |
| Backup | `MICAHOST_BACKUP_DIR` (đĩa bền), `MICAHOST_BACKUP_OFFSITE_CMD` (rclone/restic), cadence/retention/quota ở mục 5 | Nên có offsite |
| Observability | `MICAHOST_LOG_FORMAT` (`json`/`text`), `MICAHOST_LOG_LEVEL`, `MICAHOST_HEALTH_TOKEN`, `MICAHOST_METRICS_TOKEN`, `MICAHOST_AGENT_PROBE_INTERVAL_MS/TIMEOUT_MS` | Nên đặt token monitor (mục 6) |
| Node | `MICA_AGENT_TOKEN` (32+, riêng từng node), `MICA_AGENT_PORT/HOST/DATA_DIR/DISK_QUOTA` trong `/etc/mica-agent.env` trên node; `MICA_AGENT_WAKE_PROXY=1` (+ `MICA_AGENT_WAKE_HOST`) khi bật wake mode node | **Có** trên node |

`.env` trên server: `chmod 600`, thuộc user `micahost`, không commit git.
Lưu ý: unit systemd dùng `ProtectSystem=strict` nên trình sửa `.env`
trong Admin **không ghi được file** ở production — sửa qua SSH rồi
`systemctl restart micahost-web micahost-api`.

## 2. Panel host

Yêu cầu: Ubuntu 22.04/24.04 (ARM64 hoặc x86_64), Bun, Caddy, domain trỏ
về host (khuyến nghị qua Cloudflare, SSL Full (strict); khi đó đặt
`MICAHOST_TRUST_CLOUDFLARE=1`, ngược lại để 0).

```sh
# Máy dev: build + đóng gói release (không kèm node_modules/.env/data)
bun run build
tar -czf micahost-release.tar.gz package.json bun.lock bunfig.toml astro.config.mjs \
  tsconfig.json dist server src public scripts eggs deploy

# Panel host
scp micahost-release.tar.gz ubuntu@<PANEL_IP>:/tmp/
ssh ubuntu@<PANEL_IP>
# Không extract tarball bằng root: deploy.sh tự validate (chặn path
# tuyệt đối/../link member) rồi mới extract vào staging. Lần chạy đầu
# sẽ dừng ở env:check vì chưa có .env — đó là dự kiến.
mkdir -p /tmp/micahost-bootstrap
tar -xzf /tmp/micahost-release.tar.gz -C /tmp/micahost-bootstrap
sudo bash /tmp/micahost-bootstrap/deploy/oracle/deploy.sh /tmp/micahost-release.tar.gz
sudo cp /opt/micahost/app/deploy/oracle/.env.production.example /opt/micahost/app/.env
sudoedit /opt/micahost/app/.env        # điền secret thật (mục 1)
sudo bash /opt/micahost/app/deploy/oracle/deploy.sh /tmp/micahost-release.tar.gz
sudo cp /opt/micahost/app/deploy/oracle/Caddyfile /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

Quyền sở hữu (round4): cây app + script deploy + `.env` thuộc
`root:micahost` (750/640, service chỉ đọc) để panel bị chiếm quyền
không sửa được code/script/unit mà root chạy lại sau đó (deploy,
rollback, cron backup đọc offsite hook từ `.env`). Chỉ
`node_modules/` (cài lại từ frozen lockfile mỗi deploy),
`/opt/micahost/data` và `/opt/micahost/backups` (700) là ghi được bởi
user `micahost`. Hệ quả: sửa `.env` qua panel và self-update trong
panel không dùng được trên đường systemd này (ProtectSystem=strict
vốn đã chặn) — sửa trực tiếp trên máy chủ rồi restart.

`deploy.sh` tự: tạo user `micahost`, cài Bun nếu thiếu, snapshot code +
backup DB trước khi ghi đè, `bun install --production --frozen-lockfile --ignore-scripts`,
chạy `env:check` (hỏng env là dừng trước khi restart), cài 3 unit
(`micahost-web`, `micahost-api`, `micahost-wake-proxy` — wake proxy chỉ
enable khi `MICAHOST_WAKE_PROXY_PORT` đã đặt), restart và curl health.

Tạo admin đầu tiên (DB mới tinh), rồi xóa biến mật khẩu khỏi môi trường:

```sh
sudo -u micahost bash -c "cd /opt/micahost/app && set -a && source .env && set +a && \
  MICAHOST_ADMIN_PASSWORD='<mật khẩu mạnh>' bun run admin:create -- admin@micahost.space"
```

Webhook/callback cần khai ở nhà cung cấp:
SePay `POST https://micahost.space/api/payments/sepay/webhook`
(header `Authorization: Apikey <SEPAY_WEBHOOK_TOKEN>`),
Google/Discord OAuth callback `…/api/auth/oauth/<provider>/callback`,
PayPal/NOWPayments webhook theo Admin → Cài đặt (thanh toán).

Kiểm tra sau deploy (chạy từ máy bất kỳ):

```sh
bun run smoke -- https://micahost.space   # health, catalog (không DEMO), login/register, metrics khóa, wake/demo 404
# Checklist mở bán lần đầu theo thứ tự: docs/launch-checklist.md
# (trạng thái sống trong Admin → Checklist ra mắt, /admin/launch/)
```

## 3. Node game OVH → Mica Agent

Sau khi OVH giao máy (runbook mua: `docs/ovh-source.md` mục 3; bootstrap
script tự sinh trong Admin → Nguồn OVHcloud). Các bước tay tương đương:

```sh
# Trên node (Ubuntu/Debian), SSH bằng khóa, tắt đăng nhập mật khẩu
sudo apt-get update && sudo apt-get install -y docker.io caddy curl unzip ca-certificates ufw
sudo systemctl enable --now docker
BUN_TMP="$(mktemp -d)" && curl -fsSL https://bun.sh/install -o "$BUN_TMP/bun-install.sh" && BUN_INSTALL=/usr/local sudo bash "$BUN_TMP/bun-install.sh" bun-v1.4.5 && rm -rf "$BUN_TMP"
sudo install -d -m 750 /opt/mica-agent /var/lib/mica-agent/servers
# copy agent/agent.ts + agent/wake-proxy.ts từ repo vào /opt/mica-agent/ (cùng thư mục)

sudo tee /etc/mica-agent.env >/dev/null <<EOF
MICA_AGENT_TOKEN=<token 32+ ký tự, riêng node này>
MICA_AGENT_HOST=127.0.0.1
MICA_AGENT_PORT=9710
MICA_AGENT_DATA_DIR=/var/lib/mica-agent/servers
EOF
sudo chmod 600 /etc/mica-agent.env

sudo tee /etc/systemd/system/mica-agent.service >/dev/null <<'EOF'
[Unit]
Description=Mica Agent
After=docker.service network-online.target
Requires=docker.service
[Service]
EnvironmentFile=/etc/mica-agent.env
ExecStart=/usr/local/bin/bun /opt/mica-agent/agent.ts
Restart=always
RestartSec=3
[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload && sudo systemctl enable --now mica-agent
curl -fsS -H "Authorization: Bearer <token>" http://127.0.0.1:9710/v1/health
```

TLS cho agent: tạo DNS `node1.micahost.space` → IP node, Caddy trên node:

```
node1.micahost.space {
  reverse_proxy 127.0.0.1:9710
}
```

Rồi đăng ký node trong Admin (driver `mica-agent`, endpoint
`https://node1.micahost.space`, token như trên) — hoặc để luồng OVH
provisioning đăng ký, rồi sửa endpoint từ dạng `https://<ip>:9710` mặc
định sang hostname có chứng chỉ hợp lệ. Bật Game DDoS Protection của OVH
cho IP node theo từng game/port bán ra (console OVH). Kiểm tra ping
VN→SGP thực tế trước khi hứa SLA.

## 4. Firewall

| Máy | Cổng | Nguồn | Ghi chú |
|---|---|---|---|
| Panel | 22/tcp | IP quản trị (hoặc Tailscale) | SSH khóa, tắt mật khẩu |
| Panel | 80, 443/tcp | Internet (tốt hơn: chỉ dải Cloudflare) | Caddy; 80 để cấp/renew cert + redirect |
| Panel | 4321, 3001/tcp | **Loopback only** | Web/API sau Caddy, không mở public |
| Panel | `MICAHOST_WAKE_PROXY_PORT`/tcp (vd 25565) | Internet | Chỉ khi `MICAHOST_WAKE_MODE=panel`; trỏ SRV/hostname Minecraft về đây |
| Node | `MICAHOST_WAKE_NODE_PORT`/tcp (mặc định 25565) | Internet | Chỉ khi wake mode `node` + `MICA_AGENT_WAKE_PROXY=1` trên node; SRV hostname Minecraft trỏ về node. Agent cần gọi ra `https://<panel>/api/agent/wake` (443 outbound) |
| Node | 22/tcp | IP quản trị | Như panel |
| Node | 443/tcp | **Chỉ IP panel host** | Caddy → agent; agent 9710 loopback only |
| Node | 32768–60999/tcp+udp | Internet | Cổng game Docker publish (ephemeral). Gồm game + query UDP (vd Minecraft 25565/udp, Rust query, ARK 27015/udp…) tùy egg |
| Node | 2375/2376 | **Cấm** | Docker API không bao giờ mở mạng |

Cổng game mặc định theo egg (container port; host port là ephemeral ở
trên): Minecraft Java 25565/tcp + query 25565/udp, Bedrock 19132/udp,
Rust 28015/udp + query 28017/udp, ARK 7777/udp + query 27015/udp,
Palworld 8211/udp, Valheim 2456–2457/udp, CS2/GMod 27015/udp+tcp,
FiveM 30120/tcp+udp, Terraria 7777/tcp, Factorio 34197/udp,
Project Zomboid 16261–16262/udp. Chi tiết: `eggs/*.mica.json` (`mica.ports`).
Lưu ý rủi ro: cổng "chỉ admin" trong egg (RCON, telnet, txAdmin) hiện
cũng được publish ra ephemeral port — coi như public, đặt mật khẩu mạnh
cho RCON và theo dõi; chưa có cơ chế giữ riêng các cổng này (mục 8).

Wake-on-join có hai mode (`MICAHOST_WAKE_MODE`, chi tiết
`docs/auto-sleep.md` vòng 3):

- **`node` (khuyến nghị):** proxy chạy trong Mica Agent trên node.
  Panel đẩy snapshot config (hostname/trạng thái ngủ/MOTD/cổng backend)
  mỗi 60s qua `POST /v1/wake/config`; login vào server đang ngủ khiến
  agent gọi callback ký HMAC `POST /api/agent/wake` để panel quyết định
  đánh thức (mọi guard tiền bạc ở panel; agent không tự start container,
  panel down thì kick fail-closed, MOTD vẫn trả từ config gần nhất).
  Bật trên node: `MICA_AGENT_WAKE_PROXY=1` trong `/etc/mica-agent.env`,
  mở `MICAHOST_WAKE_NODE_PORT`/tcp (mặc định 25565), SRV từng hostname
  Minecraft trỏ về node, đồng hồ node/panel đồng bộ NTP (chữ ký callback
  có cửa sổ ±120s). Kiểm chứng: `GET /v1/health` của agent có trường
  `wake` (listener/service/tuổi config/thống kê), log panel
  `wake_node.push_failed` nếu node chưa opt-in (409) hoặc không tới được.
- **`panel` (fallback):** proxy trên panel host (unit riêng hoặc trong
  API process, `MICAHOST_WAKE_PROXY_PORT`), đọc DB panel trực tiếp.
  Traffic Minecraft đi qua panel host — panel Oracle free tier băng
  thông thấp sẽ nghẽn với server đông người.
- **`off`:** không proxy; chỉ nút Đánh thức + link wake công khai.

Không đặt `MICAHOST_WAKE_MODE` = hành vi cũ (panel nếu có
`MICAHOST_WAKE_PROXY_PORT`). Chỉ một mode chạy; đổi mode kèm đổi DNS SRV.

## 5. Backup & restore

Cái gì ở đâu: DB SQLite chứa tài khoản/đơn/hóa đơn/dịch vụ/catalog/
recipes/settings (kể cả khóa tích hợp đã mã hóa); `eggs/` trong git;
`.env` chứa secret; file server game nằm trên node
(`/var/lib/mica-agent/servers`) và được sao lưu tự động về panel
(mục "Sao lưu tệp game/code server" dưới).

```sh
bun run db:backup -- /opt/micahost/backups/micahost-$(date -u +%Y%m%d-%H%M%S).sqlite
bun run db:restore -- <backup.sqlite> --verify-only   # kiểm tra integrity + bảng
```

Backup tự động hằng ngày (DB + tarball `eggs/` + manifest sha256,
giữ 14 ngày local — `MICAHOST_BACKUP_RETENTION_DAYS` để đổi):

```sh
(sudo crontab -l 2>/dev/null; echo "15 3 * * * /opt/micahost/app/deploy/oracle/backup.sh >> /var/log/micahost-backup.log 2>&1") | sudo crontab -
```

Retention & offsite (3-2-1): 14 bản ngày trên panel + copy offsite mỗi
ngày (rclone/restic sang object storage hoặc máy khác), giữ 8 bản tuần +
6 bản tháng ở offsite. `.env` sao lưu **mã hóa** riêng (age/gpg), không
để chung tarball backup thường. File game trên node đã có sao lưu tự
động theo egg (dưới); vẫn nên snapshot/rsync `/var/lib/mica-agent/servers`
trước khi reinstall node. Kiểm tra restore thử mỗi quý
vào DB tạm (`--verify-only` + restore vào đường dẫn tạm).

### Sao lưu tệp game/code server (tự động)

Server game/code trên node **Mica Agent** được sao lưu tệp tự động theo
`mica.files.backupPaths` của egg (world, plugins, saves…; `.env*` và
symlink luôn bị loại). Agent stream tar.gz về panel; panel lưu artifact +
metadata (kích thước, sha256, loại, trạng thái offsite) và khách quản lý
ở panel server → tab **Sao lưu** (tạo thủ công, tải xuống, khôi phục,
xóa). Khôi phục tự dừng server, tạo bản an toàn "trước khôi phục", kiểm
sha256 rồi mới ghi đè, và để server dừng để khách tự bật lại. Admin xem
tổng dung lượng/lỗi ở Admin → Tự động hóa. Server trên node Docker-driver
cũ chưa hỗ trợ (panel báo rõ, scheduler bỏ qua); server bị tạm ngưng/hết
hạn không được sao lưu tự động; dịch vụ đã chấm dứt (terminated) không tải được bản sao lưu nữa và scheduler xóa cả row lẫn artifact ở tick kế tiếp. Server đang ngủ tự động bị bỏ qua trừ khi
bản tự động gần nhất đã quá 3 chu kỳ (khi đó sao lưu tại chỗ, không đánh
thức). Minecraft được gửi `save-all flush` trước khi sao lưu lúc đang chạy.

Cấu hình (env của API process, mặc định trong ngoặc):

| Env | Ý nghĩa |
|---|---|
| `MICAHOST_BACKUP_DIR` | Thư mục artifact trên panel (`data/backups`) — đặt trên đĩa riêng nếu có |
| `MICAHOST_BACKUP_INTERVAL_HOURS` | Chu kỳ sao lưu tự động (24) |
| `MICAHOST_BACKUP_KEEP_SCHEDULED` | Giữ N bản tự động gần nhất (3); bản thủ công không tự xóa |
| `MICAHOST_BACKUP_KEEP_PRE_RESTORE` | Giữ N bản an toàn trước khôi phục/nhập gần nhất (3); prune chạy sau khi nhả khóa khôi phục |
| `MICAHOST_BACKUP_MANUAL_SLOTS` | Ô sao lưu thủ công khi đơn không đặt `ptero_backups` (3); slot lấy từ snapshot của đơn, sửa gói không đổi dịch vụ đã mua |
| `MICAHOST_BACKUP_MANUAL_COOLDOWN_MINUTES` | Chờ giữa 2 lần tạo thủ công (10) |
| `MICAHOST_BACKUP_QUOTA_DISK_FACTOR` | Hạn mức dung lượng = đĩa gói × hệ số, kẹp 4–200GiB (4) |
| `MICAHOST_BACKUP_CONCURRENCY` | Số sao lưu chạy song song tối đa (2) |
| `MICAHOST_BACKUP_OFFSITE_CMD` | Lệnh copy offsite sau mỗi bản sao lưu (dưới) |
| `MICAHOST_BACKUP_OFFSITE_TIMEOUT_MINUTES` | Timeout lệnh offsite (30) |
| `MICA_AGENT_BACKUP_MAX_BYTES` | (trên node) Cap một archive, mặc định 32GiB |
| `MICAHOST_WORLD_IMPORT_MAX_BYTES` | Trần file world .zip khách tải lên (mặc định 4GiB; docs/world-import.md) |
| `MICAHOST_WORLD_IMPORT_MAX_TOTAL_BYTES` | Trần tổng giải nén world .zip (mặc định 32GiB, khớp trần archive agent; docs/world-import.md) |
| `MICAHOST_WORLD_IMPORT_TMP_DIR` | Thư mục tạm nhập world trên panel (mặc định `<backup dir>/world-import-tmp`) |

### Offsite hook (rclone/restic)

Khi `MICAHOST_BACKUP_OFFSITE_CMD` được đặt, panel chạy lệnh đó qua
`sh -c` sau **mỗi** bản sao lưu tệp thành công (và `backup.sh` chạy cùng
lệnh cho DB/eggs tarball). Đường dẫn artifact truyền qua biến môi trường
— không cần quote đường dẫn trong lệnh:

- `MICAHOST_BACKUP_ARTIFACT` — đường dẫn tuyệt đối của file
- `MICAHOST_BACKUP_ID`, `MICAHOST_BACKUP_SERVICE_ID` (`panel-db`/`panel-eggs` cho `backup.sh`)
- `MICAHOST_BACKUP_SHA256`, `MICAHOST_BACKUP_SIZE_BYTES`, `MICAHOST_BACKUP_KIND`
  (`scheduled`/`manual`/`pre-restore`/`panel-db`/`panel-eggs`)

Ví dụ rclone sang object storage (credential nằm trong cấu hình rclone
của máy panel, không nằm trong repo/env của Micahost):

```sh
MICAHOST_BACKUP_OFFSITE_CMD='rclone copy "$MICAHOST_BACKUP_ARTIFACT" remote:micahost-backups/$MICAHOST_BACKUP_SERVICE_ID/ --transfers 2'
```

Ví dụ restic (repo + mật khẩu qua env riêng của restic, đặt trong `.env`
của panel như secret):

```sh
RESTIC_REPOSITORY=s3:s3.example.com/micahost-backups
RESTIC_PASSWORD_FILE=/opt/micahost/.restic-password
MICAHOST_BACKUP_OFFSITE_CMD='restic backup --tag "$MICAHOST_BACKUP_KIND" --tag "$MICAHOST_BACKUP_SERVICE_ID" "$MICAHOST_BACKUP_ARTIFACT"'
```

Lỗi offsite không làm hỏng bản sao lưu local: trạng thái ghi theo từng
bản (panel khách + Admin → Tự động hóa). Retention offsite do chính
rclone/restic quản (vd `restic forget --keep-daily 14 --keep-weekly 8
--keep-monthly 6 --prune` chạy cron riêng). Kiểm tra restore thử mỗi quý:
tải một bản từ offsite về, đối chiếu sha256 với metadata trong panel.

Restore thật (sự cố DB hỏng/mất):

```sh
sudo systemctl stop micahost-web micahost-api micahost-wake-proxy
cd /opt/micahost/app && set -a && source .env && set +a
bun run db:restore -- /opt/micahost/backups/<backup>.sqlite --force
# --force tự snapshot DB hiện tại thành <db>.pre-restore-<timestamp>
sudo systemctl start micahost-api micahost-web
bun run smoke -- https://micahost.space
```

Không có `--force` thì restore từ chối ghi đè DB đang có. Backup hỏng/
không phải DB Micahost bị từ chối trước khi chạm vào DB thật.
Đường Docker Compose: backup/cron/restore/update/rollback ở
`docs/production-deploy.md` mục 3 bước 5 (script
`deploy/docker/backup.sh`, restore bằng one-off container khi panel
đã dừng). Migration forward-only/cộng dồn; DB stamp `user_version`
mới hơn bản build bị từ chối boot (rollback code không chạy
migration cũ lên schema mới) — backup trước mỗi update.

## 6. Health, log, metrics, cảnh báo

### Health + live agent nodes

- `GET /health` (API, qua Caddy): deep check — DB (latency, dung lượng,
  journal mode), đĩa chứa DB (free bytes/%), heartbeat scheduler
  (billing 15', auto-sleep 1', rental sweep 1', proxmox provision,
  service-backup 15', code-abuse 1', agent-health 1'),
  tổng số node theo driver/enabled **kèm liveness thật của node
  Mica Agent** (`checks.nodes.agents`: total/up/degraded/down/unknown/stale).
  Scheduler `agent-health` probe `GET /v1/health` của từng node
  `mica-agent` đang bật mỗi `MICAHOST_AGENT_PROBE_INTERVAL_MS`
  (mặc định 60s, timeout `MICAHOST_AGENT_PROBE_TIMEOUT_MS` 5s), ghi
  `agent_status/last_seen/latency/consecutive_failures` vào DB, backoff
  lũy thừa tối đa 15' cho node đang down. `degraded` = agent trả lời
  nhưng Docker trên node chết; `stale` = quá 3 chu kỳ không probe được.
  Admin → Hạ tầng hiện trạng thái live + cảnh báo stale trên từng node.
  Public chỉ thấy **số đếm** (không tên/endpoint/token/đường dẫn);
  report đầy đủ cần header `x-health-token: $MICAHOST_HEALTH_TOKEN`.
- `GET /api/health` (web): DB + đĩa + node/agent summary (scheduler nằm ở API).
- Trạng thái: `ok` 200 · `degraded` 200 (đĩa thấp <10%/<2GB, scheduler
  trễ >3 chu kỳ, hoặc có agent node down/degraded/stale) · `error` 503
  (DB chết hoặc đĩa <3%/<512MB).

Ba alert tối thiểu + lệnh kiểm tra chính xác (health down, đĩa đầy,
backup DB quá 26 giờ): `docs/production-deploy.md` mục 3 bước 6.
Checklist ra mắt cảnh báo khi backup service thành công gần nhất quá
48 giờ. Uptime monitor (UptimeRobot/Better Stack/…): check `https://micahost.space/health`
mỗi 1–5', alert khi non-200 **hoặc** body chứa `"status":"degraded"`;
check riêng trang chủ. Alert về Telegram/Discord của chủ shop; thử
alert mỗi tháng.

### Log structured (JSON)

Cả hai process (web + API) ghi **một JSON object mỗi dòng** ra
stdout/stderr → journald: `{ts, level, msg, component, requestId, …}`.
`msg` là khóa ổn định (`http.request`, `billing.run`,
`agent-health.transition`, `backup.create_failed`,
`payment.webhook`, `sleep.transition`…) để grep/alert không vỡ khi
đổi câu chữ. Mọi request API có `requestId` (header `x-request-id`
vào/ra; client gửi id hợp lệ thì giữ nguyên) — lọc một request xuyên
web/API bằng id đó. Secret-looking key/value (token, password, PIN,
authorization, cookie…) bị redact `[REDACTED]` trước khi ghi.
Cấu hình: `MICAHOST_LOG_LEVEL=debug|info|warn|error` (mặc định info;
health/metrics poll ghi ở debug), `MICAHOST_LOG_FORMAT=text` cho dev
đọc bằng mắt. Xem log: `journalctl -u micahost-api -f`,
`-u micahost-web`, `-u mica-agent` trên node; Caddy log
`/var/log/caddy/micahost.log` (rotate 20MB×5).

Truy vấn mẫu (journald + jq):

```sh
# Lỗi 1 giờ qua, gom theo msg
journalctl -u micahost-api -u micahost-web --since -1h -o cat \
  | jq -r 'select(.level=="error") | .msg' | sort | uniq -c | sort -rn
# Toàn bộ log của một request
journalctl -u micahost-api -u micahost-web --since today -o cat \
  | jq -c 'select(.requestId=="<id>")'
# Node agent chuyển trạng thái / webhook thanh toán bị từ chối
journalctl -u micahost-api --since today -o cat \
  | jq -c 'select(.msg=="agent-health.transition")'
journalctl -u micahost-web --since today -o cat \
  | jq -c 'select(.msg=="payment.webhook" and .outcome!="ok")'
```

Khi chia sẻ log để debug vẫn rà soát email/IP khách trước.

### Metrics (Prometheus)

`GET /metrics` (API process) và `GET /api/metrics` (web process) —
**không bao giờ public**: cần `Authorization: Bearer
$MICAHOST_METRICS_TOKEN` (fallback `MICAHOST_HEALTH_TOKEN`) hoặc phiên
admin. Mỗi process giữ counter riêng (nhãn `process="api"|"web"`,
reset khi restart — `rate()` của Prometheus xử lý được), scrape cả hai:

```yaml
scrape_configs:
  - job_name: micahost-api
    scheme: https
    authorization: { credentials: "<MICAHOST_METRICS_TOKEN>" }
    static_configs: [{ targets: ["micahost.space"] }]  # /metrics qua Caddy
  - job_name: micahost-web
    scheme: https
    metrics_path: /api/metrics
    authorization: { credentials: "<MICAHOST_METRICS_TOKEN>" }
    static_configs: [{ targets: ["micahost.space"] }]
```

Series chính: `micahost_http_requests_total{process,route,method,status_class}`
+ `micahost_http_request_duration_seconds` (histogram),
`micahost_scheduler_runs_total{job,outcome}` +
`micahost_scheduler_run_duration_seconds`,
`micahost_scheduler_heartbeat_age_seconds{job}`,
`micahost_backups_total{kind,outcome}`,
`micahost_payment_webhooks_total{provider,outcome}`,
`micahost_sleep_transitions_total{transition,reason}`,
`micahost_agent_probes_total{outcome}`,
`micahost_agent_nodes{status}` (gauge: up/degraded/down/unknown/stale),
`micahost_process_uptime_seconds{process}`.

Alert gợi ý (PromQL):

```promql
# Node agent down > 5 phút
max_over_time(micahost_agent_nodes{status="down"}[5m]) > 0
# Scheduler không chạy (heartbeat già hơn 3 chu kỳ của job chậm nhất)
micahost_scheduler_heartbeat_age_seconds > 2700
# Tỷ lệ lỗi HTTP 5xx > 5% trong 10 phút
sum(rate(micahost_http_requests_total{status_class="5xx"}[10m]))
  / sum(rate(micahost_http_requests_total[10m])) > 0.05
# Backup / webhook thất bại trong 1 giờ
increase(micahost_backups_total{outcome="failed"}[1h]) > 0
increase(micahost_payment_webhooks_total{outcome=~"unauthorized|invalid_signature"}[1h]) > 5
```

## 7. Cập nhật & rollback

Cập nhật = đóng gói release mới (mục 2) rồi chạy lại `deploy.sh`.
Script tự snapshot code (`rollback-code-<stamp>.tar.gz`) + backup DB
(`pre-deploy-<stamp>.sqlite`) trước khi ghi đè, và in lệnh rollback.

```sh
sudo bash /opt/micahost/app/deploy/oracle/rollback.sh <yyyymmdd-hhmmss>
bun run smoke -- https://micahost.space
```

Rollback chỉ khôi phục **code**, không tự rollback DB (mất đơn/thanh
toán phát sinh sau deploy; schema migration của code mới thường tương
thích ngược vì chỉ thêm bảng/cột). Chỉ restore DB khi chắc chắn, theo
mục 5. Cập nhật agent trên node: copy `agent/agent.ts` + `agent/wake-proxy.ts` mới, restart
`mica-agent`, kiểm tra `/v1/health` + một server test start/stop.

## 8. Sự cố thường gặp

**Node down / agent không phản hồi.** `curl` health agent từ panel;
SSH node kiểm tra `systemctl status mica-agent docker`, `df -h`,
`docker ps`. Panel vẫn bán/đăng nhập được; server trên node không
start/stop được cho tới khi agent lên. Đừng xóa node khỏi Admin khi
chưa rõ — service vẫn trỏ vào node đó.

**SePay webhook down / khách chuyển khoản không tự kích hoạt.**
Kiểm tra `journalctl -u micahost-api -u micahost-web` quanh thời điểm
chuyển khoản, đối chiếu memo + số tiền trong Admin → Cài đặt (thanh toán), xác
nhận token webhook ở my.sepay.vn khớp `SEPAY_WEBHOOK_TOKEN`. Duyệt tay
hóa đơn trong Admin nếu tiền đã vào; webhook gửi lại là idempotent
(theo external_id) nên không cộng tiền hai lần.

**Đĩa đầy (panel).** `/health` báo degraded/error trước khi đầy hẳn.
Dọn: backup cũ trong `/opt/micahost/backups`, `journalctl --vacuum-time=7d`,
log Caddy, `docker` không chạy trên panel. Không xóa file `-wal` của DB
khi service đang chạy. Đĩa node đầy: `docker system df`, log container
(đã rotate 10m×3), thư mục server khách vượt quota — xử lý theo gói.

**Abuse (spam, đào coin, DDoS ra, nội dung vi phạm).** Tắt service
trong Admin (suspend), giữ log/bằng chứng, kiểm tra các service cùng
tài khoản/IP. Node: `docker stats`, giới hạn đã có sẵn CPU/RAM/pids +
cap drop; code-hosting có sandbox + anti-abuse rules
(`docs/code-hosting.md`). Báo cáo abuse xử lý trong Admin → Vi phạm.

**Panel down nhưng node vẫn chạy.** Server game của khách vẫn online
(container độc lập với panel); chỉ mất storefront/panel/billing.
Khôi phục panel trước, scheduler sẽ chạy bù renewal/suspend khi lên
(kiểm tra heartbeat trong `/health`).

**DB hỏng.** Dừng service, restore backup gần nhất (mục 5), smoke test,
đối chiếu đơn/thanh toán phát sinh sau thời điểm backup bằng sao kê
ngân hàng/SePay.

## 9. Giới hạn ops đã biết (chưa làm)

- Sao lưu tệp game/code chỉ hỗ trợ node Mica Agent (node Docker-driver
  cũ chưa có cơ chế archive); offsite cần operator đặt
  `MICAHOST_BACKUP_OFFSITE_CMD` (rclone/restic) lúc setup — chưa đặt thì
  artifact chỉ nằm trên đĩa panel (env-check cảnh báo).
- Wake proxy mode `node` đã có (proxy trong Mica Agent, panel giữ quyền đánh thức qua callback ký); mode `panel` vẫn hairpin traffic qua panel host. Cổng game ephemeral vẫn public khi server thức (vào thẳng không đánh thức/bypass tiền được, nhưng bỏ qua proxy) — bind backend loopback-only là việc vòng sau.
- Cổng admin/RCON trong egg bị publish như cổng game (mục 4).
- Chưa có distributed tracing (request-id correlation trong log là mức hiện tại).
- `MICAHOST_CONFIG_ENCRYPTION_KEY` là khóa mã hóa at-rest đang dùng thật
  (`server/secret-box.ts`: settings thanh toán/SMTP, token agent, env
  của code server). Mất/đổi khóa mà không qua quy trình xoay khóa
  (`MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS` giữ khóa cũ trong lúc
  re-encrypt) là mất các secret đã lưu — sao lưu khóa cùng `.env` mã hóa.
  Quy trình xoay khóa (bughunt11 M7): đặt khóa mới vào
  `MICAHOST_CONFIG_ENCRYPTION_KEY`, khóa cũ vào
  `MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS`, restart API — boot tự chạy
  sweep re-encrypt mọi secret đã lưu (settings, code env, token agent,
  `infra_nodes.auth_token`) và log kết quả; hoặc chạy tay
  `bun run secrets:rotate` (exit 1 nếu còn dòng không giải mã được).
  Khi log báo `failed=0` thì xóa biến `_PREVIOUS`. Giải mã thất bại
  không bao giờ ghi đè ciphertext bằng chuỗi rỗng.
- Một panel host + một DB SQLite: chưa HA; RTO phụ thuộc restore backup.
