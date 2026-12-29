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

## Giới hạn phạm vi (Sato review 2026-12-29)

Quy luật này chỉ áp cho **nội dung hiển thị và cấu hình**: chữ giao diện,
số lượng/giá hiển thị, nhãn, và hàm mẫu chữ dùng lại. Nó **không** yêu cầu:

- Trừu tượng hóa hằng số logic nghiệp vụ (ngưỡng, giới hạn an toàn, mã
  lỗi, tên bảng/cột, khóa env) thành config — những thứ đó ở cạnh logic
  sở hữu chúng, đặt tên rõ là đủ.
- Gom mọi chuỗi trong test/fixture/migration/seed vào locale — dữ liệu
  kiểm chứng phải đọc được tại chỗ.
- Viết lại toàn bộ tồn đọng trong một lần: khoảng 748 cụm chữ song ngữ
  cũ trong component chuyển dần khi chạm vào bề mặt đó, không mở đợt
  refactor riêng chỉ vì quy luật này.
- Thêm lớp gián tiếp khi chỉ có một nơi dùng: biến/mẫu chỉ đáng khi giá
  trị thật sự thay đổi theo dữ liệu, ngôn ngữ, hoặc cấu hình admin.

Tiêu chí áp dụng: nếu sửa một giá trị mà phải tìm nhiều nơi, hoặc số
hiển thị có thể lệch khỏi dữ liệu thật, thì nó thuộc phạm vi quy luật.
Còn lại, giữ code thẳng và đọc được tại chỗ.
