# Flow ít bước thừa — đo trước/sau (2026-12-26)

Triết lý: giảm tối đa thao tác thừa. Mặc định thông minh (nhớ lựa chọn
lần trước, ví đủ tiền thì chọn sẵn ví), 1 chạm cho việc lặp lại
(gia hạn/nâng cấp/đánh thức/sao chép link mời), deep link mở đúng chỗ
sẵn sàng xác nhận, bỏ xác nhận thừa — chỉ giữ xác nhận cho việc phá
hủy hoặc tiền không hoàn ngược được. Không nới guard tiền/auth/quota
của các đợt bug-hunt trước; idempotency key giữ nguyên.

## Cách đếm

Đếm thao tác rời rạc của người dùng (click/tap, chọn trong select,
gõ 1 trường, bấm submit) trên đường hạnh phúc, đã đăng nhập, chấp
nhận mặc định hợp lý. Quét QR/trả tiền trong app ngân hàng tính 1
bước ngoài hệ thống. Đo trên demo seed (`seed-demo`, ví khách
485.000 ₫) + đọc code từng flow. Ảnh trước/sau:
`screenshots/2026-12-26_flow-<flow>-<before|after>_<viewport>.png`
(không upload).

## Trước (98af4a8)

| Flow | Bước trước | Chi tiết |
|---|---|---|
| Duyệt game → đặt → trả VietQR → panel | 4 (+1 nếu trả ví) | /games/ chọn game (1) → CTA đặt (2, deep link đã chọn sẵn gói) → Thanh toán ngay (3) → quét QR (4) → mở panel từ hóa đơn đã trả (5). Ví đủ tiền vẫn phải tự tick "trả bằng ví" (+1). Đổi kỳ hạn/location/gói lần sau phải chọn lại từ đầu; mã giảm giá phải bấm Áp dụng riêng (+1). |
| Nạp ví | 3 | Vào Ví (1) → bấm preset (2, chỉ điền số) → Tạo hóa đơn nạp (3) → quét QR. Số tiền mặc định cứng 200.000 ₫, không nhớ lần nạp trước. |
| Tạo buổi → mời chia tiền | 3–4 | Vào Buổi chơi (1) → Tạo buổi (2, mặc định 3h/chia 4) → Sao chép link mời (3) → dán gửi bạn. Lần sau tạo lại phải chọn lại game/thời lượng/số người nếu khác mặc định (+tối đa 3). |
| Gia hạn | 4 | Danh sách dịch vụ → mở chi tiết (1) → cuộn tới khối gia hạn, chọn kỳ hạn (2) → Tạo hóa đơn gia hạn (3) → trả tiền ở hóa đơn (4). |
| Nâng cấp | 4 | Như gia hạn: chi tiết (1) → chọn gói đích (2) → Tạo hóa đơn nâng cấp (3) → trả tiền (4). |
| Đánh thức server ngủ | 2 | Mở panel (1) → Đánh thức (2). Đã tối thiểu; thiếu phím tắt. |
| Dùng recipe | 3 (+đăng nhập mất đường về) | Mở recipe (1) → chọn gói (2) → Dùng ngay (3) → vào panel. Chưa đăng nhập: nút đăng nhập không kèm `next`, đăng nhập xong phải tự tìm lại recipe. |
| Admin xuất bản hàng loạt | n+3 | Tick từng gói (n) hoặc tick theo nhóm (số nhóm) → Xuất bản (1) → xác nhận trong dialog (2). Không có "chọn tất cả đang hiển thị" sau khi lọc/tìm. |
| Admin xử lý hold/thẻ | 2–3/thẻ | Hold: bấm Đã hoàn/Đã đối soát (1/thẻ, ghi chú tùy chọn). Thẻ cào: gõ ghi chú bắt buộc (1) → Ghi nhận/Từ chối (2); nhiều thẻ = lặp lại từng thẻ, không có bulk. |

## Sau

| Flow | Trước | Sau | Đã cắt gì |
|---|---|---|---|
| Duyệt game → đặt → trả → panel | 4 (+1 ví) | 3 ví / 4 QR | Wallet-first: ví đủ tiền chọn sẵn trả ví ở cả /order/ lẫn /customer/order/ (bỏ tick vẫn được, không tự bật lại). Nhớ gói/kỳ hạn/location/OS lần trước (localStorage, deep link thắng). Mã giảm giá tự áp khi rời ô/dán/Enter. |
| Nạp ví | 3 | 2 | Preset mệnh giá 1 chạm tạo hóa đơn ngay (chưa trừ tiền, vẫn quét QR); nhớ số tiền nạp lần trước làm mặc định. |
| Tạo buổi → mời chia tiền | 3–4 | 2 | Tạo buổi tự sao chép link mời (thông báo ở trang chi tiết), nút Chia sẻ (navigator.share, fallback copy), nhớ game/thời lượng/số người chia. |
| Gia hạn | 4 | 2 | "Gia hạn nhanh +kỳ hạn cũ" ngay ở menu dòng/thẻ dịch vụ → hóa đơn → trả. Deep link `#gia-han`. |
| Nâng cấp | 4 | 3 | Menu dòng → deep link `#nang-cap` mở đúng khối, gói đích rẻ nhất chọn sẵn → tạo hóa đơn → trả. |
| Đánh thức server ngủ | 2 | 1–2 | Phím `w` trong panel; deep link `?wake=1` focus nút Đánh thức (không tự đánh thức). |
| Dùng recipe | 3 | 2–3 | Đăng nhập kèm `next` về đúng recipe; nhớ gói lần trước; chỉ 1 gói thì ẩn select, bấm Dùng ngay. |
| Admin xuất bản hàng loạt | n+3 | 3 | "Chọn tất cả đang hiển thị" sau lọc/tìm + "Bỏ chọn hết" → Xuất bản → xác nhận (guard server giữ nguyên). |
| Admin hold/thẻ | 2–3/thẻ | 1/thẻ, bulk n→2 | Ghi chú duyệt thẻ điền sẵn theo hành động (vẫn bắt buộc/sửa được); bulk ghi nhận thẻ rõ mệnh giá qua đúng `resolveCardTopupsBulkByAdmin`; bulk đánh dấu hold đã xử lý kèm xác nhận + audit từng khoản. Thẻ chưa rõ mệnh giá vẫn duyệt từng thẻ. |
| Điều hướng dashboard/panel | click menu | phím tắt | `?` mở bảng phím tắt, `/` nhảy ô tìm kiếm, `g`+phím đi nhanh (customer/admin/panel). Bỏ qua khi đang gõ. |

Logic mặc định thuần ở `src/lib/flow-defaults.ts` (+ test), bulk thẻ ở
`server/card-topup.ts` (+ test).

## Nguyên tắc giữ nguyên

- Xác nhận vẫn bắt buộc: xuất bản/gỡ xuất bản hàng loạt (guard
  server `confirm`), xóa/hủy/hoàn tiền, thao tác phá hủy trong panel.
- Bulk thẻ cào đi qua đúng `resolveCardTopupByAdmin` từng thẻ
  (full-admin, audit trong transaction, thẻ sai mệnh giá vẫn phải
  nhập số tiền cụ thể từng thẻ — không bulk).
- Wallet-first chỉ là chọn sẵn checkbox; server vẫn kiểm số dư +
  idempotency khi submit.
- Lựa chọn đã nhớ nằm ở localStorage máy người dùng, deep link luôn
  thắng; giá trị không còn hợp lệ bị bỏ qua.
