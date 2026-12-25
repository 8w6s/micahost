# Mica Agent

Phần mềm chạy trên node cấp phát (Oracle free tier, VPS, máy nhà).
Mica (storefront/panel) chạy một nơi, node chạy một nơi:

```
Khách -> Mica Panel -> HTTPS + token từng node -> Mica Agent -> Docker (unix socket, không mở ra mạng)
```

Agent là một file duy nhất (`agent.ts`, chạy bằng Bun) — node chỉ cần
file này + Docker. Nó thực thi **Mica Egg** (`docs/mica-egg.md`): pull
image của egg, tạo container với startup đã thay biến `{{VAR}}`, quota
RAM/CPU/pids, `CapDrop ALL` + cap tối thiểu, `no-new-privileges`, log
rotation 10m×3, network riêng `mica-<name>` (fallback bridge mặc định
nếu daemon không hỗ trợ networks API), thư mục server riêng bind-mount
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

## API

| Method | Đường dẫn | Mô tả |
|---|---|---|
| GET | `/v1/health` | Ping Docker + CPU/RAM/disk của node |
| POST | `/v1/servers` | Tạo server từ egg (xem dưới) |
| GET | `/v1/servers/:id` | Trạng thái, cổng host (id = container id hoặc tên) |
| DELETE | `/v1/servers/:id?keepFiles=1` | Dừng + xóa container/network; `keepFiles=1` giữ thư mục |
| POST | `/v1/servers/:id/power` | `{action: start\|stop\|restart\|kill}` |
| GET | `/v1/servers/:id/logs?tail=200` | Logs (đã gỡ khung multiplex, cap 256KB) |
| GET | `/v1/servers/:id/stats` | CPU %, RAM, network, pids (rút gọn) |
| GET | `/v1/servers/:id/files?path=.` | Liệt kê thư mục trong server |
| GET | `/v1/servers/:id/files/content?path=...` | Đọc file (cap 1MB) |
| PUT | `/v1/servers/:id/files/content?path=...` | Ghi file raw body (cap 1MB, atomic) |

Endpoint cũ `/v1/containers/:id/{start,stop,restart,kill,logs}` và
`GET /v1/containers/:id` vẫn giữ để tương thích; code mới dùng
`/v1/servers/*`.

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
| `MICA_DOCKER_HTTP` | tắt | Chỉ để test với mock Engine API |

## Test

```sh
bun test agent/agent.test.ts        # unit: egg/spec/path/stats/logs
bun agent/smoke-test.ts             # e2e với mock Docker (xem đầu file)
```

## Giới hạn hiện tại
- Startup chạy qua `/bin/sh -c` (entrypoint của image bị bỏ qua, biến
  `$STARTUP` vẫn được đặt). Image yolk Pterodactyl chạy được nhưng
  không có bước chuyển user của entrypoint yolk.
- Chưa chạy install script của egg, chưa có console-command qua stdin
  (container đã mở OpenStdin/AttachStdin sẵn), chưa backup/health-check.
- Agent nghe HTTP thuần: production phải đặt sau HTTPS (reverse proxy)
  hoặc mạng riêng; token là lớp xác thực duy nhất.

## Lộ trình
1. Agent chủ động kết nối về Mica (node sau NAT không cần mở cổng).
2. Install script + health check + backup paths của egg.
3. Ký số egg + cập nhật agent tự động có xác minh.
