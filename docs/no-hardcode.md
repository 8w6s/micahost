# Quy luật cấm hardcode (2026-12-29)

Mọi chữ, số và hàm dùng lại trong giao diện phải đi qua biến/mẫu động
(ví dụ `${qna_quantity}`), gom về một chỗ để sửa và debug một nơi:

- Số/cấu hình giao diện: `src/lib/site-config.ts` (`siteConfig` + `template()`).
- Chữ hai ngôn ngữ: `src/lib/locales/*` qua `getMessages(lang)`.
- Giá thật: nguồn giá trong `server/pricing.ts`/sản phẩm đã đăng, không chép số vào trang.
- Số lượng (câu hỏi, gói, hóa đơn…): luôn tính từ dữ liệu (`length`, tổng), không ghi số tay.

Ngoại lệ kỹ thuật không phải nội dung: mã trạng thái HTTP, hằng số giao
thức, giá trị CSS, dữ liệu demo mẫu và khóa dịch. Khi thêm bề mặt mới,
thêm khóa vào config/locale trước, trang chỉ đọc biến.
