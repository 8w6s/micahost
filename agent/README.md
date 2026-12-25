# Mica Agent

Phần mềm chạy trên node cấp phát (Oracle free tier, VPS, máy nhà).
Mica (storefront/panel) chạy một nơi, node chạy một nơi:

```
Khách -> Mica Panel -> HTTPS + token từng node -> Mica Agent -> Docker (unix socket, không mở ra mạng)
```

Agent gồm `agent.ts` + `wake-proxy.ts` (chạy bằng Bun) — node chỉ cần
hai file này cùng thư mục + Docker. Nó thực thi **Mica Egg** (`docs/mica-egg.md`): pull
image của egg, tạo container với startup đã thay biến `{{VAR}}`, quota
RAM/CPU/pids, `CapDrop ALL` + cap tối thiểu, `no-new-privileges`, log
rotation 10m×3, network riêng `mica-<name>` (lỗi tạo network thì dừng cấp phát,
không fallback bridge chung; network đã có thì dùng lại), thư mục server riêng bind-mount
vào `/home/container`, file template của egg (vd `eula.txt`) tạo sẵn
nếu chưa có.

## Nguyên tắc bảo mật
- Docker API không bao giờ mở ra internet; agent nói chuyện qua unix socket.
- Token riêng từng node (≥32 ký tự), so sánh hằng-thời-gian; lộ một node
  không lộ node khác. Mọi endpoint đều cần `Authorization: Bearer <token>`.
- Không có endpoint exec shell tùy ý. Lệnh duy nhất chạy trong container
  là startup của egg, cố định lúc tạo server. Image phải thuộc
  `egg.dockerImages` — endpoint tạo server không chạy image tùy ý.
- `/v1/servers/*` chỉ thấy container do agent tạo (label `mica.managed`).
- File API thao tác trực tiếp trên thư mục server của node (bind mount),
  không qua shell/exec; chống path traversal + symlink escape bằng
  kiểm tra lexical + realpath, tôn trọng `fileDenylist` của egg,
  cap đọc/ghi 1MB, list tối đa 1000 mục. Logs cap 256KB.
- Heartbeat: agent báo CPU/RAM/disk còn trống để Mica chọn node.
- Wake proxy (opt-in): panel là authority duy nhất đánh thức server tự
  ngủ — agent giữ login, gọi callback ký HMAC từ token node (timestamp +
  nonce chống replay), panel kiểm mọi guard tiền bạc rồi mới start.
  Backend splice chỉ tới loopback/RFC1918 trên chính node này.

## API

| Method | Đường dẫn | Mô tả |
|---|---|---|
| GET | `/v1/health` | Ping Docker + CPU/RAM/disk của node + trạng thái wake proxy |
| POST | `/v1/wake/config` | Panel đẩy snapshot wake-on-join (hostname/trạng thái ngủ/MOTD/cổng backend); 409 nếu node chưa bật `MICA_AGENT_WAKE_PROXY=1` |
| GET | `/v1/wake/status` | Listener/service/thống kê wake của proxy trên node |
| POST | `/v1/servers` | Tạo server từ egg (xem dưới) |
| GET | `/v1/servers/:id` | Trạng thái, cổng host (id = container id hoặc tên) |
| DELETE | `/v1/servers/:id?keepFiles=1` | Dừng + xóa container/network; `keepFiles=1` giữ thư mục |
| POST | `/v1/servers/:id/power` | `{action: start\|stop\|restart\|kill}` |
| GET | `/v1/servers/:id/logs?tail=200` | Logs (đã gỡ khung multiplex, cap 256KB) |
| GET | `/v1/servers/:id/stats` | CPU %, RAM, network, pids (rút gọn) |
| GET | `/v1/servers/:id/egress` | Code/tool: byte egress kỳ hiện tại (neo theo ngày chu kỳ dịch vụ) + quota + trạng thái shaping |
| POST | `/v1/servers/:id/egress` | `{mbps}` bóp egress / `{action:"restore"}` khôi phục trần gói; trả report, `shaping.applied=false` nếu shaping chưa bật/không khả dụng |
| GET | `/v1/servers/:id/files?path=.` | Liệt kê thư mục trong server |
| GET | `/v1/servers/:id/files/content?path=...` | Đọc file (cap 1MB) |
| PUT | `/v1/servers/:id/files/content?path=...` | Ghi file raw body (cap 1MB, atomic; `&upload=1` cap 64MB + kiểm quota đĩa thư mục server) |
| POST | `/v1/servers/:id/files/chmod` | `{path, mode}` chmod bát phân, từ chối symlink |
| POST | `/v1/servers/:id/backup/archive` | `{paths}` → stream tar.gz các đường dẫn sao lưu của egg (bỏ symlink/.env*/denylist; header `x-mica-backup-included/skipped` base64url JSON; cap `MICA_AGENT_BACKUP_MAX_BYTES`, mặc định 32GiB) |
| POST | `/v1/servers/:id/backup/restore` | Body tar.gz + header `x-mica-backup-paths` (base64url JSON); container phải dừng; validate toàn bộ archive trước khi xóa/ghi đè, chỉ nhận file/dir trong `paths` |

Endpoint cũ `/v1/containers/:id/{start,stop,restart,kill,logs}` và
`GET /v1/containers/:id` vẫn giữ để tương thích nhưng chỉ thấy container
managed (`mica.managed`); code mới dùng `/v1/servers/*`.

Tạo server:

```json
POST /v1/servers
{
  "egg": { "...": "Mica Egg JSON (schema mica-egg/1)" },
  "name": "smp-1",
  "resources": { "cpu": 100, "ramMb": 2048, "diskMb": 10240 },
  "env": { "SERVER_JARFILE": "paper.jar" },
  "ports": [{ "containerPort": 25565 }, { "containerPort": 25565, "protocol": "udp" }],
  "start": true
}
→ 201 { "id": "<container id>", "name": "smp-1", "network": "mica-smp-1",
        "ports": [{ "containerPort": 25565, "protocol": "tcp", "hostPort": 32768 }] }
```

- `resources.cpu` tính theo phần trăm (100 = 1 core, như Pterodactyl).
- `ports[].hostPort` bỏ trống = Docker cấp cổng ngẫu nhiên. Cổng TCP
  đầu tiên thành env `SERVER_PORT` (nếu env chưa đặt), `SERVER_IP=0.0.0.0`.
- `image`/`imageLabel` chọn image trong egg (mặc định image đầu tiên).
- Quota disk (`StorageOpt`) chỉ bật khi `MICA_AGENT_DISK_QUOTA=1` vì
  cần overlay2 trên xfs có pquota; response báo `diskQuotaEnforced`.

## Chạy

```sh
MICA_AGENT_TOKEN=$(openssl rand -hex 32) \
MICA_AGENT_PORT=9710 \
MICA_AGENT_DATA_DIR=/var/lib/mica-agent/servers \
bun agent/agent.ts
```

| Biến môi trường | Mặc định | Ý nghĩa |
|---|---|---|
| `MICA_AGENT_TOKEN` | (bắt buộc, ≥32) | Token từng node |
| `MICA_AGENT_PORT` / `MICA_AGENT_HOST` | `9710` / `0.0.0.0` | Địa chỉ nghe (đặt sau HTTPS reverse proxy) |
| `MICA_AGENT_DATA_DIR` | `/var/lib/mica-agent/servers` | Thư mục chứa server + `.meta/` |
| `MICA_DOCKER_SOCKET` | `/var/run/docker.sock` | Docker unix socket |
| `MICA_AGENT_DISK_QUOTA` | tắt | `=1` bật StorageOpt quota disk |
| `MICA_AGENT_EGRESS_SHAPING` | tắt | `=1` bật shaping egress code/tool (tc HTB qua IFB, fallback nft limit). Cần CAP_NET_ADMIN + iproute2 (`tc`/`ip`/`nsenter`) hoặc nftables; thiếu thì no-op có ghi lý do, panel vẫn giám sát quota theo phút. Chỉ bật sau khi verify trên node thật (xem `docs/code-hosting.md`) |
| `MICA_DOCKER_HTTP` | tắt | Chỉ để test với mock Engine API |
| `MICA_AGENT_WAKE_PROXY` | tắt | `=1` bật wake-on-join proxy trên node (cần panel `MICAHOST_WAKE_MODE=node`, mở firewall cổng nghe — mặc định 25565/tcp — và SRV hostname trỏ về node). Agent chỉ trả MOTD ngủ + xin panel đánh thức qua callback ký HMAC; panel không liên lạc được thì kick fail-closed, không tự start container |
| `MICA_AGENT_WAKE_HOST` | `0.0.0.0` | Địa chỉ nghe của wake proxy |

## Test

```sh
bun test agent/                     # unit: egg/spec/path/stats/logs + egress + wake proxy (mock panel)
bun agent/smoke-test.ts             # e2e với mock Docker (xem đầu file)
```

## Giới hạn hiện tại
- Startup chạy qua `/bin/sh -c` (entrypoint của image bị bỏ qua, biến
  `$STARTUP` vẫn được đặt). Image yolk Pterodactyl chạy được nhưng
  không có bước chuyển user của entrypoint yolk.
- Install script của egg chạy một lần lúc tạo (marker `.mica-installed`)
  trong container installer riêng, thư mục server tại `/mnt/server`;
  `configFiles` áp dụng dạng `key=value`/`key: value` cho file đã có
  (parser json/xml đầy đủ của PTDL chưa hỗ trợ). Stop/restart gửi
  `stopCommand` của egg qua stdin trước, chờ tối đa 10s rồi mới Docker
  stop. Chưa backup/health-check.
- Agent nghe HTTP thuần: production phải đặt sau HTTPS (reverse proxy)
  hoặc mạng riêng; token là lớp xác thực duy nhất.

## Lộ trình
1. Agent chủ động kết nối về Mica (node sau NAT không cần mở cổng).
2. Health check + backup paths của egg.
3. Ký số egg + cập nhật agent tự động có xác minh.
