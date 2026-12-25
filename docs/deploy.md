# Triển khai & vận hành Micahost (panel host + 1 node OVH)

Runbook để đưa Micahost lên production khi chủ shop mua node: một **panel
host** (Oracle free tier/VPS nhỏ — storefront, admin, billing, SQLite) và
một **node game OVH** (Docker + Mica Agent). Mua node: `docs/ovh-source.md`.
Template sẵn có: `deploy/oracle/` (Caddy, systemd, deploy/backup/rollback).

```
Khách ──HTTPS──> Caddy (panel host) ──> Astro web   127.0.0.1:4321
                                  └──> Elysia API  127.0.0.1:3001  (/health, /api/catalog, /ws/vnc, schedulers)
Panel ──HTTPS + token từng node──> Caddy (node) ──> Mica Agent 127.0.0.1:9710 ──> Docker (unix socket)
Người chơi ──TCP/UDP──> cổng game đã publish trên node (wake proxy đứng trước cổng Minecraft nếu bật auto-sleep)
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
| Core | `MICAHOST_SESSION_SECRET` (32+), `MICAHOST_WAKE_LINK_SECRET`, `MICAHOST_WAKE_PROXY_PORT`, `MICAHOST_DISCORD_WAKE_WEBHOOK_URL` | Nên có / tùy tính năng |
| Cấm ở prod | `MICAHOST_DEMO_MODE`, `TEST_MODE`, `MICAHOST_ALLOW_SEPAY_TEST` phải tắt; `MICAHOST_ADMIN_PASSWORD` xóa sau khi tạo admin | env:check chặn |
| Thanh toán | `SEPAY_*` (bank/account/token 16+), `PAYPAL_*`, `NOWPAYMENTS_*` | Tùy kênh; mỗi nhóm đủ-hoặc-không |
| Auth | `TURNSTILE_*`, `GOOGLE_*`, `DISCORD_*` (từng cặp) | Nên có Turnstile |
| Email | `MICAHOST_SMTP_URL` + `MICAHOST_EMAIL_FROM` | Cần cho quên mật khẩu |
| Cờ sản phẩm | `MICAHOST_ENABLE_VPS/INFRA/DOMAINS` (mặc định 0) | Chỉ bật khi dùng |
| OVH | `MICAHOST_OVH_APP_KEY/APP_SECRET/CONSUMER_KEY/ENDPOINT/SUBSIDIARY/PLAN_CODES`; `MICAHOST_OVH_ALLOW_ORDER=0` trừ lúc mua đã duyệt | Chỉ khi `ENABLE_INFRA=1` |
| Khác | `MICAHOST_PROXMOX_*`, `MICAHOST_DIRECTADMIN_*`, `MICAHOST_UPDATE_PUBLIC_KEY` (private key **không** để trên panel) | Tùy tính năng |
| Node | `MICA_AGENT_TOKEN` (32+, riêng từng node), `MICA_AGENT_PORT/HOST/DATA_DIR/DISK_QUOTA` trong `/etc/mica-agent.env` trên node | **Có** trên node |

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
tar -czf micahost-release.tar.gz package.json bun.lock astro.config.mjs \
  tsconfig.json dist server src public scripts eggs deploy

# Panel host
scp micahost-release.tar.gz ubuntu@<PANEL_IP>:/tmp/
ssh ubuntu@<PANEL_IP>
sudo mkdir -p /opt/micahost/app
sudo tar -xzf /tmp/micahost-release.tar.gz -C /opt/micahost/app
sudo cp /opt/micahost/app/deploy/oracle/.env.production.example /opt/micahost/app/.env
sudo chmod 600 /opt/micahost/app/.env
sudoedit /opt/micahost/app/.env        # điền secret thật (mục 1)
sudo bash /opt/micahost/app/deploy/oracle/deploy.sh /tmp/micahost-release.tar.gz
sudo cp /opt/micahost/app/deploy/oracle/Caddyfile /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

`deploy.sh` tự: tạo user `micahost`, cài Bun nếu thiếu, snapshot code +
backup DB trước khi ghi đè, `bun install --production --frozen-lockfile`,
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
PayPal/NOWPayments webhook theo Admin → Payments.

Kiểm tra sau deploy (chạy từ máy bất kỳ):

```sh
bun run smoke -- https://micahost.space   # /health, /api/health, catalog, /login/, trang chủ
```

## 3. Node game OVH → Mica Agent

Sau khi OVH giao máy (runbook mua: `docs/ovh-source.md` mục 3; bootstrap
script tự sinh trong Admin → Nguồn OVHcloud). Các bước tay tương đương:

```sh
# Trên node (Ubuntu/Debian), SSH bằng khóa, tắt đăng nhập mật khẩu
sudo apt-get update && sudo apt-get install -y docker.io caddy curl unzip ca-certificates ufw
sudo systemctl enable --now docker
curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local sudo bash
sudo install -d -m 750 /opt/mica-agent /var/lib/mica-agent/servers
# copy agent/agent.ts từ repo vào /opt/mica-agent/agent.ts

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
| Panel | `MICAHOST_WAKE_PROXY_PORT`/tcp (vd 25565) | Internet | Chỉ khi bật wake proxy; trỏ SRV/hostname Minecraft về đây |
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

Wake proxy chạy trên panel host (unit riêng hoặc trong API process):
nó đọc DB panel để route theo hostname và kết nối tới cổng game đã
publish trên node. Hệ quả: traffic Minecraft đi qua panel host; nếu
panel là Oracle free tier băng thông thấp, cân nhắc tắt auto-sleep cho
server đông người hoặc chuyển proxy xuống node khi có cơ chế đồng bộ
DB/agent (chưa có — mục 8).

## 5. Backup & restore

Cái gì ở đâu: DB SQLite chứa tài khoản/đơn/hóa đơn/dịch vụ/catalog/
recipes/settings (kể cả khóa tích hợp đã mã hóa); `eggs/` trong git;
`.env` chứa secret; file server game nằm trên node
(`/var/lib/mica-agent/servers`).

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
để chung tarball backup thường. File game trên node: snapshot/rsync
`/var/lib/mica-agent/servers` theo lịch riêng (chưa tự động — mục 8);
ít nhất backup trước khi reinstall node. Kiểm tra restore thử mỗi quý
vào DB tạm (`--verify-only` + restore vào đường dẫn tạm).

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

## 6. Health, log, cảnh báo

- `GET /health` (API, qua Caddy): deep check — DB (latency, dung lượng,
  journal mode), đĩa chứa DB (free bytes/%), heartbeat scheduler
  (billing 15', auto-sleep 1', rental sweep 1', proxmox provision),
  tổng số node theo driver/enabled. Không lộ endpoint/token/tên node/đường dẫn.
- `GET /api/health` (web): DB + đĩa + node summary (scheduler nằm ở API).
- Trạng thái: `ok` 200 · `degraded` 200 (đĩa thấp <10%/<2GB hoặc
  scheduler trễ >3 chu kỳ) · `error` 503 (DB chết hoặc đĩa <3%/<512MB).

Uptime monitor (UptimeRobot/Better Stack/…): check `https://micahost.space/health`
mỗi 1–5', alert khi non-200 **hoặc** body chứa `"status":"degraded"`;
check riêng trang chủ. Alert về Telegram/Discord của chủ shop; thử
alert mỗi tháng.

Log: systemd journal (`journalctl -u micahost-api -f`,
`-u micahost-web`, `-u mica-agent` trên node), Caddy log
`/var/log/caddy/micahost.log` (đã rotate 20MB×5 trong Caddyfile).
Log ứng dụng hiện là text có tiền tố module (`shop:`, `sleep:`,
`env-check warning:`…) — grep theo tiền tố; chưa phải JSON structured
(mục 8). Không log secret/token; khi chia sẻ log để debug, rà soát
email/IP khách trước.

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
mục 5. Cập nhật agent trên node: copy `agent/agent.ts` mới, restart
`mica-agent`, kiểm tra `/v1/health` + một server test start/stop.

## 8. Sự cố thường gặp

**Node down / agent không phản hồi.** `curl` health agent từ panel;
SSH node kiểm tra `systemctl status mica-agent docker`, `df -h`,
`docker ps`. Panel vẫn bán/đăng nhập được; server trên node không
start/stop được cho tới khi agent lên. Đừng xóa node khỏi Admin khi
chưa rõ — service vẫn trỏ vào node đó.

**SePay webhook down / khách chuyển khoản không tự kích hoạt.**
Kiểm tra `journalctl -u micahost-api -u micahost-web` quanh thời điểm
chuyển khoản, đối chiếu memo + số tiền trong Admin → Payments, xác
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
(`docs/code-hosting.md`). Báo cáo abuse xử lý trong Admin → Abuse.

**Panel down nhưng node vẫn chạy.** Server game của khách vẫn online
(container độc lập với panel); chỉ mất storefront/panel/billing.
Khôi phục panel trước, scheduler sẽ chạy bù renewal/suspend khi lên
(kiểm tra heartbeat trong `/health`).

**DB hỏng.** Dừng service, restore backup gần nhất (mục 5), smoke test,
đối chiếu đơn/thanh toán phát sinh sau thời điểm backup bằng sao kê
ngân hàng/SePay.

## 9. Giới hạn ops đã biết (chưa làm)

- Chưa có backup tự động cho file server game trên node và chưa có
  offsite tự động — cron + rclone/restic là việc tay lúc setup.
- `/health` không ping live từng agent node (chỉ đếm node trong DB);
  node chết được phát hiện khi thao tác server hoặc monitor riêng.
- Wake proxy phải chạy cùng host với DB panel (traffic game qua panel).
- Cổng admin/RCON trong egg bị publish như cổng game (mục 4).
- Log chưa structured JSON; chưa có metrics/tracing.
- `MICAHOST_CONFIG_ENCRYPTION_KEY` hiện được kiểm tra lúc boot nhưng
  code mã hóa settings dùng nó là legacy — vẫn giữ ổn định như secret.
- Một panel host + một DB SQLite: chưa HA; RTO phụ thuộc restore backup.
