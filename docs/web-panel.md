# Web panel — thiết kế + nguyên mẫu (2026-12-27)

Trạng thái: **thiết kế + nguyên mẫu giao diện, chưa bán, chưa có logic thật**.
Màn hình nguyên mẫu ở `/panel/web/`, chỉ hiện khi
`MICAHOST_ENABLE_WEB_PANEL_PROTOTYPE=1` (mặc định tắt, tắt thì 404), cần đăng
nhập, `noindex`, dữ liệu minh họa ghi rõ, mọi nút thao tác bị khóa. Không có
API, không ghi dữ liệu, không báo thành công giả. Đây là việc sau feature
freeze của bản bán đầu tiên: tài liệu này chốt hướng để không phải thiết kế
lại khi mở giai đoạn thật, không kéo logic thật vào trước khi game/code bán
được.

Tên gọi: trong giao diện khách chỉ dùng "website", "dự án", "nhóm" và
"panel" như chuẩn copy hiện có (`docs/design-system.md`). Không dùng tên,
bố cục biểu tượng hay thuật ngữ riêng của panel thương mại bên thứ ba; các
khái niệm chung (tên miền, SSL, cron, cơ sở dữ liệu) là từ kỹ thuật phổ
thông. Không sao chép giao diện, icon hay cấu trúc menu của bất kỳ sản phẩm
nào khác — cấu trúc dưới đây suy ra từ mô hình nhóm/dự án của Micahost.

## Cách đi tới thiết kế này (ADHD, chạy tuần tự)

Quy trình ADHD thường chạy các nhánh song song độc lập; vòng này một worker
chạy tuần tự nên các khung được viết lần lượt, không nhìn nhau khi sinh ý,
rồi mới chấm điểm. Ghi rõ để không nhận là đã chạy song song.

Khung đã dùng: người vận hành lúc 3 giờ sáng, kẻ tấn công, đứa trẻ 10 tuổi,
thiết kế game, bỏ giả định chịu lực ("một tài khoản = một gói hosting").

Ý sinh ra, gom theo góc:

- **Bỏ tài khoản làm trung tâm**: nhóm sở hữu dự án, dự án chứa website;
  người vào/ra nhóm không làm mất website; hóa đơn theo nhóm, quyền theo
  dự án. [N8 V8 F9]
- **Website là một tiến trình có địa chỉ**: mỗi website = một egg chạy
  (PHP/Node/Python/Bun/tĩnh) + một hoặc nhiều tên miền trỏ vào; không có
  "gói hosting" chứa mọi thứ. [N7 V9 F9]
- **Đường đi của một request là màn hình chính**: tên miền → SSL → tiến
  trình → cơ sở dữ liệu vẽ thành một tuyến, trạng thái từng chặng; lỗi hiện
  đúng chặng hỏng thay vì một đèn đỏ chung. [N8 V7 F8] ★
- **Sao lưu là viên nang mang đi được**: mở rộng `.micasnap` cho website
  (tệp + dump cơ sở dữ liệu + công thức cài lại), tải về, mang sang gói
  khác. [N7 V8 F8]
- **Quyền theo việc, không theo vai cứng**: mời người chỉ được xem nhật ký,
  chỉ sửa tệp, chỉ quản lý tên miền; vai có sẵn là gói quyền đặt trước.
  [N6 V8 F8]
- **Ngủ như server game**: website ít truy cập tự ngủ, request đầu đánh
  thức, trả theo giờ chạy có trần — dùng chung máy auto-sleep. [N8 V6 F7]
  (chỉ hợp site cá nhân; site bán hàng cần luôn thức, phải là lựa chọn)
- **Mỗi thay đổi là một bản chụp**: sửa tệp/cấu hình tạo điểm khôi phục
  trước khi áp, quay lại một chạm. [N6 V6 F7]
- **Thư điện tử là dịch vụ ngoài, không tự dựng**: chỉ quản lý bản ghi
  MX/SPF/DKIM và hộp thư chuyển tiếp qua nhà cung cấp; không chạy máy chủ
  thư riêng. [N5 V9 F8]

Bẫy đã loại:

- **Sao chép mô hình "một tài khoản, một thư mục gốc, mọi thứ trong đó"**:
  nhanh để quen tay nhưng khóa chặt vào mô hình cũ, không có nhóm/dự án,
  quyền không chia được, và là đường ngắn nhất tới việc trông giống panel
  của người khác.
- **Tự chạy máy chủ thư đầy đủ**: chống spam, uy tín IP, danh sách đen là
  một sản phẩm riêng; làm nửa vời sẽ hỏng thư của khách.
- **PHP dùng chung một tiến trình cho mọi khách**: rẻ nhưng một site bị
  chiếm kéo theo các site khác; mỗi website một container như game/code.
- **Cho sửa cấu hình máy chủ web tự do**: bề mặt tấn công lớn; chỉ cho các
  lựa chọn có kiểm chứng (thư mục gốc, chuyển hướng, phiên bản runtime).

Chốt: ba ý đầu là xương sống (nhóm/dự án/website, website = tiến trình có
địa chỉ, tuyến request là màn hình chính), viên nang sao lưu và quyền theo
việc đi kèm, auto-sleep là tùy chọn theo website, thư điện tử ở mức bản ghi
+ chuyển tiếp.

## Mô hình

```
Nhóm (group)            chủ sở hữu hóa đơn, thành viên, giới hạn tổng
└─ Dự án (project)      một sản phẩm/khách hàng; thành viên + quyền theo dự án
   └─ Website (site)    một tiến trình chạy + tệp + tên miền + SSL
      ├─ Tên miền / tên miền phụ
      ├─ Cơ sở dữ liệu (MariaDB / PostgreSQL / SQLite)
      ├─ Cron
      ├─ Sao lưu / viên nang .micasnap
      └─ Nhật ký + số liệu
```

- Một tài khoản thuộc nhiều nhóm; một nhóm có nhiều dự án; một dự án có
  nhiều website (ví dụ `www`, `api`, `admin` là ba website một dự án).
- Giới hạn đặt ở cả ba tầng: nhóm (tổng), dự án (phần của nhóm), website
  (CPU/RAM/đĩa/băng thông của tiến trình). Tầng dưới không vượt phần tầng
  trên cấp.
- Xóa nhóm/dự án phải qua bước xác nhận ghi rõ website nào mất, và tạo viên
  nang tải về trước khi xóa thật (giữ cửa sổ tải như `.micasnap` game).

## Màn hình

Một màn hình chính, không cây menu sâu:

- Cột trái: nhóm → dự án → website, chọn ở đâu xem ở đó. Trên điện thoại
  cột này thành danh sách chọn ở đầu trang.
- Đầu trang website: tuyến request (tên miền → SSL → tiến trình → cơ sở dữ
  liệu) với trạng thái từng chặng, số liệu chính (lượt truy cập, băng
  thông, đĩa, CPU/RAM) và biểu đồ đường cong mượt theo chuẩn chart hiện có.
- Thẻ (tab) theo việc, mỗi thẻ một việc:
  1. **Tổng quan** — trạng thái, runtime + phiên bản, thư mục gốc, nút
     khởi động lại/dừng (khi có logic thật), auto-sleep bật/tắt.
  2. **Tên miền & SSL** — tên miền chính/phụ, bản ghi cần trỏ (hiện đúng
     giá trị, có nút sao chép), trạng thái kiểm chứng, chứng chỉ tự gia
     hạn và ngày hết hạn, chuyển hướng www/không www, HTTPS bắt buộc.
  3. **Tệp** — dùng lại trình quản lý tệp + editor tab của panel game/code;
     tải lên, giải nén, sửa tệp, quyền tệp hiển thị dạng dễ đọc.
  4. **Cơ sở dữ liệu** — MariaDB/PostgreSQL/SQLite; tạo/xóa, người dùng cơ
     sở dữ liệu riêng từng website, chuỗi kết nối hiện một lần, sao lưu/
     khôi phục dump, giới hạn dung lượng. Không nhúng công cụ quản trị cơ
     sở dữ liệu của bên thứ ba vào panel ở giai đoạn đầu; đưa thông tin kết
     nối để khách dùng công cụ của họ qua đường hầm an toàn.
  5. **Tiến trình & cron** — lệnh chạy, biến môi trường (bí mật che như
     code hosting), lịch cron dạng chọn sẵn + biểu thức nâng cao, lần chạy
     gần nhất và kết quả.
  6. **Thư điện tử** — bản ghi MX/SPF/DKIM/DMARC cần thêm, hộp thư chuyển
     tiếp qua nhà cung cấp ngoài; ghi rõ Micahost không chạy máy chủ thư.
  7. **Sao lưu** — lịch tự động, bản sao lưu thủ công, khôi phục, tải viên
     nang `.micasnap` (tệp + dump + công thức).
  8. **Nhật ký** — nhật ký truy cập/lỗi/tiến trình/cron, lọc theo mức,
     tải xuống; không ghi bí mật vào nhật ký.
  9. **Thành viên & quyền** — mời theo email, vai đặt trước (chủ nhóm,
     quản trị dự án, sửa tệp, chỉ xem) và quyền lẻ; nhật ký ai làm gì.
  10. **Giới hạn** — dùng bao nhiêu trên trần bao nhiêu ở từng tầng, cảnh
      báo 80%, chuyện gì xảy ra khi chạm trần (bóp băng thông/dừng tiến
      trình), không tự trừ tiền ngoài trần đã thỏa thuận.

## Runtime

| Loại | Cách chạy | Ghi chú |
|---|---|---|
| Tĩnh (HTML/CSS/JS) | máy chủ tệp trong container nhẹ | không tiến trình ứng dụng |
| PHP | PHP-FPM trong container riêng của website | phiên bản chọn được; tiện ích mở rộng theo danh sách cho phép |
| Node / Bun | tiến trình ứng dụng, một cổng HTTP nội bộ | dùng lại egg `node-worker`/`bun-worker` |
| Python | tiến trình ứng dụng (ASGI/WSGI) | dùng lại hướng `python-worker` |

Mỗi website một container, cùng bộ giới hạn sandbox của code hosting
(`docs/code-hosting.md`): không root, bỏ capability, hệ tệp gốc chỉ đọc,
giới hạn CPU/RAM/pids/egress, nhật ký có xoay vòng. Máy chủ web phía trước
(định tuyến theo tên miền, TLS) là hạ tầng của Micahost, khách không sửa
cấu hình thô.

## Tên miền, SSL, DNS

- Tên miền khách tự mua: panel hiện bản ghi cần trỏ và kiểm chứng thật
  (truy vấn DNS) trước khi nói "đã nối"; chưa trỏ thì trạng thái là "chờ
  trỏ", không báo thành công.
- Tên miền phụ miễn phí dưới miền của Micahost: dùng lại cơ chế subdomain
  của game (`server/shop/subdomain.ts`, nhà cung cấp DNS cấu hình đủ mới
  bật), tách không gian tên cho web.
- SSL: chứng chỉ tự động qua ACME khi tên miền đã trỏ đúng; hiện ngày hết
  hạn và lần gia hạn gần nhất; gia hạn hỏng phải báo cho chủ dự án trước
  khi hết hạn, không im lặng.
- Chống chiếm tên miền: một tên miền chỉ gắn một website; gắn tên miền đã
  có chủ trong hệ thống phải chứng minh kiểm soát DNS (bản ghi TXT) trước
  khi chuyển.

## Vai và quyền

Quyền lẻ (mỗi quyền một việc): xem website, sửa tệp, quản lý tên miền/SSL,
quản lý cơ sở dữ liệu, quản lý cron/biến môi trường, sao lưu/khôi phục,
xem nhật ký, mời thành viên, xem hóa đơn, xóa website/dự án/nhóm.

Vai đặt trước chỉ là gói quyền: **Chủ nhóm** (mọi quyền + hóa đơn + xóa
nhóm), **Quản trị dự án** (mọi quyền trong dự án trừ hóa đơn/xóa nhóm),
**Người sửa** (tệp, cron, nhật ký, sao lưu), **Chỉ xem** (tổng quan, nhật
ký, giới hạn). Mọi thao tác ghi vào nhật ký kiểm toán dùng chung của panel
(ai, làm gì, lúc nào), như panel game/code.

## Dùng lại cái đã có

- Panel/workspace, token và component: `docs/design-system.md`,
  `src/components/ui/*`, biểu đồ `src/lib/chart.ts` (đường cong mượt).
- Egg + sandbox + giới hạn: Mica Egg, `server/code-hosting.ts`, Mica Agent.
- Tệp/editor/console: trình quản lý tệp và editor tab của panel game/code.
- Tên miền phụ: `server/shop/subdomain.ts` + nhà cung cấp DNS.
- Sao lưu/viên nang: `.micasnap` (`docs/micasnap.md`) mở rộng cho web.
- Auto-sleep/wake + ví: `server/shop/sleep.ts`, ledger ví hiện có.
- Cờ tính năng: cùng mẫu `src/lib/features.ts`
  (`MICAHOST_ENABLE_VPS`, `MICAHOST_ENABLE_INFRA`).

## Giai đoạn logic thật (sau feature freeze, theo thứ tự)

1. **Nền**: bảng nhóm/dự án/website/thành viên/quyền, API đọc/ghi có kiểm
   quyền từng việc, nhật ký kiểm toán. Chưa chạy website nào.
2. **Website tĩnh + tên miền phụ + SSL**: container tệp tĩnh, định tuyến
   theo tên miền, ACME, kiểm chứng DNS thật. Đây là lát cắt bán được đầu
   tiên vì bề mặt tấn công nhỏ nhất.
3. **PHP**: PHP-FPM mỗi website, MariaDB/PostgreSQL/SQLite, cron, sao lưu/
   khôi phục + viên nang.
4. **Node/Bun/Python**: tiến trình ứng dụng sau định tuyến, biến môi
   trường bí mật, nhật ký tiến trình.
5. **Thư điện tử mức bản ghi + chuyển tiếp**, giới hạn/cảnh báo chạm trần,
   auto-sleep tùy chọn cho website ít truy cập.
6. **Mở bán**: gói/giá riêng (chưa chốt trong tài liệu này), trang bán,
   điều khoản chống lạm dụng như code hosting, kiểm thử tải và khôi phục
   trên node thật trước khi nhận tiền.

Mỗi giai đoạn xong mới mở cờ cho khách; không giai đoạn nào báo thành công
khi việc chưa thật (DNS chưa trỏ, chứng chỉ chưa cấp, sao lưu chưa ghi
xong đều hiện trạng thái chờ/lỗi kèm bước tiếp theo).

## An toàn và chống lạm dụng

- Cô lập container như code hosting; website không đọc được tệp/biến môi
  trường của website khác; cơ sở dữ liệu người dùng riêng, không dùng chung
  tài khoản quản trị.
- Tải tệp lên: giới hạn dung lượng, kiểm tra đường dẫn (không thoát thư mục
  website), giải nén chống zip-slip, không chạy tệp tải lên ngoài runtime
  đã chọn.
- Cron và tiến trình: cùng trần CPU/RAM/pids/egress; cờ đào coin/spam dùng
  lại đường abuse report của code hosting, không tự ban.
- Bí mật (mật khẩu cơ sở dữ liệu, biến môi trường, khóa API) chỉ hiện một
  lần khi tạo, lưu dạng băm/mã hóa như hiện có, không vào nhật ký/sao lưu
  dạng rõ.
- Giới hạn tốc độ request và dung lượng tải lên theo gói; trang lỗi khi
  chạm giới hạn nói rõ lý do, không hiện lỗi máy chủ chung chung.

## Nguyên mẫu trong vòng này

- `src/pages/panel/web/index.astro` + `src/components/WebPanelPrototype.astro`
  + `src/styles/web-panel.css`: một màn hình, chọn nhóm/dự án/website và
  chuyển thẻ chỉ đổi dữ liệu minh họa phía trình duyệt; mọi nút thao tác bị
  khóa kèm ghi chú nguyên mẫu; băng rôn đầu trang nói rõ chưa có logic thật.
- Cờ `MICAHOST_ENABLE_WEB_PANEL_PROTOTYPE` trong `src/lib/features.ts`,
  mặc định tắt; tắt thì đường dẫn trả 404 và không có liên kết nào trỏ tới.
- Copy VI/EN ở `src/lib/locales/webpanel-vi.ts` / `webpanel-en.ts`.
- Không thêm bảng, API, egg, gói bán hay trang bán trong vòng này.
