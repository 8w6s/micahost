# Nạp ví bằng thẻ cào (82% mệnh giá)

Trạng thái: **đã có luồng + adapter, chưa có cổng thẻ thật**. Mặc định
ĐÓNG (không cấu hình = form hiện "chưa mở", không nhận thẻ). Tỷ lệ ghi
nhận lấy từ `pricing_config_v1.cardTopupCreditBps` (mặc định 8200 =
82%, sửa ở Admin > Mã giảm giá & giá, chỉ quản trị tối cao); mỗi thẻ
snapshot tỷ lệ + số ghi nhận tại lúc gửi.

## Luồng

Khách chọn loại thẻ (Viettel/Mobifone/Vinaphone/Vietnamobile/Zing/
Garena/Vcoin) + mệnh giá (10k–1.000k) + serial + PIN ở Ví & Nạp tiền.
UI hiện số thực nhận trước khi gửi (thẻ 50.000 ₫ → 41.000 ₫). Gửi thẻ
tạo bản ghi `pending` rồi gọi cổng gạch thẻ:

- Cổng báo thành công đúng mệnh giá → cộng ví đúng một lần
  (`wallet_transactions` type `topup`, reference `card_topup`).
- Thẻ sai/đã dùng → `rejected`, không cộng, khách thấy thông báo rõ
  VI/EN.
- Sai mệnh giá → `needs_review` (không tự cộng theo khai báo; cổng thẻ
  VN thường phạt ~50% khi sai mệnh giá) chờ admin duyệt tay.
- Cổng không phản hồi → giữ `pending`; callback cổng
  (`POST /api/payments/card/callback`, HMAC-SHA256 raw body, header
  `x-mica-signature`) hoặc poll ("Kiểm tra lại" của khách / "Hỏi lại
  cổng" của admin / `reconcilePendingCardTopups`) đối soát sau.
  Callback replay và poll đua nhau vẫn chỉ cộng một lần.

Admin: hàng đợi thẻ `pending`/`needs_review` ở **Admin > Cần xử lý**
(kèm cấu hình cổng). Duyệt tay credit/reject + đổi cấu hình cổng chỉ
quản trị tối cao, ghi `admin_audit_logs` cùng transaction cộng ví.

## An toàn

- PIN/serial không lưu plaintext, không log: chỉ HMAC-SHA256 (pepper
  `MICAHOST_SESSION_SECRET`) + 4 ký tự cuối. Cùng một thẻ gửi lại (bất
  kỳ tài khoản/trạng thái) bị chặn trùng.
- Idempotency key bắt buộc cho POST gửi thẻ; rate limit 6 thẻ/10 phút/
  tài khoản, 20/10 phút/IP, trần 20/ngày, 5 thẻ bị từ chối/giờ.
- Callback thiếu secret ở production → từ chối (fail closed).
- Mock provider (dev/test: PIN kết thúc `0000` = thẻ sai, `9999` = kẹt
  pending, còn lại thành công) bị **chặn khởi động ở production**:
  `MICAHOST_CARD_MOCK=1` là lỗi env:check (thẻ demo cộng số dư thật);
  settings trong DB cũng không bật được mock ở production.

## Cấu hình cổng thật (khi có hợp đồng)

Env thắng settings Admin (`card_topup_settings_v1`, API key + callback
secret mã hoá at-rest bằng secret-box):

```
MICAHOST_CARD_PROVIDER_URL=https://<gateway>
MICAHOST_CARD_PARTNER_ID=<partner id>
MICAHOST_CARD_API_KEY=<partner key>
MICAHOST_CARD_CALLBACK_SECRET=<secret ký callback>
```

Adapter HTTP hiện theo mẫu "charging v2" phổ biến ở cổng thẻ VN:
`POST {base}/chargingws/v2`, `command=charging|check`,
`sign=md5(partner_key+code+command+partner_id+request_id+serial+telco)`,
status `1`=thành công, `2`=sai mệnh giá, `3`=lỗi, `99`=đang xử lý.
**Phải đối chiếu endpoint/chữ ký/status/callback của cổng được chọn và
sửa adapter + test tương ứng trước khi bật** — chưa kiểm chứng với cổng
thật nào.

## Nghiên cứu cổng thẻ VN (2026-12-26, cần kiểm chứng lại khi ký)

- Mẫu API merchant "charging v2" + callback + `getfee` theo partner là
  chuẩn phổ biến (vd tài liệu tích hợp Nappay.vn:
  https://nappay.vn/news/cach-tich-hop-ket-noi-api-doi-the-mua-the-nap-game.html).
- Biểu phí đổi thẻ công khai (vd Siêu Thị Thẻ,
  https://sieuthithe.vn/news/doi-the-cao-sang-tien-mat-tu-dong-247-bang-chiet-khau-2026)
  cho thấy chiết khấu **theo nhà mạng + mệnh giá**, không phẳng:
  Viettel 10k ~21%, 20–30k ~22%, 50k+ ~17,5%; Vinaphone 10k ~24,7%
  giảm còn ~13,5–17,5% ở mệnh giá lớn; Mobifone ~17,2% phẳng. Sai mệnh
  giá bị phạt 50% trên mệnh giá nhỏ hơn. Phí đối tác API có thể tốt hơn
  biểu lẻ, nhưng **82% phẳng sẽ lỗ ở thẻ Viettel/Vinaphone 10–30k** nếu
  phí cổng >18%. Trước khi mở thật nên: (1) đàm phán biểu phí API theo
  sản lượng, (2) cân nhắc tỷ lệ ghi nhận theo mệnh giá/nhà mạng hoặc
  mệnh giá tối thiểu 50k, (3) xác nhận chính sách sai mệnh giá, thời
  gian gạch thẻ, callback retry, đối soát/rút tiền và điều khoản pháp
  lý (hợp đồng merchant, KYC, thuế) với cổng được chọn.
