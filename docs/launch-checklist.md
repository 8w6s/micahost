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
  khi **cổng cứng** đạt đồng thời: tiền đã thu thật ≥ ngưỡng % tiền
  mặt tháng đầu gồm setup (đề xuất 100% = 3.816.000₫ chưa thuế, xem
  mục quyết định cổng bên dưới) **và** stock Singapore orderable
  (Admin → Checklist ra mắt, stock watch KS-GAME-sgp/RISE-GAME-1-sgp).
  *Hoãn:* catalog vẫn nháp, checklist chặn ở mục Node; mọi thứ khác
  chuẩn bị tiếp được.
- [ ] 🟡 **Ngưỡng cổng cứng + fallback khi hết stock Singapore**:
  chốt (a) ngưỡng % tiền đã thu / tiền mặt tháng đầu (đề xuất 100%,
  cấu hình `commitment_gate_config_v1` — gồm cả thuế % khi biết thuế
  thật ở checkout); (b) **fallback ladder** nếu RISE-GAME-1-sgp hết
  stock lúc đủ tiền (vd KS-GAME-sgp → RISE-GAME-2-sgp → chờ restock →
  region khác — thứ tự + trần giá từng bậc do chủ shop chốt, code
  không tự chuyển bậc); (c) **max wait**: chờ stock tối đa bao lâu kể
  từ khi tiền đã thu chạm ngưỡng trước khi kích hoạt fallback/hoàn;
  (d) **chính sách hoàn tiền cọc/pre-commit** nếu quá max wait hoặc
  hủy kế hoạch node (hoàn ví hay hoàn ngân hàng, thời hạn, điều kiện)
  — chưa có policy nào được bịa trong code/copy; trang refund chỉ ghi
  khi chủ shop chốt. Trong lúc chưa có stock: **không quảng cáo ping
  Singapore như đã có sẵn** (copy công khai đã sửa thành có điều kiện
  theo gói, 2026-12-28) và slot đợt đầu cap theo RAM vật lý node đích
  (32GB → cap gói tháng 8,4GB). *Hoãn:* cổng hiển thị mặc định đề
  xuất, chưa nhận cọc/pre-commit có hứa hẹn hoàn tiền.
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
- [x] ✅ **SMTP — Resend Free đã duyệt cho beta giới hạn (2026-12-29)**:
  3.000/tháng, **100/ngày cứng cho mọi email** (OTP, đặt lại mật khẩu,
  hóa đơn, waitlist, ticket). Code giữ ngân sách chung: mail thường/
  quét hàng loạt dừng ở trần trừ phần dự trữ OTP (mặc định 20/ngày),
  mail hàng đợi chờ cửa sổ tiếp theo thay vì bị bỏ, checklist ra mắt
  cảnh báo từ 80% trần ngày và **block** khi phần dự trữ OTP cũng hết.
  Nâng gói email (hoặc đặt `MICAHOST_EMAIL_DAILY_LIMIT`/
  `MICAHOST_EMAIL_MONTHLY_LIMIT` khớp gói thật) trước khi mở bán rộng.
  SPF/DKIM trên domain đã xác thực (Resend + Cloudflare, 2026-12-29).
  Còn lại: tạo API key qua secure entry, nối vào panel, gửi test tới
  hộp thư admin thật trước khi bắt enrollment.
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
- [ ] 🟡 **Chính sách độ tuổi tối thiểu (minimum-age) — decision brief,
  chưa phải policy, cần legal review VN trước beta trả tiền/mở bán rộng**:
  hiện trạng publish thật ở FAQ q34/Terms/Privacy/Contact: chưa mốc tuổi
  nào, đăng ký chỉ hỏi tên đăng nhập/email/mật khẩu, không hỏi ngày sinh,
  không kiểm tra tuổi, không xin đồng ý phụ huynh, không nhãn tuổi game/
  kiểm soát phụ huynh, chưa quy trình đóng/xóa theo yêu cầu phụ huynh.
  Admin → Checklist ra mắt mục "Chính sách độ tuổi tối thiểu" **block** ở
  production khi chưa quyết (dev: warn) — chưa quyết = chưa mở bán rộng.
  Tham khảo thông tin (không phải tư vấn pháp lý, comp43): BLDS 2015
  Điều 21 (6–<15 giao dịch cần người đại diện đồng ý trừ sinh hoạt hàng
  ngày phù hợp lứa tuổi; 15–<18 tự giao dịch trừ trường hợp luật quy định
  khác); Luật BVDL 91/2025 Điều 24 (người đại diện thay trẻ <16 thực hiện
  quyền chủ thể dữ liệu); PayPal VN yêu cầu chủ tài khoản PayPal 18+.
  Mẫu thị trường: global 13+ dùng + <18 cần phụ huynh đồng ý (Shockbyte/
  Bisect) hoặc 18+ mua người lớn mua thay (games-host, skyPC VN); VN
  hosting 18+ hoặc đồng ý phụ huynh (Net5s/VNGGames), 18+ cứng (BIN).

  | Phương án | Đăng ký/dùng | Mua/thanh toán | Hệ quả vận hành chính |
  |---|---|---|---|
  | **A. 13+ dùng, 18+ mua** | 13–17 dùng server được cấp quyền; cần quyết có xin đồng ý phụ huynh khi đăng ký không | Chỉ 18+ đứng tên mua; VietQR/thẻ cào trả hộ vẫn không xác minh được tuổi người trả, PayPal 18+ theo PayPal | Giữ được người chơi trẻ (nhóm khách game chính) mà hợp đồng tiền đứng tên người lớn; nhưng tài khoản đăng ký bởi trẻ 13–17 vẫn là chủ tài khoản chịu trách nhiệm theo Terms — lệch với người trả; hoàn tiền về ví tài khoản con hay người trả hộ phải chốt; phụ huynh đòi đóng tài khoản con vẫn cần quy trình chứng minh quan hệ |
  | **B. 18+ cả đăng ký lẫn mua** | <18 không tự đăng ký; người lớn đăng ký + cấp quyền trong game cho trẻ | 18+ mua, khớp PayPal/ngân hàng | Đơn giản nhất về hợp đồng/dữ liệu trẻ (<16 gần như không có chủ tài khoản trẻ), ít cơ chế đồng ý phải xây; đổi lại mất khách học sinh tự mua bằng thẻ cào/VietQR (kênh thanh toán hiện có vốn không kiểm tra tuổi), trẻ vẫn chơi qua tài khoản người lớn nên nhãn tuổi game/nội dung vẫn phải quyết; khai gian tuổi khi đăng ký vẫn xảy ra nếu chỉ tự khai |
  | **C. 16+ đăng ký, 18+ mua** | 16–17 tự đăng ký (ngoài định nghĩa trẻ em <16 của BVDL), <16 không đăng ký | 18+ mua như A | Né phần lớn nghĩa vụ dữ liệu trẻ <16 và khớp mốc 15–<18 tự giao dịch của BLDS gần hơn A; vẫn mất nhóm 13–15 tự đăng ký, vẫn lệch chủ tài khoản 16–17 vs người trả 18+, vẫn cần quy trình phụ huynh đóng/hoàn cho 16–17 |

  Cả ba phương án đều phải chốt kèm, không tách rời: (1) cơ chế xác
  nhận tuổi/đồng ý (tự khai ô chọn tuổi, ngày sinh, email phụ huynh,
  giấy tờ — mức nào đủ, lưu bằng chứng gì/bao lâu; code prep chủ trương
  chỉ lưu cờ đạt mốc + thời điểm xác nhận, không lưu ngày sinh đầy đủ,
  xem `server/age-gate.ts`); (2) hoàn tiền khi người trả là phụ huynh/
  trả hộ (về ví tài khoản, về ngân hàng người trả, thẻ cào đã gạch không
  rút tiền mặt theo /refund/ hiện tại); (3) đóng/xóa tài khoản theo yêu
  cầu phụ huynh (chứng minh quan hệ, kênh không cần đăng nhập tài khoản
  con, số phận dữ liệu server/ví còn dư, thời hạn xử lý); (4) nhãn phân
  loại tuổi theo game + nội dung người dùng tạo (mod/plugin/chat trong
  server khách tự quản); (5) tài khoản đã đăng ký trước khi policy bật
  xử lý thế nào (grandfather, xác nhận bổ sung, khóa mua).
  **Câu hỏi cụ thể cho legal VN**: mốc tuổi nào đủ để hợp đồng hosting
  trả trước giá trị nhỏ có hiệu lực theo BLDS Điều 21, có rơi vào "giao
  dịch sinh hoạt hàng ngày" không; tự khai tuổi/checkbox đồng ý phụ
  huynh có giá trị chứng cứ không, cần lưu gì; nghĩa vụ BVDL 91/2025
  Điều 24 với dữ liệu trẻ <16 trong từng phương án (đồng ý người đại
  diện, quyền xóa, đánh giá tác động); giao dịch do trẻ tự mua trái
  policy thì hoàn/hủy thế nào, ai chịu phí cổng thẻ cào; phụ huynh yêu
  cầu đóng tài khoản/hoàn tiền cần giấy tờ gì là đủ và tối thiểu; bán
  cho khách ngoài VN có đổi mốc tuổi đồng ý số không.
  **Mặc định đề xuất chờ chủ shop + legal duyệt (chưa phải policy, code
  chưa bật)**: phương án **A (13+ dùng / 18+ mua)** vì khớp mẫu global +
  mẫu mua VN và không cắt nhóm người chơi chính; nếu legal yêu cầu cơ
  chế đồng ý phụ huynh thật cho 13–17 mà vận hành không kham nổi, lùi
  về **C (16+/18+)** thay vì B. Code prep đã sẵn, mặc định tắt:
  `MICAHOST_MIN_AGE_REGISTER`/`MICAHOST_MIN_AGE_PURCHASE` chưa đặt = hành
  vi hiện tại không đổi, gate chưa nối vào đăng ký/mua, copy công khai
  không hứa policy mới; đặt mốc xong checklist chỉ xuống **warn**
  (cấu hình ≠ thực thi), chỉ **ok** khi đã nối gate trong code + cập nhật FAQ
  q34/Terms/Privacy/Contact + legal review và đặt
  `MICAHOST_AGE_POLICY_ENFORCED=1` xác nhận thủ công — đặt ack khi
  code chưa nối gate là cấu hình không hợp lệ (env:check lỗi,
  checklist block), ack một mình không bao giờ làm checklist xanh. *Hoãn quyết:*
  checklist production block ở mục này; beta kín không thu tiền vẫn
  chạy được, mở bán rộng thì không.
- [x] ✅ **Push/merge GitHub (chủ shop chốt 2026-12-26)**: mỗi phần
  việc xong (merge + test xanh trên `fix/password-dos`) là push ngay,
  rồi merge sang `main` + push `main`; không chờ duyệt từng đợt.
  CI (`.github/workflows/ci.yml`) chỉ chạy khi push/PR vào `main` —
  push `fix/password-dos` một mình **không** kích CI, nên mốc deploy
  production phải là một commit `main` đã xanh CI (typecheck + test +
  audit + build), không phải chỉ commit dev mới nhất.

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
- [ ] **OTP quản trị bắt buộc**: admin/nhân sự luôn phải qua mã OTP 6 số
  gửi qua email trước khi vào khu vực quản trị (kể cả khi công tắc OTP
  cho khách đang tắt); lần đầu là đăng ký xác thực email (enrollment).
  SMTP chưa cấu hình thì đăng nhập quản trị bị chặn fail-closed và
  checklist ra mắt báo **block** — cấu hình SMTP + gửi email test
  *trước* lần đăng nhập admin đầu tiên, và chắc chắn hộp thư của mọi
  admin/nhân sự nhận được thư. Phiên cũ từ trước khi được cấp quyền
  admin/chưa qua OTP sẽ bị đưa tới `/admin-otp/` để xác thực bổ sung.
- [ ] **Khôi phục khi mất hộp thư** (không cam kết thời gian xử lý):
  nhân sự mất hộp thư → quản trị tối cao *khác* vào Admin → Nhân sự →
  Reset OTP (điền email mới nếu cần); hệ thống thu hồi mọi phiên, ghi
  audit và gửi email thông báo, lần đăng nhập tới phải nhập mã OTP gửi
  tới hộp thư mới. Chỉ còn một quản trị tối cao duy nhất và mất hộp
  thư → người giữ máy chủ chạy break-glass trên shell máy chủ:
  `MICAHOST_ADMIN_OTP_RESET_CONFIRM=1 bun run admin:otp-reset -- <email-admin> [email-moi]`
  (không có endpoint công khai). SMTP hỏng toàn bộ và cần vào admin
  gấp → đặt tạm `MICAHOST_ADMIN_OTP_EMERGENCY_DISABLE=1` trong env máy
  chủ rồi khởi động lại; mỗi lần bỏ qua OTP đều ghi audit, env:check
  cảnh báo và checklist ra mắt báo block — gỡ ngay khi SMTP/hộp thư
  hoạt động lại.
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
  Node mới đăng ký hiện `unknown` tới lần probe đầu (scheduler 60s)
  — chờ ~1 phút rồi mới kết luận node hỏng. Bật node + gói đã xuất
  bản sẽ tự báo **một lần** cho khách đăng ký quan tâm/waitlist
  (claim-first, không báo trùng; chưa có SMTP thì ghi mock).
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
  gói nào; subset xuất bản được ngay (13 gói game ≤8GB + code,
  tính lại 2026-12-27 sau rà soát giấy phép) ở
  `docs/production-deploy.md` mục 7.
- [ ] Xuất bản theo đợt nhỏ trước (vd Minecraft + 1–2 game hot + code
  nếu mở), để phần còn lại dạng nháp. Gói RAM lớn bị chặn quota/RAM
  (preset chiếm nửa/cả node) không xuất bản tháng — chỉ buổi/pay-by-play.
- [ ] Mở storefront như khách: giá hiển thị đúng, gói nháp không xuất
  hiện, đặt thử tới bước thanh toán (chưa trả) không lỗi.
- [ ] **Quan tâm trước mở bán (interest)**: khi chưa có node, khách
  đăng ký quan tâm gói nháp/đã xuất bản ngay ở trang game/code/đặt
  hàng (tối đa 3 gói/tài khoản, rút bất cứ lúc nào, không thu tiền,
  không giữ slot). Admin → Checklist ra mắt + Xuất bản & quota hiện
  **cổng cứng**: tiền đã thu thật (hóa đơn dịch vụ/buổi đã trả) so với
  tiền mặt tháng đầu gồm setup + % + còn thiếu, tách riêng khỏi nhu
  cầu tham khảo (waitlist/quan tâm chưa trả, số dư ví) — số tham khảo
  không bao giờ cộng vào cổng cứng. Kèm stock watch Singapore
  (KS-GAME-sgp/RISE-GAME-1-sgp, API công khai OVH, cache 10 phút/giá
  24 giờ, lỗi = "chưa kiểm được" fail-closed). Chỉ đặt node khi cả
  tiền lẫn stock đạt (production-deploy.md mục 3 bước 0). Tiền đã thu
  chạm ngưỡng **chưa thuế** mà chưa cấu hình thuế % (Admin → Ra mắt →
  Cấu hình cổng) thì cổng vẫn **chưa đạt** — không đặt node theo số
  chưa thuế. Tiền đã thu loại hóa đơn DEMO, admin tạo miễn phí
  (admin_direct), escrow hoàn khách/hoàn ví của buổi chơi và phần
  guest đã gộp trong hóa đơn session (không đếm trùng).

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
  khẩu bằng tài khoản khách của mình, nhận được link và đặt lại được;
  đăng xuất rồi đăng nhập lại bằng tài khoản admin, nhận mã OTP qua
  email và vào được khu vực quản trị (mục 3).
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

## Chính sách hết hạn + cửa sổ .micasnap (vận hành sau mở bán)

Chi tiết định dạng/luồng: `docs/micasnap.md`. Tóm tắt operator cần nhớ:

- Hết hạn thuê → grace 24 giờ → tạm ngưng (dữ liệu giữ nguyên) →
  khách có **7 ngày kể từ lúc hết hạn** (`MICAHOST_SNAP_WINDOW_DAYS`)
  để tải file `.micasnap` ở panel → Sao lưu (nút tải là hành động
  chính, đếm ngược rõ ngày). Gia hạn trong cửa sổ khôi phục như cũ.
- Qua hạn chót: scheduler 15 phút (tick cả lúc API boot) chấm dứt
  dịch vụ qua đúng vòng đời hiện có — chỉ suspended vì quá hạn,
  không đụng active/pay-by-play/buổi/demo/suspended do admin.
  `MICAHOST_SNAP_WINDOW_DELETE=0` tắt chấm dứt tự động khi cần giữ
  tay. Export sau hạn chót bị từ chối rõ ràng (423), không tải được
  nữa — hỗ trợ không hứa khôi phục sau mốc này.
- Thuê lại: khách đặt gói mới cùng egg, thanh toán xong tải file lên
  ngay (preview kiểm tra + tóm tắt trước); server còn cấp phát thì
  file xếp hàng chờ (tối đa 3/tài khoản, TTL 72 giờ
  `MICAHOST_SNAP_PENDING_TTL_HOURS`) và tự nhập khi sẵn sàng, server
  để dừng sau nhập. Hàng chờ lỗi/hết hạn hiện lý do + đường liên hệ
  hỗ trợ trong panel 7 ngày.
- Chấm dứt dừng container + giải phóng subdomain/IP; xóa hẳn file
  trên node vẫn là khoảng trống vận hành sẵn có của vòng đời
  terminate (micasnap.md) — đừng hứa với khách là file đã bị xóa
  vật lý ngay khi chấm dứt.

## Diễn tập fresh-DB gần nhất (2026-12-26, launch2 refresh)

Chạy đúng entrypoint production (`deploy/docker/entrypoint.sh`) ngoài
container trên DB trống + env production (origin
`https://micahost.example.com`, secret ngẫu nhiên, web 14321/API
13001, proxy mô phỏng đúng handle Caddyfile, fake Mica Agent dùng
code archive/restore thật của agent, SePay cấu hình **chỉ bằng env**
với tài khoản giả — không tiền thật, không node thật):

| Bước | Kết quả |
|---|---|
| Boot + env:check | exit 0; 4 cảnh báo (wake/Turnstile/SMTP/offsite tắt); health `ok` production; catalog rỗng; metrics 401; demo/ui-kit 404 |
| Seed fresh DB | 113 nháp (57 game + 50 code + 3 VPS + 3 web), 0 bật sẵn, 0 tài khoản |
| Admin create + launch gates | tạo được (mật khẩu yếu/chứa từ phổ biến bị từ chối); ban đầu **4 mục chặn** đúng kỳ vọng |
| Pricing preset | lưu cấu hình giá đã duyệt (360₫/h, trần 95k @4GB) qua form Admin |
| Interest | khách đăng ký quan tâm gói game + code khi chưa có node; readout nhu cầu tham khảo (mốc 60% cũ không còn là cổng đặt node — cổng cứng ở mục 0) |
| Publish subset | Minecraft Paper 3GB 75k + Terraria 2GB 55k + code Mini 9k, location Singapore; catalog API hiện đúng 3 gói (diễn tập 2026-12-26, trước rà soát giấy phép — Terraria nay chặn giấy phép, subset hiện hành ở production-deploy.md mục 7) |
| Node + quota | đăng ký node fake-agent qua Admin → Hạ tầng; probe `unknown`→`up` sau ~60s; lưu quota 32GB/30% → interest được báo một lần |
| Launch gates sau | **0 mục chặn**, 10 sẵn sàng, 7 cảnh báo, 3 thủ công (sau fix SePay env dưới đây) |
| Order → invoice → webhook | hóa đơn 75.000₫, webhook SePay (Apikey) settle + provision active trên node; gửi lại cùng memo với id khác → cộng ví (không settle trùng) |
| Panel + snap export | tab Sao lưu hiện thẻ .micasnap; export 2.717 byte, magic `MICASNAP`, không chứa secret/`.env`, jar tải tay được liệt kê |
| Hết hạn → cửa sổ | `expires_at` lùi 25h + restart → suspended quá hạn; snap-status `download`, còn 6 ngày; export trong cửa sổ OK; panel hiện đếm ngược + nút tải chính (desktop + mobile) |
| Qua deadline | lùi 8 ngày → export 423 rõ lý do; restart → window tick chấm dứt service |
| Thuê lại (ready) | order mới cùng egg → preview tóm tắt đúng → import ngay, file world khớp, có bản sao lưu an toàn trước nhập |
| Thuê lại (queue) | provision chậm 25s → preview + xếp hàng `queued` → tự nhập `done` khi active, world khớp |
| Backup/restore | backup 880.640 byte integrity ok (60 bảng); restore vào DB mới nguyên vẹn accounts/orders/invoices/services/interest/pending |
| Smoke | 11/11 PASS qua proxy kiểu Caddy |

**Blocker tìm thấy + đã sửa trong vòng này:** SePay cấu hình chỉ bằng
env (đường production khuyến nghị ở production-deploy.md mục 5)
không bao giờ sẵn sàng trên DB trống — giá trị rỗng mặc định của cài
đặt ngân hàng trong DB che mất `SEPAY_ACCOUNT_NUMBER/NAME` từ env,
nên cổng thanh toán chặn + checkout đóng dù env đủ 4 biến. Đã sửa
fallback env ở `getSepaySettings`/`isCheckoutAvailable`/snapshot hóa
đơn (admin tắt tường minh trong DB vẫn thắng env) + test hồi quy
`server/launch-rehearsal.test.ts`. Smoke **phải** chạy qua reverse
proxy kiểu Caddy — trỏ thẳng cổng web sẽ fail `/health` +
`/api/catalog` dù hệ thống khỏe. Chưa diễn tập được tại đây: build
image Docker thật, Caddy TLS thật, node OVH thật, tiền thật khoản nhỏ
(3 mục thủ công ở mục 10).

## Diễn tập fresh-DB sau rà soát giấy phép + giá (2026-12-27)

Chạy lại đúng entrypoint production trên DB trống + env production
(origin `https://micahost.example.com`, SePay **chỉ bằng env** tài
khoản giả, fake Mica Agent, proxy kiểu Caddy — không tiền thật, không
node thật) sau hai vòng GSP licensing + giá đã duyệt:

| Bước | Kết quả |
|---|---|
| Boot + env:check | exit 0, 4 cảnh báo (wake/Turnstile/SMTP/offsite); health `ok` production; catalog rỗng; metrics 401; demo/ui-kit 404; seed 113 nháp, 0 tài khoản |
| Launch gates đầu | **3 mục chặn** (xuất bản game, xuất bản code, node) — cổng thanh toán xanh nhờ SePay env; 5 sẵn sàng, 9 cảnh báo, 3 thủ công |
| Pricing preset | form Admin hiện đúng giá đã duyệt (360₫/h + trần 95k @4GB, buổi ≤4GB 8k/3h, promo buổi đầu 4k) và lưu được |
| Interest trước node | Minecraft tháng + code Mini + Factorio buổi đăng ký được; Terraria nhận demand-only; FiveM (`held`) bị từ chối rõ lý do; gate cam kết 0₫, thiếu 1.242.000₫ tới cổng 60% |
| Publish chặn giấy phép | bulk-publish Terraria + Valheim + FiveM kèm lý do override vẫn bị chặn atomic, không gói nào bật — override quota không mở giấy phép |
| Quota override | Minecraft 12GB không override bị chặn quota (còn 8,4GB); có lý do thì xuất bản được và ghi audit; gỡ xuất bản lại ngay |
| Publish sellable subset | **13 game ≤8GB + 50 code** (mục 7 production-deploy.md) xuất bản một lần; `/api/catalog` hiện 53 gói trả phí (13 game + 40 code, free 0₫ không vào catalog), không gói chặn giấy phép nào; home hiện "13 gói · từ 55.000₫/tháng", `/games/` ghi 7 game đang mở bán + nhãn chưa mở bán cho Terraria/Palworld |
| Node + quota + notify | đăng ký fake-agent, lưu quota 32GB/30%; interest sellable được báo một lần, Terraria demand-only vẫn `active` không báo; probe agent `up` sau ~60s |
| Launch gates sau | **0 mục chặn**, 10 sẵn sàng, 7 cảnh báo, 3 thủ công |
| Order → pay giả → provision → panel | Minecraft Paper 3GB hóa đơn 75.000₫, webhook SePay settle + provision `active` trên fake agent, panel 200; webhook gửi lại cùng memo cộng ví 75.000₫, không settle trùng; code Mini 9.000₫ cùng đường, provision + panel 200 |
| Buổi chơi chia tiền | Factorio 2GB buổi đầu promo 4.000₫ chia 2: host + bạn vào bằng mã mời, mỗi người QR nạp tối thiểu 10.000₫ (phần chia 2.000₫ trừ ví, dư ở lại ví), host trả là buổi kích hoạt theo tỉ lệ đã thu, đủ 2 phần thì đủ 3 giờ, service provision `active`, panel + trang buổi 200 |
| Interest gate sau bán | cam kết **84.000₫/tháng** (75k game + 9k code; buổi không tính cam kết tháng), còn thiếu 1.158.000₫ tới cổng 60%; interest thường về 0 sau khi mua; Terraria demand-only 55.000₫ hiện dòng riêng, không tính cổng |
| Smoke | 11/11 PASS qua proxy kiểu Caddy |

Không tìm thấy blocker code mới trong vòng này. Hai chỗ docs cũ đã
sửa cho khớp hiện trạng: production-deploy.md mục 4 (3 mục chặn khi
SePay env đã điền, 36 gói bị chặn quota/giấy phép thay vì "1 gói chặn
quota/RAM") và ghi chú pin image yolks (đã pin 13/13 từ 2026-12-26).
Chưa diễn tập được tại đây vẫn là: build image Docker thật, Caddy TLS
thật, node OVH thật, tiền thật khoản nhỏ (3 mục thủ công ở mục 10).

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
- **Sandbox VPS**: không bán ở giai đoạn hiện tại vì cách ly/kiểm soát lạm
  dụng chưa đủ an toàn; điều kiện xem xét lại ở
  `docs/sandbox-vps-decision.md`. Console game/code không phải root shell.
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
