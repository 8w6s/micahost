# Checklist ra mắt Micahost (lần mở bán thật đầu tiên)

Runbook theo thứ tự để đi từ "code xong" tới "nhận tiền thật của khách"
trên **1 panel host + 1 node OVH**. Chi tiết kỹ thuật từng bước nằm ở
`docs/deploy.md` (panel/node/backup/rollback) và `docs/ovh-source.md`
(mua node); file này là thứ tự + cổng kiểm tra, không lặp lại toàn bộ.

Nguyên tắc:

- **Admin → Checklist ra mắt** (`/admin/launch/`, chỉ quản trị tối cao)
  là bảng trạng thái sống: mục **Đang chặn** phải về 0 mới mở bán,
  **Cần chú ý** rà xong trước khi công khai link, **Thủ công** là các
  bước chỉ người làm được (test tiền thật, diễn tập restore, smoke).
- 🟡 **QUYẾT ĐỊNH** = cần chủ shop chốt (tiền, giá, nhà cung cấp).
  Muse không tự mua/đăng ký/trả tiền thay.
- Không bước nào trong file này tự tiêu tiền: mọi lệnh đặt hàng thật
  đều sau cờ duyệt (`MICAHOST_OVH_ALLOW_ORDER`) và quyết định 🟡.

## 0. Quyết định trước khi động vào server

- [ ] 🟡 **QUYẾT ĐỊNH — Domain**: chốt domain chính (vd `micahost.space`),
  nhà đăng ký, có dùng Cloudflare proxy hay không (ảnh hưởng
  `MICAHOST_TRUST_CLOUDFLARE`, deploy.md mục 2).
- [ ] 🟡 **QUYẾT ĐỊNH — Panel host**: Oracle free tier hay VPS trả phí;
  region gần VN; ai giữ SSH key.
- [ ] 🟡 **QUYẾT ĐỊNH — Node OVH đầu tiên**: theo khuyến nghị
  `docs/ovh-source.md` mục 4 (Rise-Game-1 @ Singapore, trả tháng,
  phí cài đặt tháng đầu) hay phương án khác; ngân sách tháng đầu
  gồm cả phí cài đặt + thuế. **Chưa mua ở bước này.**
- [ ] 🟡 **QUYẾT ĐỊNH — Giá & quota**: thang giá tháng/buổi/pay-by-play,
  promo tháng đầu (coupon `THANGDAU25`/`CODEMINI9K` seed sẵn đang bật —
  giữ, sửa hay tắt), quota % RAM node cho gói tháng, margin trên chi
  phí OVH. Giá mặc định trong code chỉ là điểm khởi đầu.
- [ ] 🟡 **QUYẾT ĐỊNH — Kênh thanh toán mở đầu**: SePay (khuyến nghị cho
  khách VN) là đủ, hay mở thêm crypto/PayPal/thẻ cào ngay từ đầu
  (thẻ cào cần hợp đồng gateway — `docs/card-topup.md`).
- [ ] 🟡 **QUYẾT ĐỊNH — Email gửi đi**: nhà cung cấp SMTP + địa chỉ From
  (domain riêng cần SPF/DKIM), dùng cho quên mật khẩu/hóa đơn.
- [ ] 🟡 **QUYẾT ĐỊNH — Backup offsite**: nơi chứa bản sao ngoài panel
  (object storage/rclone/restic đích nào, giữ bao lâu).
- [ ] 🟡 **QUYẾT ĐỊNH — Mở bán dòng nào trước**: game chắc chắn; code/bot
  mở ngay hay chờ node còn RAM trống (checklist trong Admin coi code
  chưa mở là "tắt chủ đích", không chặn).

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
- [ ] Tạo API application + Consumer Key quyền tối thiểu; điền
  `MICAHOST_ENABLE_INFRA=1`, `MICAHOST_OVH_APP_KEY/APP_SECRET/CONSUMER_KEY`,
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

- [ ] Admin → Xuất bản & quota: lưu **cấu hình giá** đã chốt ở 🟡
  (checklist cảnh báo nếu vẫn giá mặc định chưa từng lưu).
- [ ] Lưu **cấu hình quota** khớp node thật: tổng RAM node, RAM dự
  phòng host, quota % gói tháng. Node 32 GB mặc định trong code chỉ
  đúng nếu node thật là 32 GB.
- [ ] Rà từng gói định bán: giá, location, RAM/disk; **pin Docker image**
  `@sha256:…` hoặc tag major.minor cho gói sẽ xuất bản (checklist
  **chặn** nếu gói đang bán dùng image trôi như `:latest`). Quy trình:
  `docs/image-pinning.md` — `bun run images:pin -- --write` trước đợt
  xuất bản, `--check` hằng tháng. Đợt đầu đã pin 10/13 image; 3 image
  GHCR yolks còn chờ chạy `--write` trên máy không bị proxy chặn
  manifest (xem mục trạng thái trong docs/image-pinning.md) — gói dùng
  yolks chưa xuất bản được tới lúc đó.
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

- [ ] Bật backup tự động DB hằng ngày + retention (deploy.md mục 5),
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
