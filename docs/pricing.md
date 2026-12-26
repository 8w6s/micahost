# Định giá mặc định (áp từ nghiên cứu 2026-12-26)

> ⚠️ Đây là giá **mặc định trong code**, chưa phải giá bán đã duyệt.
> Đề xuất định giá lại (game theo giờ chơi thật 350–400₫/h ở 4GB trần
> 89–99k/tháng…, code 9/19/39/69k) đang chờ chủ shop chốt — cổng quyết
> định ở `docs/launch-checklist.md` mục 0. Không xuất bản gói nào trước
> khi chốt; checklist ra mắt cảnh báo tới khi cấu hình giá được lưu.

Nguồn: `micahost-review/pricing-2026-12-26.md` (thị trường VN + margin node
OVH Rise-Game-1 Singapore). Code: `server/pricing.ts` (mặc định + config
admin sửa ở **Admin > Mã giảm giá & giá**, lưu `shop_settings.pricing_config_v1`;
override từng gói trong `provision_config` thắng mặc định). Tiền: số nguyên VND.

## Kinh tế node (vì sao giá như vậy)

Node 32GB ~2.067.000 ₫/tháng, RAM bán được 28GB → chi phí 73,8k/GB-tháng
khi đầy 100%, trong khi thị trường VN bán gói tháng 7,5–28k/GB. Gói tháng
24/7 là **loss-maker** trên node này ở mọi giá bán được → dòng phụ premium
+ quota. **Session gánh node** (hòa vốn ~49% slot-đêm ở 20k/buổi).
Pay-by-play giữ chân/lấp giờ thấp điểm; code là filler lấp RAM lúc game ngủ.

## Session (buổi + chia tiền)

| RAM | Buổi 3h | Buổi 5h (1,5×) | Gia hạn +1h |
|---|---:|---:|---:|
| ≤4GB | 20.000 ₫ (sàn) | 30.000 ₫ | 5.000 ₫ |
| 6–8GB | 25.000 ₫ | 38.000 ₫ | 7.000 ₫ |
| 12GB | 35.000 ₫ | 53.000 ₫ | 10.000 ₫ |
| 16GB | 45.000 ₫ | 68.000 ₫ | 13.000 ₫ |

- Giá theo RAM, không suy từ giá tháng/240 nữa. Gia hạn không chạm sàn buổi.
- Gói buổi (bundle) 5/10/20 buổi giảm **5/10/15%**, hạn 90/180/365 ngày.
- Buổi đầu ≤4GB/3h: **9.000 ₫**, một lần/tài khoản chưa từng trả tiền buổi.
- UI chia tiền gợi ý nạp ví từ 50.000 ₫ một lần thay vì nhiều QR nhỏ.

## Pay-by-play (tự ngủ)

- Giờ thức: **200 ₫/GB-giờ** (4GB = 800 ₫/giờ), block 15 phút, tối thiểu
  15 phút/lần thức, trần chi tiêu 30 ngày mặc định = giá tháng.
- Phí giữ đĩa/world khi ngủ: **1.000 + 1.000/GB mỗi tháng**
  (2GB 3k · 4GB 5k · 6GB 7k · 8GB 9k · 12GB 13k · 16GB 17k), tính theo
  ngày, **miễn khi thức ≥30h trong 30 ngày lăn** (đánh giá lúc tính phí;
  ngày đã tính trước khi đạt mốc không hoàn lại).

## Gói tháng game (draft gợi ý, admin duyệt)

Thang premium theo RAM, seed vào draft `enabled=0` (chỉ điền khi giá còn
NULL, không ghi đè giá admin đã đặt):

2GB 79k · 3GB 115k · 4GB 149k · 6GB 219k · 8GB 289k · 10GB 359k ·
12GB 429k · 16GB 569k. CS2 cộng phụ phí disk **+50k/tháng**.
Preset 32GB: không giá/không xuất bản tháng trên node 32GB (chỉ buổi/
pay-by-play có kiểm soát slot). Quota: tổng RAM tháng ≤30% node
(≈8GB/32GB, ≈18GB/64GB), hết slot → waitlist + gợi ý buổi/pay-by-play.

## Code/bot (filler)

Mini 19.000 ₫ · Standard 39.000 ₫ · Pro **69.000 ₫**/tháng.
Pay-by-run cho cron/tool ngủ được: 50/100/200 ₫/giờ, trần 30 ngày = giá
tháng. Mini tháng đầu 9.000 ₫ (mã `CODEMINI9K`) hoặc trial 7 ngày khi mở bán.

## Thanh toán + promo

- Nạp ví VietQR từ 100.000 ₫: **tặng thêm 2%** số dư (chỉ kênh ngân hàng/
  SePay, không áp phần chia buổi, crypto/PayPal).
- Thẻ cào ghi nhận **82% mệnh giá** vào ví, hiển thị số thực nhận trước
  khi nạp (thẻ 20k → 16.400 ₫). Luồng + adapter đã có, cổng thật chưa
  ký nên mặc định đóng — xem `docs/card-topup.md` (kèm cảnh báo 82%
  phẳng có thể lỗ ở thẻ nhỏ nếu phí cổng >18%).
- Tháng đầu gói game **−25%** mã `THANGDAU25` (chỉ tháng đầu, một lần/
  tài khoản, trong quota slot tháng; gia hạn giá đầy đủ).
- Hoàn tiền **72 giờ đơn đầu** về ví (buổi đã chơi không hoàn; bundle chỉ
  hoàn phần chưa dùng theo giá/buổi đã trả) — xem `/refund/`.

## Xuất bản + quota + waitlist (admin)

Màn **Admin > Xuất bản & quota** (`/admin/publish/`, quyền staff bit 0):
duyệt 57 draft game + 30 draft code theo dòng/game, sửa giá inline, xuất
bản/gỡ hàng loạt có hộp xác nhận — atomic (một gói lỗi, không gói nào
đổi) và ghi nhật ký từng gói. Code: `server/publish.ts`.

Guardrail quota: quota RAM tháng = `quotaPercent` (mặc định 30%) × RAM
bán được (node − dự phòng host; node 32GB → bán được 28GB → quota
8,4GB). RAM đã bán tính từ service tháng game còn hạn (buổi chơi và
pay-by-play không tính; đơn chưa thanh toán không giữ quota; code/bot
là filler ngoài quota). Xuất bản gói lớn hơn quota còn lại, hoặc khi
quota đã đầy, bị chặn trừ khi admin ghi lý do override (audit kèm ảnh
chụp quota). Preset 32GB (và mọi gói > trần tháng 16GB) chặn cứng trên
node 32GB. Tạo đơn tháng game cũng kiểm tra quota trong transaction:
hết slot → lỗi `monthly quota full`, khách được đưa sang trang gói để
vào **waitlist** (theo từng gói, FIFO, một entry active/khách/gói).

Waitlist: có slot trống (service chấm dứt, nâng quota, hoặc admin bấm
kiểm tra) hệ thống báo theo thứ tự vào hàng cho gói vừa quota còn lại,
giữ slot `waitlistHoldHours` (mặc định 48h, phần giữ tính vào quota để
người khác không chen; hết hạn giữ thì entry expire). Báo qua email
khi SMTP sẵn sàng; chưa có SMTP hoặc mode `mock` thì ghi nhận mock
trong hàng đợi + nhật ký, mode `off` tắt báo tự động. Cấu hình node/
quota/giữ slot/mode lưu `shop_settings.publish_config_v1` (quota % mặc
định lấy từ `pricing_config_v1.monthlyQuotaPercentOfNode`).
