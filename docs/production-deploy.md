# Đưa Micahost vào production để bán (image + runbook)

Đường ngắn nhất từ code hiện tại tới nhận tiền thật: **1 image Docker**
(panel: Astro SSR + Elysia API + SQLite trên volume) sau **Caddy TLS**,
**1 node OVH Rise-Game-1 Singapore** chạy Docker + Mica Agent. Thứ tự +
cổng kiểm tra: `docs/launch-checklist.md`. Chi tiết panel/node/backup:
`docs/deploy.md`. Mua node: `docs/ovh-source.md`. File này không lặp lại
chúng — nó chốt (1) verdict Gocker, (2) image/compose, (3) runbook thực
thi khi chủ shop duyệt, (4) SePay live, (5) việc pháp lý còn chờ quyết.

## 1. Gocker (boracomet/gocker) — verdict: CHƯA adopt cho production

Nghiên cứu 2026-12-26 (ngày truy cập mọi nguồn dưới đây). Ý tưởng gốc:
"triển khai 1 image Gocker có micahost runtime là xong" — cổng: hợp mới thêm.

### Bằng chứng

| Khía cạnh | Thực tế kiểm chứng |
|---|---|
| Tuổi/maturity | Repo tạo **2026-12-22** — 4 ngày tuổi lúc nghiên cứu; 8 release, bản mới nhất dòng **0.3.x/0.4** (v0.3.3 ngày 25/12), 654 commit, 233 star, 10 fork. Chưa có 1.0, chưa qua một chu kỳ vận hành thật nào được ghi lại. |
| Phạm vi | Một binary Go làm PaaS đầy đủ kiểu Coolify/Dokploy: deploy Git, domain/TLS tự động, multi-server qua SSH, firewall, backup S3, migration từ Coolify/Dokploy, thuê server hộ, terminal trình duyệt, roles/2FA/OIDC, AI key. Phạm vi rất rộng so với tuổi 4 ngày — bề mặt lỗi/bảo mật chưa được thử thách. |
| Bảo mật | Điểm tốt: panel mặc định chỉ nghe `127.0.0.1:7878`, vào qua SSH tunnel/WireGuard; 2FA/passkey/OIDC; secret mã hóa; SECURITY.md báo cáo riêng. Điểm rủi ro: cài bằng `curl … \| sudo sh`, chạy như system service (root), giữ Docker socket + cổng 80/443 + firewall của máy; tự cập nhật từ GitHub Releases (có rollback khi bản mới không start). Tức là một tiến trình root 4 ngày tuổi nắm toàn quyền máy bán hàng. |
| Docker/Podman | Cần Docker hoặc Podman cho app container (panel cài hộ khi bấm nút); app không container chạy trực tiếp trên máy. |
| Domain/TLS | Web server tích hợp, cert miễn phí tự renew, wildcard, tạo DNS record ở Cloudflare + 21 nhà khác. |
| Backup/update/rollback | Backup panel/app/DB hằng ngày, mã hóa lên S3, tự mở thử hằng tuần, `gocker backup/restore`; rollback app một click; tự update + tự quay lui nếu bản mới không start. Trên giấy tờ đầy đủ — chưa có lịch sử khôi phục thật ngoài tài liệu của chính dự án. |
| Tài nguyên | Tự đo (Ubuntu 24.04, Docker 28, 25/12/2026): idle ~45 MB PSS, 0 container riêng, đĩa ~50 MB — nhẹ hơn hẳn Dokploy/Coolify theo benchmark của chính họ. |
| License/cộng đồng | Apache-2.0. Cộng đồng đang ở giai đoạn viral tuần đầu (+152 star/tuần theo OSS Radar 25/12), một tác giả chính; chưa có cộng đồng vận hành lâu dài hay audit bảo mật độc lập nào tìm thấy. |

Nguồn: https://github.com/boracomet/gocker ·
https://gocker.org/docs/install/ · https://gocker.org/docs/backups/ ·
https://gocker.org/docs/security/ · https://gocker.org/docs/good-to-know/ ·
https://ossradar.net/repo/boracomet/gocker (đều truy cập 2026-12-26).

### So với docker compose + Caddy cho Micahost

- Micahost panel đã có sẵn mọi thứ Gocker sẽ thay: Caddyfile routing đúng
  2 process (`/health`, `/metrics`, `/api/catalog`, `/ws/vnc` → API; còn
  lại → web), env gate chặn boot khi cấu hình sai, backup/restore/rollback
  đã diễn tập, health/metrics token-gated. Gocker không rút ngắn đường ra
  mắt; nó thêm một lớp panel thứ hai phải học, cấu hình app 2-process +
  volume SQLite + wake mode vào mô hình app của nó, và một tiến trình
  root mới vào máy giữ tiền khách.
- Cái Micahost cần ở máy panel là nhàm chán và ổn định; cái Gocker bán là
  tiện cho nhiều app. Một shop một panel không hưởng lợi đủ để đổi rủi ro
  "phần mềm 4 ngày tuổi, 0.x, tự update" lấy.
- Node game không liên quan Gocker: node chạy Mica Agent + Docker trực
  tiếp, cổng game ephemeral — không qua PaaS nào.

**Quyết định: không adopt Gocker ở đợt mở bán đầu.** Đường production là
image + compose + Caddy ở mục 2–3 (image này cũng chính là thứ Gocker sẽ
chạy nếu sau này đổi ý — không mất công). Đánh giá lại khi Gocker đạt
1.0, có vài tháng vận hành thật + audit/issue bảo mật đã xử lý công khai;
lúc đó nó là ứng viên hợp lý cho máy panel phụ/demo, vẫn không phải node game.

## 2. Một image production

- `Dockerfile` (multi-stage, `oven/bun:1.4-slim`): build Astro → deps
  production → runtime non-root (uid 10001), `read_only` + tmpfs `/tmp`
  trong compose, healthcheck `GET /health`, test file bị loại khỏi image.
  Chứa: `dist/`, `server/`, `eggs/`, `scripts/`, `agent/` (để copy sang
  node), prod `node_modules`. **Không** chứa `.env`, DB, hay secret nào.
- Entrypoint `deploy/docker/entrypoint.sh`: chạy `env:check` (hỏng cấu
  hình là không mở cổng), rồi giám sát web (:4321) + API/schedulers
  (:3001); một process chết → giết process còn lại, thoát theo mã lỗi để
  restart policy xử lý; SIGTERM forward cho cả hai.
- Dữ liệu bền duy nhất: volume `/data` (`MICAHOST_DB=/data/micahost.sqlite`,
  backup artifact `/data/backups/files`). Mất container không mất dữ liệu;
  mất volume = mất shop → backup mục 5 là bắt buộc.
- `docker-compose.yml`: `micahost` (không publish cổng host nào, chỉ
  mạng compose nội bộ; mem 1g/cpu 2/pids 256, cap drop ALL,
  no-new-privileges, log rotate 20m×5) + `caddy` (80/443 + HTTP/3,
  `deploy/docker/Caddyfile`, cert volume riêng). Panel host **không cần**
  Docker socket và không chạy container khách — việc đó ở node OVH.

Trạng thái kiểm chứng (2026-12-26): VM dev không có Docker/Podman nên
image **chưa được build trong container**. Đã kiểm chứng tĩnh (YAML
compose parse OK, entrypoint `sh -n` OK, rà Dockerfile theo checklist
hadolint: pin tag major.minor, non-root, healthcheck, không secret,
layer cache theo lockfile) và chạy **đúng entrypoint production** trên
DB trống ngoài container: env:check exit 0, tạo admin, web 200, API
`/health` ok mode production, catalog rỗng (toàn nháp), đăng nhập admin,
`/admin/launch/` hiện 4 mục chặn đúng kỳ vọng, SIGTERM tắt sạch cả hai
process; idle RSS ~138 MB tổng hai process (62 MB API + 77 MB web).
Việc còn phải làm trên máy có Docker trước khi tin image: mục 3 bước 2.

## 3. Runbook thực thi (khi chủ shop duyệt — không bước nào tự tiêu tiền)

### Bước 0 — Cổng cứng: chỉ mua node khi tiền đã thu + stock Singapore cùng đạt

Node đầu Rise-Game-1 Singapore ~US$72/tháng + US$72 cài đặt (chưa thuế,
`docs/ovh-source.md` mục 1). Cổng cũ "~60–70% cam kết gồm waitlist
chưa trả" đã bỏ (quá lạc quan, rà soát 2026-12-28). Chỉ đặt khi đồng
thời: **(1) tiền ĐÃ THU thật** (hóa đơn dịch vụ/buổi đã trả, chưa
hoàn; nạp ví/waitlist/quan tâm không tính) ≥ ngưỡng % tiền mặt tháng
đầu gồm setup — đề xuất 100% = 3.816.000₫ chưa thuế, ngưỡng cuối +
thuế % chờ chủ shop duyệt (`commitment_gate_config_v1`); **(2) stock
Singapore orderable** theo stock watch Admin → Checklist ra mắt
(KS-GAME-sgp/RISE-GAME-1-sgp, API công khai OVH; 2026-12-28 cả hai
`unavailable`). Chưa đạt thì panel vẫn deploy được, catalog để nháp,
chưa hứa ngày mở bán, không quảng cáo ping Singapore như đã có sẵn.
Readout tách rõ tiền đã thu / tiền mặt tháng đầu / % / còn thiếu khỏi
nhu cầu tham khảo (waitlist + quan tâm quy đổi tháng bảo thủ: buổi =
4 buổi 3h/tháng, giờ chơi = 30 giờ/tháng, trần bằng giá tháng; kèm số
lượt/khách, tách theo gói, loại nhu cầu chặn giấy phép). Quan tâm
**không phải tiền cam kết** (chưa thu tiền, không giữ slot, rút bất cứ
lúc nào, tối đa 3 gói/tài khoản). Slot gói tháng đợt đầu cap theo RAM
vật lý node đích (32GB → cap 8,4GB ≈ 2 slot 4GB). Fallback ladder khi
hết stock + max wait + hoàn tiền cọc: quyết định 🟡 ở
`docs/launch-checklist.md` mục 0, chưa chốt thì không nhận cọc có hứa
hoàn. Danh sách quan tâm chỉ admin thấy, không hiện số công khai. Khi
node bật và gói được xuất bản, hệ thống báo người quan tâm một lần
(trong tài khoản + email nếu SMTP sẵn sàng, chưa có SMTP thì ghi
mock) kèm link đặt hàng thường — không tự trừ tiền. Waitlist vẫn là hàng tràn quota khi gói tháng đã mở bán mà
hết slot.

### Bước 1 — Panel host (Oracle free tier hoặc VPS nhỏ gần VN)

```sh
# Ubuntu 22.04/24.04, SSH key only. Cài Docker Engine + compose plugin
# theo docs.docker.com (không dùng script lạ), rồi:
git clone <repo micahost> && cd micahost   # hoặc scp tarball release
cp deploy/docker/.env.example .env && chmod 600 .env
# Sinh secret TRÊN HOST, điền vào .env (không commit, không gửi qua chat):
openssl rand -hex 32   # MICAHOST_CONFIG_ENCRYPTION_KEY (giữ suốt đời DB)
openssl rand -hex 32   # MICAHOST_SESSION_SECRET
openssl rand -hex 32   # MICAHOST_WAKE_LINK_SECRET, HEALTH/METRICS token
# Điền MICAHOST_DOMAIN + MICAHOST_ORIGIN=https://<domain> khớp nhau.
```

DNS: A/AAAA domain (+ `www`) → panel host. Qua Cloudflare thì SSL
Full (strict) + `MICAHOST_TRUST_CLOUDFLARE=1`; không qua thì để 0 và
Caddy tự xin cert (cần 80/443 mở ra internet).

### Bước 2 — Build + boot + kiểm chứng image lần đầu

```sh
# Pin digest base image rồi build đúng digest đó:
docker buildx imagetools inspect oven/bun:1.4-slim   # lấy sha256:…
export MICAHOST_IMAGE_TAG=$(git rev-parse --short HEAD)
docker compose build --build-arg BUN_IMAGE=oven/bun:1.4-slim@sha256:<digest>
docker compose up -d
docker compose ps            # micahost healthy, caddy up
docker compose logs -f micahost   # env-check ok, không demo/test flag
curl -fsS https://<domain>/health
bun run smoke -- https://<domain>   # hoặc scripts/smoke-prod.ts trên host
```

Tạo admin đầu tiên (mật khẩu ≥12 ký tự, không chứa từ phổ biến; qua env,
không qua argv), rồi xóa biến khỏi môi trường:

```sh
docker compose exec -e MICAHOST_ADMIN_PASSWORD='<mật khẩu mạnh>' \
  micahost bun run server/create-admin.ts admin@<domain>
```

Kiểm chứng khóa demo: `/panel/demo/`, `/panel/servers/demo/`, `/ui-kit/`
trả 404 khi chưa đăng nhập; catalog công khai rỗng cho tới khi xuất bản.

OTP quản trị bắt buộc: cấu hình SMTP **trước** lần đăng nhập admin đầu
tiên — admin/nhân sự luôn phải nhập mã OTP gửi qua email để vào khu vực
quản trị (lần đầu là đăng ký xác thực email), SMTP chưa sẵn sàng thì bị
chặn fail-closed. Mất hộp thư: quản trị tối cao khác reset trong
Admin → Nhân sự; admin duy nhất mất hộp thư thì break-glass trên shell
máy chủ (`MICAHOST_ADMIN_OTP_RESET_CONFIRM=1 bun run admin:otp-reset --
<email-admin> [email-moi]`); SMTP hỏng toàn bộ thì kill-switch tạm
`MICAHOST_ADMIN_OTP_EMERGENCY_DISABLE=1` trong env máy chủ (ghi audit,
gỡ ngay khi mail hoạt động lại). Chi tiết: `docs/launch-checklist.md`
mục 3.

### Bước 3 — Node OVH (chỉ sau duyệt ngân sách ở bước 0)

Theo `docs/ovh-source.md` mục 3 + `docs/deploy.md` mục 3–4. Tóm tắt
cổng: chủ shop tự tạo tài khoản OVH subsidiary Singapore + thanh toán →
bật `MICAHOST_ENABLE_INFRA=1` (restart panel) → API key quyền tối thiểu
→ kiểm tra tồn kho SGP + giá cuối gồm thuế khớp ngân sách → bật
`MICAHOST_OVH_ALLOW_ORDER=1` **chỉ trong lúc đặt** → provisioning tới
bootstrap → chạy script bootstrap trên node (Docker + Mica Agent sau
Caddy TLS, token riêng 32+) → đăng ký node, health xanh → **tắt lại
`MICAHOST_OVH_ALLOW_ORDER`**. Firewall node: 22 (IP quản trị), 443 chỉ
IP panel, cổng game ephemeral 32768–60999 tcp+udp, wake 25565/tcp khi
`MICAHOST_WAKE_MODE=node` + `MICA_AGENT_WAKE_PROXY=1`; Docker API
2375/2376 cấm tuyệt đối. Bật Game DDoS Protection theo game/port bán ra.

### Bước 4 — Giá, quota, xuất bản

Admin → Mã giảm giá & giá: lưu cấu hình giá đã duyệt 2026-12-26 một lần
(preset "Giá đã duyệt 26/12/2026" cho DB cũ). Admin → Xuất bản & quota:
quota khớp RAM node thật (mặc định giả định 32 GB/30%), pin image gói
sẽ bán (`docs/image-pinning.md`; đã pin 13/13 image gồm yolks
2026-12-26, cổng pin vẫn chặn image trôi mới), xuất bản subset bán
được theo giấy phép ở mục 7 (đợt đầu có thể hẹp hơn: Minecraft +
Factorio/Garry's Mod + code). Mở storefront như
khách kiểm tra giá + đặt thử tới bước thanh toán.

### Bước 5 — Backup/restore drill + update/rollback

Backup DB hằng ngày bằng script host (cron), không gõ tay: nó snapshot
trong container (VACUUM INTO, panel đang chạy vẫn an toàn), copy ra
host + manifest sha256, chạy hook offsite trên bản host, prune 14 ngày
cả host lẫn volume:

```sh
# crontab host: 15 3 * * * cd /opt/micahost && deploy/docker/backup.sh >> /var/log/micahost-backup.log 2>&1
deploy/docker/backup.sh   # chạy tay lần đầu, kiểm tra file + offsite
# Verify một bản bất kỳ (không chạm DB thật):
docker compose run --rm --no-deps -v "$PWD/backups:/restore-in:ro" micahost \
  bun run server/restore.ts /restore-in/<file>.sqlite --verify-only
```

Restore thật (DB hỏng / volume mới): **dừng panel trước** — restore
dưới panel đang chạy để lại handle SQLite trỏ vào file cũ. Entrypoint
cho lệnh one-off đi qua nguyên vẹn (không boot panel), nên:

```sh
docker compose stop micahost
docker compose run --rm --no-deps -v "$PWD/backups:/restore-in:ro" micahost \
  bun run server/restore.ts /restore-in/<file>.sqlite --force
docker compose up -d && bun run smoke -- https://<domain>
```

`--force` tự snapshot DB hiện tại thành `<db>.pre-restore-<stamp>`
trên volume; volume trắng tinh thì bỏ `--force`. Ba thứ phải đi cùng
bản backup DB mới khôi phục được shop: (1) `.env` **cùng**
`MICAHOST_CONFIG_ENCRYPTION_KEY` (settings/token đã mã hóa trong DB
chỉ mở bằng khóa đó — sao lưu `.env` mã hóa riêng age/gpg, không chung
tarball thường), (2) artifact file game/code ở `/data/backups/files`
trên volume (hook offsite của scheduler lo phần này; mất volume mà
chưa offsite là mất artifact), (3) image tag tương ứng. Giữ 14 ngày
local + 8 tuần/6 tháng offsite (`docs/deploy.md` mục 5).

Update: backup DB trước (`deploy/docker/backup.sh`) → `git pull`
(hoặc tarball mới) → `MICAHOST_IMAGE_TAG=<sha mới> docker compose
build` → `docker compose up -d` → smoke. Rollback code:
`MICAHOST_IMAGE_TAG=<sha cũ> docker compose up -d` (giữ ít nhất 2 tag
gần nhất, đừng prune vội). Migration là **forward-only, cộng dồn**
(thêm bảng/cột, không đổi nghĩa cột cũ) nên rollback code trên DB đã
migrate giữ nguyên đơn/thanh toán phát sinh; chỉ restore DB khi hỏng
thật. Ngoại lệ có chủ đích: khi một bản phát hành bump
`DB_SCHEMA_VERSION` (schema mà code cũ không đọc được), code cũ
**từ chối boot** trên DB đó thay vì chạy migration cũ lên schema mới
— lúc đó hoặc deploy lại bản mới, hoặc restore bản backup
pre-update. Vì vậy backup trước update là bắt buộc, không phải tùy chọn.

### Bước 6 — Monitor/log

Uptime monitor ngoài trỏ `https://<domain>/health` (alert non-200 hoặc
`"status":"degraded"`), scrape `/metrics` bằng `MICAHOST_METRICS_TOKEN`
nếu có Prometheus (`docs/deploy.md` mục 6). Log JSON một dòng/object ra
stdout → `docker compose logs`; rotation 20m×5 đã đặt cho cả hai
service trong compose. Ba alert tối thiểu phải đặt trước mở bán
(lệnh kiểm tra chính xác; ngưỡng chi tiết ở `docs/deploy.md` mục 6):

```sh
# 1) Health down/degraded (monitor ngoài mỗi 1-5 phút, alert non-200
#    hoặc body chứa "status":"degraded"; degraded gồm đĩa thấp,
#    scheduler trễ, node agent down/degraded/stale):
curl -fsS https://<domain>/health
# 2) Đĩa panel sắp đầy (health tự degraded <10%/<2GB, error 503
#    <3%/<512MB; kiểm tra tay trên host):
df -h / && docker system df
# 3) Backup DB cũ quá 26 giờ (cron hằng ngày hỏng im lặng) — chạy
#    trên host, exit khác 0 = alert:
find backups -name 'micahost-*.sqlite' -mmin -1560 | grep -q . \
  || echo 'ALERT: no fresh DB backup in 26h'
```

Thêm nếu có Prometheus: node agent down >5 phút, backup/webhook thất
bại, 5xx tăng (PromQL mẫu ở `docs/deploy.md` mục 6). Checklist ra mắt
cũng tự cảnh báo khi backup service thành công gần nhất quá 48 giờ.

## 4. Trạng thái sellable trên DB trống (diễn tập lại 2026-12-27)

Entrypoint production + DB mới + SePay env giả đã điền: **3 mục chặn**
ở `/admin/launch/` — (1) chưa xuất bản gói game (57 nháp, 36 bị chặn
quota/RAM/giấy phép), (2) chưa xuất bản gói code (50 nháp), (3) chưa
có node game; cổng thanh toán đã xanh nhờ SePay env-only. Chưa điền
SePay thì thêm mục chặn cổng thanh toán (4 mục như smoke 2026-12-26).
Tổng seed 113 nháp (thêm 3 VPS + 3 web), 0 gói bật sẵn, pin đủ 13/13
image. Diễn tập refresh sau rà soát giấy phép + giá (2026-12-27, bảng
đầy đủ ở launch-checklist.md): interest sellable/demand-only/held →
publish chặn giấy phép atomic (override không mở) → quota override
12GB → xuất bản 13 game ≤8GB + 50 code → node fake-agent + quota →
**0 mục chặn** (10 sẵn sàng, 7 cảnh báo, 3 thủ công) → order Minecraft
75k + code Mini 9k qua webhook giả → provision/panel → buổi Factorio
promo 4k chia 2 qua QR → gate cam kết 84.000₫, interest demand-only
Terraria 55.000₫ loại khỏi cổng → smoke 11/11. Không blocker code mới.
Diễn tập launch2 refresh trước đó (2026-12-26,
bảng đầy đủ ở launch-checklist.md) đi hết đường: lưu giá preset →
interest → xuất bản subset 3 gói → đăng ký node → quota → **0 mục
chặn** → order/webhook/provision/panel → .micasnap export → hết hạn
cửa sổ 7 ngày → chấm dứt → thuê lại import (ngay + xếp hàng) →
backup/restore → smoke 11/11, trên fake agent + SePay env giả. Vòng
này sửa 1 blocker thật: SePay chỉ-bằng-env từng bị cài đặt DB rỗng
che mất tài khoản (mục 5). Đây vẫn là trạng thái đúng thiết kế:
không bán được gì cho tới khi chủ shop chốt domain/host, SePay thật,
node thật và bấm xuất bản; test tiền thật khoản nhỏ là bước thủ công
bắt buộc (mục 5).

## 5. SePay/VietQR live-mode checklist

Cần tài khoản SePay thật của chủ shop (Muse không đăng ký thay):

- [ ] Tài khoản ngân hàng nhận tiền đã liên kết trong SePay; lấy
  `SEPAY_BANK_CODE` (mã ngân hàng, vd `ICB`), `SEPAY_ACCOUNT_NUMBER`,
  `SEPAY_ACCOUNT_NAME` đúng tên chủ tài khoản.
- [ ] Đặt 4 biến bắt buộc + `SEPAY_MEMO_PREFIX=MH` trong `.env`
  (hoặc Admin → Cài đặt thanh toán; env là đường production khuyến nghị).
  Env-only đã diễn tập xanh trên DB trống (launch2 refresh): cổng
  thanh toán sẵn sàng + checkout mở chỉ với env, không cần lưu cài
  đặt trong Admin; ngược lại admin tắt tường minh trong DB vẫn thắng
  env. Đổi tài khoản nhận tiền thì sửa env + restart panel.
  `SEPAY_WEBHOOK_TOKEN` tự sinh 16+ ký tự (khuyến nghị 32 hex như secret
  khác) — đây là xác thực duy nhất của webhook.
- [ ] Khai webhook ở my.sepay.vn: `POST https://<domain>/api/payments/sepay/webhook`,
  header `Authorization: Apikey <SEPAY_WEBHOOK_TOKEN>`.
- [ ] `MICAHOST_ALLOW_SEPAY_TEST=0` (env:check chặn nếu bật ở production).
- [ ] Admin → Checklist ra mắt mục Cổng thanh toán xanh.
- [ ] **Test tiền thật khoản nhỏ nhất**: tự mua gói rẻ nhất, chuyển đúng
  số tiền + memo VietQR hiển thị (mã hóa đơn `MICA-…`), xác nhận webhook
  tự kích hoạt, hóa đơn/email đúng; hoàn tiền vào ví trong Admin.
- [ ] Test biên: sai memo/thiếu tiền → không tự kích hoạt, khoản tiền
  vào hàng đối soát admin (reconciliation hold) chứ không biến mất;
  webhook gửi lại → idempotent theo external id, không cộng hai lần;
  memo chứa 2 hóa đơn → hold đối soát tay; chuyển ra (`transferType=out`)
  và số tiền ≤0 bị bỏ qua; sai số tài khoản nhận → hold
  `account_mismatch`. Tất cả đã có trong `server/payments.ts`
  (`processSepayWebhook`) và test kèm theo.
- [ ] Khi webhook lỗi hàng loạt: gỡ xuất bản để ngừng đơn mới, duyệt tay
  hóa đơn tiền đã vào; không bật cờ test trên production để debug.

## 6. Pháp lý/hỗ trợ tối thiểu — chờ chủ shop quyết

Đã có và đã link ở footer mọi trang: `/terms/`, `/privacy/`, `/refund/`,
`/sla/`, `/contact/`, `/status/`. Hai quyết định **không tự chốt**:

- 🟡 **Số dư ví không rút tiền mặt**: chính sách hoàn tiền hiện hành
  hoàn vào ví; câu chữ "số dư ví không quy đổi/rút thành tiền mặt" có
  ghi rõ vào terms/refund không, và có ngoại lệ nào (đóng shop, lỗi hệ
  thống) không — chủ shop chốt trước khi nhận tiền thật.
- 🟡 **Trang SLA**: giữ trang SLA công khai (hứa uptime/bồi thường) hay
  gỡ/đổi thành mục tiêu vận hành không cam kết trong đợt đầu, khi chưa
  đo ping VN→SGP và chưa có lịch sử uptime node thật. Khuyến nghị: hạ
  xuống cam kết mềm đợt đầu, nâng khi có số liệu.

Ngoài ra vẫn chờ quyết ở `docs/launch-checklist.md` mục 0: domain +
Cloudflare, panel host, tài khoản/ngân sách OVH, SMTP, backup offsite,
email làm rõ Modrinth. Push/merge GitHub đã chốt: push mỗi phần xong
+ merge `main`; CI chỉ chạy trên push/PR vào `main`, deploy từ mốc
`main` đã xanh CI.

## 7. Diễn tập first-sale (prod2, 2026-12-26) + click-path operator

Diễn tập trên DB throwaway (seed fresh → lưu giá đã duyệt → xuất bản
subset → mở storefront như khách). **Publishable tính lại
2026-12-27 sau hai vòng rà soát giấy phép GSP** (`docs/licensing.md`,
test `server/bughunt-24.test.ts` khóa số này): chỉ **7 egg game bán
được** (Factorio `allowed`; Minecraft Paper/Modded/Bedrock, Rust,
Garry's Mod, Project Zomboid `allowed-conditions`) = **21/57 gói
game**. Trong đó **13 gói ≤8GB xuất bản không cần override** (giá
55–169k/tháng, image đã pin: Minecraft Paper 3/6GB, Modded 6GB,
Bedrock 4/6GB, Rust 8GB, Project Zomboid 8GB, Garry's Mod 2/4/8GB,
Factorio 2/4/8GB) + code **50/50 gói** (10 egg ×
Free/Mini/Standard/Plus/Pro 0/9/19/39/69k; free pool 5% node = 1,6GB
≈ 6 gói Free). **8 gói bán được còn lại (10–16GB)** chỉ xuất bản khi
admin ghi lý do override quota (quota tháng 30% = 8,4GB nên đặt tháng
vẫn chờ slot/waitlist tới khi node/quota lớn hơn). **36 gói còn lại
bị chặn cứng giấy phép** (Valheim/ARK Evolved/7 Days to Die/V Rising
chờ đồng ý văn bản; Terraria/Core Keeper/Palworld/Satisfactory chưa
xác nhận quyền bán; FiveM/CS2/DayZ/Sons of the Forest đang giữ) —
không override nào mở được, gồm cả preset Palworld 32GB. Con số
"28 gói" của diễn tập 2026-12-26 (trước rà soát giấy phép, gồm
Terraria/Valheim/Palworld…) đã hết hiệu lực: chọn subset đó hôm nay
sẽ bị `bulkPublish` chặn atomic. Diễn tập cũ đã xuất bản 28 game +
25 code (5 egg code), catalog/game/code/order hiện giá thật
(360₫/h + trần 95k cho 4GB, code từ 9k), DB fresh không có sản phẩm
DEMO/tài khoản seed/gói nào bật sẵn.

Click-path từ DB production trống tới buổi bán đầu tiên (chi tiết
từng bước ở mục 3 + `docs/launch-checklist.md`, không lặp lại):

1. Deploy panel (mục 3 bước 1–2) → tạo admin đầu tiên → đăng nhập,
   kiểm `/admin/launch/` còn đúng các mục chặn kỳ vọng.
2. Admin → Mã giảm giá & giá: lưu cấu hình giá đã duyệt (preset
   "Giá đã duyệt 26/12/2026" nếu DB cũ) → Admin → Xuất bản & quota:
   quota khớp node thật, xuất bản subset trên (đợt đầu có thể hẹp
   hơn: Minecraft + Factorio/Garry's Mod + code; Terraria/Valheim
   đang chặn giấy phép, chỉ nhận interest demand-only), location
   Singapore.
3. Điền SePay env + khai webhook (mục 5) → mục Cổng thanh toán xanh.
4. Cổng cứng mục 3 bước 0: tiền đã thu đạt ngưỡng tiền mặt tháng đầu
   (Admin → Xuất bản & quota; readout 60–70% cũ chỉ tham khảo) **và**
   stock Singapore orderable mới đặt node OVH (bước 3),
   đăng ký Mica Agent, node health xanh, tắt lại cờ đặt hàng.
5. Backup + restore drill (bước 5), smoke từ máy ngoài, demo route
   404 khi chưa đăng nhập.
6. Test tiền thật khoản nhỏ nhất (mục 5): mua gói rẻ nhất bằng tài
   khoản khách của mình → webhook kích hoạt → server dựng trên node
   → vào game được → hoàn tiền vào ví. Xanh hết mới công khai link;
   bán thử nhóm nhỏ/waitlist trước (launch-checklist mục 10).
7. Kiểm tra vòng đời mang đi trên tài khoản của mình: panel → Sao lưu
   xuất `.micasnap` được khi active; hết hạn có cửa sổ tải 7 ngày +
   đếm ngược; thuê lại cùng egg nhập file (xếp hàng khi đang cấp
   phát) — chính sách ở launch-checklist.md, chi tiết `docs/micasnap.md`.

## 8. Diễn tập deploy/ops (prod3, 2026-12-26)

Chạy đúng entrypoint production ngoài container (VM dev không có
Docker) trên DB/volume throwaway, env production, cổng web 14321/API
13001. Seed: admin + khách đăng ký qua HTTP, xuất bản thật bằng
`bulkPublish` 28 game ≤8GB + 10 code (catalog công khai hiện 36 —
2 gói code Free giá 0 không vào `/api/catalog`; số 28 là của diễn
tập trước rà soát giấy phép — subset hôm nay xem mục 7),
ví 250.000₫, 1 đơn + hóa đơn + service active.

| Diễn tập | Kết quả | Thời gian |
|---|---|---|
| Boot volume trống (env:check → web+API healthy) | health `ok` mode production | 5,3s |
| Backup DB lúc panel đang chạy (`server/backup.ts`) | 729.088 byte, integrity ok, 49 bảng | 0,13s |
| Restore vào volume trắng + boot + verify | admin/khách đăng nhập được, catalog 36, đơn/service/ví nguyên vẹn, integrity ok | restore 0,18s, boot 0,65s |
| Update → rollback code trên cùng volume | bản trước (2412e5d) boot trên DB bản mới: login + catalog 36 + đơn nguyên vẹn; quay lại bản mới OK; DB stamp schema mới hơn bị code cũ từ chối boot | boot ~1,2s mỗi chiều |
| Agent handshake local (không Docker) | 401 khi thiếu token; có token trả `mica-agent/0.5`, protocol 1, features đủ, `ok:false` đúng vì Docker socket vắng; RSS ~32MB | — |
| Monitoring | `/health` public chỉ số đếm, token mở deep check (DB/disk/8 scheduler ok); `/metrics` + `/api/metrics` 401 không token, 200 có token; log JSON; rotation compose 20m×5 cả hai service | — |

Gap tìm thấy và đã sửa trong vòng này: entrypoint nuốt mọi argument
nên `docker compose run … restore` sẽ boot panel thay vì restore
(giờ one-off command đi qua nguyên vẹn, SIGTERM thoát 0); chưa có
script backup/cron cho đường compose (thêm `deploy/docker/backup.sh`,
test bằng stub docker: exec → cp ra host → manifest → offsite hook →
prune); bootstrap node chỉ tải `agent.ts` mà thiếu `wake-proxy.ts`
(agent crash-loop), health check một phát dễ báo lỗi giả, chạy lại
script không restart agent nên token mới không nạp, token ghi file
trước khi chmod (giờ umask 077 + validate token + restart + retry
health 30s + comment firewall/cổng); boot không chặn DB schema mới
hơn bản build (giờ fail-closed); checklist backup-success xanh vĩnh
viễn sau một lần thành công (giờ cảnh báo khi quá 48 giờ).

Chưa diễn tập được trên VM này (cần máy có Docker/node thật, trước
mở bán): build image + `docker compose up` thật, Caddy TLS thật,
bootstrap script trên node OVH thật (mới kiểm tra tĩnh `bash -n`,
không có shellcheck trên VM), dựng server game thật trên node.
Quyết định Wine (V Rising/Sons): `docs/image-pinning.md` mục cuối.

## 9. Hỗ trợ đợt bán đầu — checklist phản hồi operator (prod5)

Đường liên hệ đã có sẵn, không cần kênh ngoài: footer mọi trang công
khai → `/contact/` (email chỉ hiện khi `MICAHOST_SUPPORT_EMAIL` (hộp thư hỗ trợ có người đọc, không phải địa chỉ From/no-reply) đã cấu
hình thật, không bịa địa chỉ) + ticket trong Khu vực khách hàng
(`/customer/support/new/`, gắn sẵn dịch vụ/hóa đơn khi bấm từ trang
dịch vụ, panel hoặc hóa đơn). Admin thấy ticket mới ở badge số ticket
đang mở cạnh mục Hỗ trợ trong sidebar (mọi màn admin), thẻ "Ticket
đang mở" ở Tổng quan và hàng đợi Cần xử lý (`/admin/support/?status=open`).
Mỗi ca dưới đây: trả lời trong ticket trước, ghi audit khi thao tác
tiền/node, không hứa ngoài chính sách đã đăng (`/refund/`, `/sla/`).

- [ ] **Hoàn tiền 72h (đơn đầu)**: xác nhận hóa đơn là đơn đầu + còn
  trong 72 giờ từ lúc thanh toán (Admin → Hóa đơn); hoàn về ví bằng
  nút hoàn tiền trên hóa đơn (`refund-to-wallet`, ghi lý do), buổi đã
  chơi không hoàn, gói buổi dùng dở chỉ hoàn phần chưa dùng — đúng
  chữ ở `/refund/` + `docs/pricing.md`. Lỗi thuộc Micahost trong
  7 ngày cũng theo `/refund/`. Xong: trả lời ticket kèm số tiền ví đã
  cộng; khách muốn tiền mặt thay vì ví → chờ quyết định chủ shop ở
  mục 6, không tự hứa.
- [ ] **Tiền kẹt / stranded payment hold**: khách chuyển tiền mà hóa
  đơn chưa kích hoạt (sai memo, thiếu tiền, memo chứa 2 hóa đơn, sai
  tài khoản nhận) → khoản tiền nằm ở hàng đối soát admin
  (reconciliation hold / guest refund hold trong Cần xử lý), không
  mất. Đối chiếu sao kê/SePay theo số tiền + memo + thời gian (mục 5),
  rồi duyệt tay hóa đơn đúng hoặc hoàn ví; không bật
  `MICAHOST_ALLOW_SEPAY_TEST` trên production để "sửa nhanh". Trả lời
  ticket nêu mã hóa đơn + trạng thái đối soát, không yêu cầu khách
  chuyển lại lần hai khi chưa rõ khoản đầu.
- [ ] **Node down**: cảnh báo health/agent down (mục 3 bước 6) →
  kiểm tra agent/firewall trên node, panel vẫn đăng nhập/bán được,
  server trên node chờ agent lên; **đừng xóa/tắt node trong Admin khi
  chưa rõ** (`docs/launch-checklist.md` mục Rollback, `docs/deploy.md`
  mục 8). Nếu kéo dài: tạm gỡ xuất bản gói trên node đó để ngừng đơn
  mới, mở ticket/thông báo khách bị ảnh hưởng kèm thời gian dự kiến
  cập nhật tiếp theo, và xét hoàn/gia hạn theo `/sla/` + `/refund/`
  khi lỗi thuộc Micahost. Node bật lại sau sửa: hệ thống tự báo
  interest/waitlist cho gói đã xuất bản (claim-first, không báo trùng).
- [ ] **Hết hạn / cửa sổ .micasnap**: khách hỏi lấy world sau hết hạn
  → trong 7 ngày kể từ hết hạn, panel → Sao lưu tải `.micasnap`
  (gia hạn thì dùng tiếp, cửa sổ biến mất); thuê lại cùng egg thì
  nhập file ở hóa đơn/panel, đang cấp phát vẫn xếp hàng được (TTL
  72 giờ). Qua 7 ngày service bị chấm dứt và export bị từ chối —
  không hứa khôi phục, chỉ giải thích mốc đã hiện đếm ngược trong
  panel. Hàng chờ import lỗi: panel hiện lý do + mã dịch vụ 7 ngày,
  đối chiếu `snap_pending_imports` trước khi bảo khách tải lại.
