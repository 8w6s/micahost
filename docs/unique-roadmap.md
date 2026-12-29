# Lộ trình độc đáo của Micahost (chốt 2026-12-25)

> Tài liệu lịch sử: giá buổi và trạng thái prototype dưới đây đã bị
> thay bởi `docs/pricing.md` (giá duyệt 2026-12-26) và code hiện tại;
> định vị cũng đã mở rộng thành nền tảng cung cấp cho nhiều nhu cầu,
> không chỉ nhóm bạn chơi game. Đọc file này để biết nguồn gốc ý
> tưởng, không dùng số liệu trong này để bán hàng.

Khách mục tiêu ban đầu: học sinh VN, ít tiền, chơi theo nhóm bạn.
Độc đáo đến từ mô hình bán + vận hành, không chỉ giao diện.

## 1. Thuê theo buổi + chia tiền nhóm bạn
- Gói "buổi chơi": chọn khung giờ (vd 3 tiếng tối), giá buổi cố định.
- Tạo link chia tiền: mỗi bạn quét VietQR phần của mình; đủ tiền
  server tự cấp phát/bật, thiếu thì hoàn ví khi hết hạn chờ.
- Hết buổi: cảnh báo trước 15 phút, gia hạn thêm giờ bằng QR,
  hoặc tắt + giữ world để buổi sau chơi tiếp.
- Nền có sẵn: VietQR/SePay webhook, ví, cấp phát Docker-core, Mica Egg.

## 2. Server tự ngủ, trả theo giờ chơi
- Không người online 15 phút -> ngủ đông (stop container, giữ file).
- Có người vào / bấm đánh thức -> start lại, tính tiền theo giờ chạy thật.
- Lợi ích kép: khách rẻ hơn gói tháng; node Oracle 2 OCPU/12GB chứa
  được nhiều khách chồng nhau vì đa số server ngủ.
- Cần: đếm người online (query/console), scheduler ngủ/thức,
  metering giờ chạy vào ví, chống lạm dụng bật/tắt liên tục.

## 3. Egg lai + thư viện cộng đồng
- Khách ghép egg gốc + plugin/mod/datapack + cấu hình thành egg lai,
  xuất mã chia sẻ; bạn bè một chạm dựng server giống hệt.
- Thư viện egg cộng đồng VN: đánh giá, lượt dùng, ký số egg,
  kiểm duyệt install script trước khi công khai.
- Nền có sẵn: Mica Egg schema, import/export Pterodactyl.

## Thứ tự thực thi
Sau đợt sửa critical/high và Mica Agent chạy thật trên node:
1 -> 2 -> 3. Mỗi phần xong gửi ảnh demo như thường lệ.

## Trạng thái mục 1 (đã vào code chính; ghi chép prototype gốc)
- Đã dựng end-to-end: tạo buổi từ gói game đang bật (1–12h, chia 1–10 người),
  link/mã mời, trang nhóm xem ai đã trả, trả bằng ví hoặc VietQR
  (nạp tối thiểu 10.000 ₫ vào ví, trừ đúng phần chia, dư ở lại ví).
- Theo mô hình GamezServers: chủ buổi trả là server bật ngay với giờ tỉ lệ
  tiền đã gom; mỗi bạn trả thêm cộng thêm giờ, không chờ gom đủ mới chơi.
- Chủ chưa trả mà hết hạn chờ 2h (hoặc huỷ trước khi bật): hoàn ví người đã trả.
  Hết buổi: tạm ngưng service, giữ world; host gia hạn thêm giờ bằng ví.
- Giá buổi theo RAM (giá duyệt hiện hành ở `docs/pricing.md`): buổi
  3h ≤4GB 8.000 ₫ / 6–8GB 14.000 / 12GB 20.000 / 16GB 26.000, buổi
  5h = 1,5×; gia hạn +1h 2.000–6.500 ₫ theo RAM. Phần chia
  bạn bè = floor(tổng/số người), host trả phần dư.
- Round 2 (nhánh loop/session2): gói buổi 5/10/20 buổi mua bằng ví giảm
  5/10/15% (hạn 90/180/365 ngày, đổi 1 credit bật ngay buổi host bao trọn,
  bạn vào miễn phí theo ghế, phần chưa dùng hoàn ví trước hạn); link khách
  mời ký HMAC + thu hồi được, bạn không cần tài khoản quét VietQR đúng phần
  chia cố định phía server (tối thiểu 2.000 ₫, hơn thành thêm giờ); cảnh báo
  chủ động trước 15 phút qua email + thông báo trong app; gia hạn QR một
  chạm; hết buổi dừng container thật qua Docker/Mica Agent (stop, giữ
  world), gia hạn trong 24h đánh thức lại.
- Chưa làm (bước sau): hoàn tự động cho khách mời không tài khoản (hiện
  tiền khách mời vào khoản giữ hoàn riêng để admin hoàn tay, không vào
  ví chủ buổi), nhắc sắp hết hạn gói buổi, gia hạn bằng credit gói, trả
  hộ phần của bạn cụ thể qua link khách.

## Trạng thái mục 3 (đã vào code chính; ghi chép prototype gốc)
- Đã dựng end-to-end: định dạng công thức `mica-recipe/1` (egg gốc allowlist
  + plugin/mod/datapack ghim phiên bản Modrinth/URL (Hangar legacy chỉ còn công thức đã đăng) kèm sha256 +
  ghi đè cấu hình + biến), mã chia sẻ gọn `MICA1.…` + file JSON, thư viện
  công khai `/recipes/` (tìm kiếm/thẻ), trang chi tiết, đăng/sửa ra phiên
  bản mới, fork/remix giữ ghi nguồn, báo cáo tự ẩn khi đủ 3 người, một chạm
  "dùng công thức" trả ví tạo service thật (pending khi chưa có node), bản
  cài ghim version + hash. Chi tiết: `docs/egg-recipes.md`.
- An toàn: công thức không chứa script (khóa script/startup/image bị từ
  chối), chỉ install script của egg gốc được chạy, artifact phải khớp
  sha256 khi cài.
- Chưa làm (bước sau): node tải artifact thật + verify khi cấp phát, tự
  điền metadata Modrinth khi đăng, đánh giá sao/bình luận.

## Nguồn hạ tầng (2026-12-26)
OVHcloud dedicated (Rise-Game-1 @ Singapore) là nguồn node dự kiến; adapter + provisioning mock đã dựng sau cờ infra, chưa mua thật. Chi tiết: `docs/ovh-source.md`.
