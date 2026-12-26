# Checklist ra mắt Micahost (lần mở bán thật đầu tiên)

Runbook theo thứ tự để đi từ "code xong" tới "nhận tiền thật của khách"
trên **1 panel host + 1 node OVH**. Chi tiết kỹ thuật từng bước nằm ở
`docs/deploy.md` (panel/node/backup/rollback) và `docs/ovh-source.md`
(mua node); file này là thứ tự + cổng kiểm tra, không lặp lại toàn bộ.
Đường image Docker + verdict Gocker + runbook thực thi:
`docs/production-deploy.md`.

Nguyên tắc:

- **Admin → Checklist ra mắt** (`/admin/launch/`, chỉ quản trị tối cao)
  là bảng trạng thái sống: mục **Đang chặn** phải về 0 mới mở bán,
  **Cần chú ý** rà xong trước khi công khai link, **Thủ công** là các
  bước chỉ người làm được (test tiền thật, diễn tập restore, smoke).
- 🟡 **QUYẾT ĐỊNH** = cần chủ shop chốt (tiền, giá, nhà cung cấp).
  Muse không tự mua/đăng ký/trả tiền thay.
- Không bước nào trong file này tự tiêu tiền: mọi lệnh đặt hàng thật
  đều sau cờ duyệt (`MICAHOST_OVH_ALLOW_ORDER`) và quyết định 🟡.

## 0. Cổng quyết định của chủ shop (chỉ những việc Muse không tự chốt)

Mỗi mục: **khuyến nghị** + **nếu hoãn thì sao**. Muse không tự mua/đăng
ký/gửi email/trả tiền thay; các mục còn lại trong file này là việc kỹ
thuật làm được ngay khi quyết định tương ứng đã chốt.

- [ ] 🟡 **Domain + Cloudflare**: chốt domain chính (vd `micahost.space`),
  nhà đăng ký, có qua Cloudflare proxy không. *Khuyến nghị:* domain riêng
  + Cloudflare (SSL Full (strict), `MICAHOST_TRUST_CLOUDFLARE=1`) để có
  Turnstile/DNS game subdomain cùng hệ. *Hoãn:* chưa deploy panel thật
  được (origin/cookie/webhook đều bám domain); dev/demo vẫn chạy.
- [ ] 🟡 **Panel host**: Oracle free tier hay VPS trả phí, region gần VN,
  ai giữ SSH key. *Khuyến nghị:* Oracle free tier trước (panel nhẹ,
  SQLite), chuyển khi có khách trả tiền. *Hoãn:* như trên — chưa có nơi
  chạy production; node OVH mua trước cũng chưa đăng ký được.
- [ ] 🟡 **Tài khoản OVH + ngân sách node đầu tiên**: chủ shop tự tạo tài
  khoản (subsidiary Singapore), xác minh, thêm thanh toán; duyệt ngân
  sách tháng đầu gồm phí cài đặt + thuế. *Khuyến nghị:*
  `docs/ovh-source.md` mục 4 — Rise-Game-1 @ Singapore trả tháng
  (US$72 + US$72 cài đặt, chưa thuế), không cam kết 12 tháng; chỉ đặt
  khi waitlist/pre-commit đạt ~60–70% chi phí node. *Hoãn:* catalog vẫn
  nháp, checklist chặn ở mục Node; mọi thứ khác chuẩn bị tiếp được.
- [x] ✅ **Giá bán đã duyệt 2026-12-26** (`docs/pricing.md`): giờ chơi
  thật + trần 30 ngày lăn (4GB 360₫/h trần 95k, 8GB 680₫/h trần 169k,
  16GB 1.240₫/h trần 319k; chạm trần ngừng tính tiền, chơi tiếp),
  buổi nhóm 8–26k, code 512MB–4GB 9/19/39/69k + free pool 5% node,
  coupon `THANGDAU25`/`CODEMINI50`. Còn lại là **bước xuất bản**:
  lưu cấu hình giá ở Admin → Mã giảm giá & giá (DB cũ dùng preset
  "Giá đã duyệt 26/12/2026"), rà giá draft rồi xuất bản ở Admin →
  Xuất bản & quota. *Khuyến nghị:* mở game trước, code khi node còn
  RAM ngoài quota tháng. *Hoãn xuất bản:* catalog vẫn nháp, chưa hứa
  giá với khách.
- [ ] 🟡 **Kênh thanh toán + cổng thẻ cào**: SePay đủ cho đợt đầu hay mở
  thêm crypto/PayPal; thẻ cào cần hợp đồng gateway thật
  (`docs/card-topup.md`, ghi nhận 82% mệnh giá). *Khuyến nghị:* SePay
  duy nhất đợt đầu; thẻ cào chỉ khi có hợp đồng và đã tính phí cổng ở
  thẻ nhỏ. *Hoãn SePay:* checklist chặn ở Cổng thanh toán — không nhận
  tiền tự động được. *Hoãn thẻ cào:* không chặn gì, tính năng đóng sẵn.
- [ ] 🟡 **SMTP**: nhà cung cấp + địa chỉ From (SPF/DKIM trên domain).
  *Khuyến nghị:* SMTP theo domain chính ngay từ đầu. *Hoãn:* mở bán
  được nhưng khách quên mật khẩu không tự đặt lại được, email
  hóa đơn/waitlist không gửi — checklist cảnh báo, không chặn.
- [ ] 🟡 **Backup offsite**: đích rclone/restic nào, giữ bao lâu.
  *Khuyến nghị:* object storage rẻ + giữ 14 ngày/8 tuần/6 tháng
  (deploy.md mục 5). *Hoãn:* backup chỉ nằm trên đĩa panel — mất panel
  là mất cả backup; checklist cảnh báo, diễn tập restore vẫn bắt buộc.
- [ ] 🟡 **Email làm rõ với Modrinth**: gửi email hỏi Modrinth về việc
  dùng API/nội dung của họ trong panel thương mại (cài plugin/mod/
  modpack cho khách trả tiền) hay tự chấp nhận rủi ro theo điều khoản
  công khai. *Khuyến nghị:* gửi trước khi mở bán công khai, giữ lại văn
  bản trả lời. *Hoãn:* tính năng Modrinth vẫn chạy; rủi ro là bị giới
  hạn/thu hồi quyền truy cập API sau khi đã có khách phụ thuộc.
- [ ] 🟡 **Push batch lên GitHub**: các commit local của vòng dev chỉ
  push khi chủ shop duyệt một đợt (push cần thao tác phê duyệt).
  *Khuyến nghị:* push trước khi deploy panel thật để bản production
  khớp một mốc trên GitHub. *Hoãn:* deploy từ máy dev vẫn được, nhưng
  mất máy là mất các commit chưa push.

## 1. Domain + TLS + panel host

- [ ] Trỏ DNS domain về panel host; nếu qua Cloudflare đặt SSL
  **Full (strict)** và `MICAHOST_TRUST_CLOUDFLARE=1`, ngược lại để 0.
- [ ] Cài panel theo `docs/deploy.md` mục 2 (build, đóng gói release,
  `deploy.sh`, Caddy). Web/API chỉ nghe loopback sau Caddy TLS.
- [ ] Xác nhận HTTPS mở được, chứng chỉ hợp lệ, HTTP tự chuyển HTTPS.
- [ ] Firewall panel: chỉ 22 (SSH key, tắt mật khẩu), 80, 443 mở ra
  ngoài (deploy.md mục 4).

## 2. Biến môi trường & secret

Điền `.env` từ `deploy/oracle/.env.production.example`
(`chmod 600`, user `micahost`, không commit). Danh sách đầy đủ +
chú thích: `.env.example`, bảng tóm tắt ở deploy.md mục 1.
Sinh secret ngẫu nhiên 32+ ký tự:

```sh
bun -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

- [ ] Bắt buộc: `NODE_ENV=production`, `MICAHOST_ORIGIN=https://<domain>`
  (không `/` cuối), `MICAHOST_CONFIG_ENCRYPTION_KEY` (64 hex, **giữ ổn
  định suốt đời DB** — mất là mất settings đã mã hóa), `MICAHOST_DB`
  đường dẫn tuyệt đối trên đĩa bền.
- [ ] Nên có ngay: `MICAHOST_SESSION_SECRET`, `MICAHOST_WAKE_LINK_SECRET`
  (32+), `MICAHOST_HEALTH_TOKEN` + `MICAHOST_METRICS_TOKEN` (cho
  monitor), `TURNSTILE_SITE_KEY/SECRET_KEY`.
- [ ] Theo quyết định mục 0: `SEPAY_*` (bank/account/token webhook 16+),
  SMTP (`MICAHOST_SMTP_URL` + `MICAHOST_EMAIL_FROM`) hoặc cấu hình
  trong Admin, OAuth Google/Discord nếu mở đăng nhập mạng xã hội.
- [ ] **Cấm ở production** (env:check chặn khởi động): `MICAHOST_DEMO_MODE`,
  `TEST_MODE`, `MICAHOST_ALLOW_SEPAY_TEST`, `MICAHOST_CARD_MOCK` phải
  tắt; `PAYPAL_MODE=sandbox` bị chặn.
- [ ] `MICAHOST_OVH_ALLOW_ORDER=0` (chỉ bật trong lúc mua đã duyệt, mục 4).
- [ ] Chạy `bun run env:check` — phải exit 0; đọc hết cảnh báo, mỗi
  cảnh báo là một tính năng đang tắt, chấp nhận có chủ đích hoặc sửa.
- [ ] Sao lưu `.env` **mã hóa riêng** (age/gpg) ngoài panel; không để
  chung tarball backup thường.

## 3. Admin đầu tiên + khóa demo

- [ ] Tạo admin (DB mới **không** seed admin/tài khoản demo nào;
  mật khẩu ≥12 ký tự, qua biến môi trường, không qua argv):

  ```sh
  MICAHOST_ADMIN_PASSWORD='<mật khẩu mạnh>' bun run admin:create -- <email-admin>
  ```

- [ ] Xóa `MICAHOST_ADMIN_PASSWORD` khỏi môi trường/.env ngay sau đó
  (env:check + checklist ra mắt sẽ cảnh báo nếu còn). Ở production,
  tạo thêm admin sau này cần `MICAHOST_ADMIN_CREATE_CONFIRM=1` có chủ đích.
- [ ] Đăng nhập thử, đổi mật khẩu trong Admin → Tài khoản nếu mật khẩu
  bootstrap từng nằm trong lịch sử shell.
- [ ] Kiểm chứng demo đã khóa trên domain thật (không đăng nhập):
  `/panel/demo/`, `/panel/servers/demo/`, `/ui-kit/` phải trả **404**
  (chỉ quản trị tối cao đã đăng nhập mới xem được). Catalog seed sẵn
  toàn nháp `enabled=0` — chưa xuất bản thì không bán được gì.

## 4. Mua node OVH (chỉ khi 🟡 mục 0 đã duyệt ngân sách)

Theo `docs/ovh-source.md` mục 3. Tóm tắt cổng kiểm tra:

- [ ] 🟡 Chủ shop tự tạo tài khoản OVH (subsidiary Singapore), xác minh
  danh tính, thêm phương thức thanh toán. Muse không làm bước này.
- [ ] Bật `MICAHOST_ENABLE_INFRA=1` + restart panel (cờ này cũng mở
  trang Admin → Hạ tầng/Nguồn OVH — kể cả node mua tay cũng cần để đăng
  ký Mica Agent; đặt hàng thật vẫn khóa riêng bằng
  `MICAHOST_OVH_ALLOW_ORDER`). Tạo API application + Consumer Key quyền
  tối thiểu; điền `MICAHOST_OVH_APP_KEY/APP_SECRET/CONSUMER_KEY`,
  `MICAHOST_OVH_SUBSIDIARY=SG`, `MICAHOST_OVH_PLAN_CODES`.
- [ ] Kiểm tra tồn kho Singapore + **giá cuối gồm thuế/phí cài đặt** ở
  configurator khớp ngân sách đã duyệt. Lệch → dừng, quay lại 🟡.
- [ ] Bật `MICAHOST_OVH_ALLOW_ORDER=1` **chỉ trong lúc đặt**, tạo
  provisioning ở Admin → Nguồn OVHcloud, theo dõi tới khi OVH giao máy.
- [ ] **Tắt lại `MICAHOST_OVH_ALLOW_ORDER`** ngay khi đặt xong
  (checklist ra mắt cảnh báo nếu còn mở khóa tiêu tiền).

## 5. Bootstrap node + đăng ký Mica Agent

- [ ] Cài node theo deploy.md mục 3 (Docker + Mica Agent sau Caddy TLS,
  token riêng từng node 32+, SSH key, tắt đăng nhập mật khẩu).
- [ ] Firewall node theo deploy.md mục 4: cổng agent chỉ panel gọi được,
  Docker socket không mở ra mạng, dải cổng game/NAT theo kế hoạch.
- [ ] Đăng ký node trong Admin → Hạ tầng; checklist ra mắt mục
  **Node game** phải xanh (agent khỏe, probe không stale/down).
- [ ] Dựng thử 1 server game thật trên node bằng tài khoản của mình:
  start/stop/console/file/backup chạy được, người chơi ngoài vào được
  bằng địa chỉ công khai, auto-sleep/wake (nếu bán) hoạt động.

## 6. Giá, quota, xuất bản catalog

- [ ] Admin → Mã giảm giá & giá: lưu **cấu hình giá** đã chốt ở 🟡
  (checklist cảnh báo nếu vẫn giá mặc định chưa từng lưu); Admin →
  Xuất bản & quota cho quota/xuất bản bên dưới.
- [ ] Lưu **cấu hình quota** khớp node thật: tổng RAM node, RAM dự
  phòng host, quota % gói tháng. Node 32 GB mặc định trong code chỉ
  đúng nếu node thật là 32 GB.
- [ ] Rà từng gói định bán: giá, location, RAM/disk; **pin Docker image**
  `@sha256:…` hoặc tag major.minor cho gói sẽ xuất bản (checklist
  **chặn** nếu gói đang bán dùng image trôi như `:latest`). Quy trình:
  `docs/image-pinning.md` — `bun run images:pin -- --write` trước đợt
  xuất bản, `--check` hằng tháng. Đã pin 13/13 image (2026-12-26,
  gồm GHCR yolks java_21/java_25/debian) — cổng pin không còn chặn
  gói nào; subset xuất bản được ngay ở `docs/production-deploy.md`
  mục 4.
- [ ] Xuất bản theo đợt nhỏ trước (vd Minecraft + 1–2 game hot + code
  nếu mở), để phần còn lại dạng nháp. Gói RAM lớn bị chặn quota/RAM
  (preset chiếm nửa/cả node) không xuất bản tháng — chỉ buổi/pay-by-play.
- [ ] Mở storefront như khách: giá hiển thị đúng, gói nháp không xuất
  hiện, đặt thử tới bước thanh toán (chưa trả) không lỗi.

## 7. Thanh toán: cấu hình + test tiền thật

- [ ] Khai webhook ở nhà cung cấp: SePay
  `POST https://<domain>/api/payments/sepay/webhook`
  (header `Authorization: Apikey <SEPAY_WEBHOOK_TOKEN>`);
  OAuth callback / PayPal / NOWPayments theo Admin → Cài đặt nếu mở.
- [ ] Checklist ra mắt mục **Cổng thanh toán** xanh (SePay sẵn sàng).
- [ ] ⚠️ **Test bằng tiền thật khoản nhỏ nhất**: tự mua gói rẻ nhất
  bằng tài khoản khách của mình, chuyển khoản thật, xác nhận webhook
  tự kích hoạt dịch vụ đúng số tiền/memo, hóa đơn + email đúng.
  Đây là tiền thật rời tài khoản — làm khoản nhỏ, đừng test bằng
  gói lớn. Sau đó hoàn tiền vào ví trong Admin và kiểm tra số dư.
- [ ] Test thêm: chuyển sai memo/thiếu tiền không tự kích hoạt bừa;
  webhook gửi lại không cộng tiền hai lần (idempotent).
- [ ] 🟡 **QUYẾT ĐỊNH**: chính sách hoàn tiền/hủy gói hiển thị cho khách
  (trang refund/terms) khớp cách vận hành thật chưa.

## 8. Backup + diễn tập restore

- [ ] Bật backup tự động DB hằng ngày + retention (deploy.md mục 5;
  đường compose: cron host chạy `deploy/docker/backup.sh`,
  production-deploy.md mục 3 bước 5),
  đặt `MICAHOST_BACKUP_DIR` trên đĩa bền, thư mục ghi được
  (checklist **chặn** nếu không ghi được).
- [ ] Cài hook offsite `MICAHOST_BACKUP_OFFSITE_CMD` (rclone/restic)
  theo đích đã chốt ở 🟡; chạy thử một lần, thấy bản sao ở offsite.
- [ ] **Diễn tập restore** (thủ công, bắt buộc trước mở bán): restore
  một backup DB vào đường dẫn tạm (`bun run db:restore -- <file>
  --verify-only` rồi restore thật vào DB tạm), đăng nhập kiểm tra;
  khôi phục một backup file game server vào server test. Ghi lại thời
  gian khôi phục thực tế (RTO) để biết khi sự cố.
- [ ] Đặt lịch kiểm tra restore định kỳ (deploy.md khuyến nghị mỗi quý).

## 9. Vận hành: monitor, log, smoke

- [ ] Monitor ngoài (uptime) trỏ vào `/health` với
  `MICAHOST_HEALTH_TOKEN`; scrape `/metrics` bằng token nếu có
  Prometheus. Cảnh báo: node agent down >5 phút, scheduler stale,
  5xx tăng, backup/webhook thất bại (deploy.md mục 6).
- [ ] Log JSON (`MICAHOST_LOG_FORMAT=json`) + logrotate/journal vacuum.
- [ ] SMTP: gửi email test trong Admin → Cài đặt mail; thử quên mật
  khẩu bằng tài khoản khách của mình, nhận được link và đặt lại được.
- [ ] **Smoke từ máy ngoài** (không phải localhost):

  ```sh
  bun run smoke -- https://<domain>
  ```

  Phải xanh hết: health (không phải mode demo), catalog không có sản
  phẩm DEMO, login/register, metrics bị khóa 401/403, wake token sai
  404, demo preview 404.

## 10. Cổng mở bán (go / no-go)

- [ ] Admin → Checklist ra mắt: **Đang chặn = 0**.
- [ ] Mọi **Cần chú ý** còn lại đã đọc và chấp nhận có chủ đích
  (ghi lại lý do), hoặc đã sửa.
- [ ] Ba mục **Thủ công** đã làm thật: test thanh toán khoản nhỏ,
  diễn tập restore, smoke từ máy ngoài.
- [ ] 🟡 **QUYẾT ĐỊNH — Mở bán**: mở công khai ngay, hay bán thử nhóm
  nhỏ (bạn bè/waitlist) một đợt rồi mới công khai. Khuyến nghị nhóm
  nhỏ trước: quota tháng cố ý thấp (30% node) để buổi chơi/code lấp
  phần còn lại — theo dõi RAM thật, ping VN→SGP, traffic APAC vài ngày
  đầu trước khi nâng quota/xuất bản thêm.
- [ ] Sau mở bán: theo dõi Admin → Cần xử lý + health/metrics mỗi ngày
  tuần đầu; `MICAHOST_OVH_ALLOW_ORDER` vẫn tắt; không bật cờ demo/test
  trên production vì bất kỳ lý do debug nào (dùng máy dev/demo riêng).

## Diễn tập fresh-DB gần nhất (2026-12-26, launch2)

Chạy local trên DB trống + env production theo `.env.example`
(origin `https://micahost.example.com`, secret sinh ngẫu nhiên, cổng
web 14321/API 13001, proxy nhỏ mô phỏng đúng handle của Caddyfile:
`/health`, `/metrics`, `/api/catalog` → API, còn lại → web):

```sh
bun run build
bun run env:check            # exit 0; cảnh báo = SePay/Turnstile/SMTP/offsite chưa cấu hình
MICAHOST_CARD_MOCK=1 bun run env:check   # exit 1 đúng thiết kế (mock thẻ cấm ở prod)
MICAHOST_ADMIN_PASSWORD='…' bun run admin:create -- admin@launch2.test
bun run server/index.ts & bun run dist/server/entry.mjs &
bun run smoke -- http://127.0.0.1:18080  # 11/11 PASS qua proxy kiểu Caddy
bun run db:backup -- <file> && bun run db:restore -- <file> --verify-only  # integrity ok
```

Kết quả: seed 57 draft game + 30 draft code (+3 VPS +3 web, tất cả
`enabled=0`), coupon `THANGDAU25`/`CODEMINI9K` bật; đăng ký khách +
đăng nhập admin được; `/admin/launch/` hiện **4 mục chặn** đúng kỳ vọng
(cổng thanh toán, xuất bản game, xuất bản code khi game chưa bán, node
game) + cảnh báo env/SMTP/offsite/giá/quota/pin nháp; `/health` public
chỉ số đếm, token mở chi tiết; `/metrics` + `/api/metrics` 401 khi
không token, 200 với token; `/panel/demo/`, `/panel/servers/demo/`,
`/ui-kit/` đều 404. Smoke **phải** chạy qua reverse proxy kiểu Caddy —
trỏ thẳng vào cổng web sẽ fail `/health` + `/api/catalog` (hai route
này thuộc API process) dù hệ thống khỏe.

## Rollback khi có sự cố sau ra mắt

- **Code hỏng sau deploy**: `rollback.sh <stamp>` khôi phục code từ
  snapshot tự động, rồi `bun run smoke` (deploy.md mục 7). Rollback
  code không rollback DB — đơn/thanh toán phát sinh giữ nguyên.
- **DB hỏng**: dừng service, restore backup gần nhất (mục 8), smoke,
  đối chiếu đơn/thanh toán sau thời điểm backup bằng sao kê/SePay.
- **Node down**: panel vẫn bán/đăng nhập được, server trên node chờ
  agent lên; đừng xóa node khỏi Admin khi chưa rõ (deploy.md mục 8).
- **Thanh toán lỗi hàng loạt**: tắt xuất bản thêm (gỡ gói ở
  Admin → Xuất bản) để ngừng đơn mới trong lúc sửa, duyệt tay hóa đơn
  tiền đã vào; đừng bật `MICAHOST_ALLOW_SEPAY_TEST` trên production.
- **Nghi lộ secret**: xoay vòng secret liên quan (session/wake/webhook/
  token node), đổi mật khẩu admin, kiểm tra Admin → Nhật ký.

## Feature-freeze defaults (bughunt13, 2026-12-26)

Các bề mặt sau mặc định TẮT ở production, chỉ bật có chủ đích:

- **VPS**: `MICAHOST_ENABLE_VPS` không đặt = ẩn/tắt.
- **Infra/Proxmox**: `MICAHOST_ENABLE_INFRA` không đặt = ẩn/tắt.
- **Web hosting**: sản phẩm seed ở trạng thái nháp; chỉ bán khi admin
  xuất bản sản phẩm hosting.
- **Custom sliders** (gói tự cấu hình CPU/RAM/disk): mặc định
  `enabled: false` cho cả hosting/VPS/game; admin bật từng loại trong
  cài đặt giá custom khi sẵn sàng. DB đã bật trước đó vẫn giữ nguyên.
- **Công thức egg cộng đồng**: miễn phí/chia sẻ, không có cơ chế trả
  tiền cho công thức; không mở bán công thức trong đợt freeze này.
- **Turnstile**: chưa cấu hình thì đăng nhập/đăng ký chỉ còn rate
  limit và gói Free/promo dễ bị tạo nhiều tài khoản để lấy lại —
  cấu hình Turnstile trước khi công khai link (launch readiness cảnh
  báo). Chưa xây xác minh email trong đợt freeze.
