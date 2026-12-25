# Lộ trình độc đáo của Micahost (chốt 2026-12-25)

Khách mục tiêu: học sinh VN, ít tiền, chơi theo nhóm bạn.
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
