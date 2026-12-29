# Định giá đã duyệt (2026-12-26)

> ✅ Chủ shop đã duyệt hướng định giá lại ngày 2026-12-26 ("ok"):
> game trả theo giờ chơi thật có trần tháng (4GB 350–400₫/h trần
> 89–99k; 8GB 650–700₫/h trần 159–179k; 16GB 1.200–1.300₫/h trần
> 299–349k), code 512MB–4GB ở 9/19/39/69k, free tier ~5% RAM node,
> node OVH đầu tiên chỉ đặt khi cổng cứng tiền đã thu + stock
> Singapore đạt (mục Kinh tế node bên dưới; ngưỡng % chờ duyệt). File này chốt **điểm giá cụ thể trong khung** + lý do.
> Việc còn lại trước khi bán là bước xuất bản (admin lưu cấu hình giá
> + xuất bản gói), xem `docs/launch-checklist.md` mục 0.

Code: `server/pricing.ts` (mặc định + config admin sửa ở **Admin > Mã
giảm giá & giá**, lưu `shop_settings.pricing_config_v1`; override từng
gói trong `provision_config` thắng mặc định). Tiền: số nguyên VND.

## Điểm giá đã chọn và vì sao

### Giờ chơi + trần 30 ngày (dòng chính)

| RAM | ₫/giờ thức | Block 15' | Trần 30 ngày lăn | Hòa vốn trần |
|---|---:|---:|---:|---:|
| 2GB | 200 | 50 | 55.000 | 275h |
| 3GB | 280 | 70 | 75.000 | 268h |
| 4GB | **360** | 90 | **95.000** | 264h |
| 6GB | 520 | 130 | 135.000 | 260h |
| 8GB | **680** | 170 | **169.000** | 248h |
| 10GB | 840 | 210 | 209.000 | 249h |
| 12GB | 1.000 | 250 | 249.000 | 249h |
| 16GB | **1.240** | 310 | **319.000** | 257h |

- Công thức thang giờ: 40₫ cố định/giờ + 80₫/GB tới 12GB; 16GB giảm
  theo lượng. Mọi bậc chia hết cho 4 nên block 15 phút là số nguyên
  đẹp, không có chênh lệch làm tròn ẩn. RAM giữa bậc nội suy tuyến
  tính; dưới 2GB theo đơn giá bậc 2GB (512MB = 50₫/h, 1GB = 100₫/h).
- Neo thị trường VN (fetch công khai 2026-12-26,
  `micahost-review/competitor-refresh2-2026-12-26.md`): giờ chơi 4GB
  đang có mốc 290₫/h (bật) + 30₫/h (tắt) và 600₫/h trần tháng 95k;
  360₫/h nằm giữa hai mốc, trần 95k trùng mốc tháng 95k đã quen
  thuộc. 8GB trần 169k sát mốc tháng 170k của cùng phân khúc. Giá
  tháng 4GB phổ biến 35–95k tùy dòng máy/vị trí; trần 95k ở đầu trên
  của dải đó, đổi lại là auto-sleep + chia tiền + trần cứng — định vị
  trung tính, không so sánh hạ thấp shop nào trong copy/UI.
- Hòa vốn trần ~248–275 giờ thức/30 ngày: khách chơi dưới ~8–9h/ngày
  trả ít hơn gói tháng; khách chơi nặng dừng đúng ở trần. Đây là
  điểm cân bằng để trần là cam kết thật chứ không phải trang trí.

### Cơ chế trần (launch logic, đã có trong code)

- Cửa sổ **30 ngày lăn** (không phải tháng lịch), nhất quán với mốc
  miễn phí đĩa 30 ngày và trần chi tiêu cũ trong `server/shop/sleep.ts`.
- Trần mặc định theo RAM ở bảng trên. Tổng **giờ chơi + phí đĩa** trong
  cửa sổ không vượt trần: block cuối chỉ thu phần còn lại tới trần,
  sau đó ngừng tính tiền — **server chơi tiếp miễn phí**, kể cả đánh
  thức khi ví rỗng, tới khi cửa sổ trượt qua.
- Khách tự đặt trần riêng = ngân sách cứng: chạm trần thì server ngủ
  và chặn đánh thức tới khi nâng trần (hành vi cũ, giữ nguyên).
  Đặt "không giới hạn" = bỏ trần mặc định, khách tự chịu hóa đơn giờ.
- Phí giữ đĩa/world khi ngủ: **1.000 + 1.000/GB mỗi tháng**
  (4GB = 5.000₫), tính theo ngày, **miễn khi thức ≥30h trong 30 ngày
  lăn**, và tính vào trần như trên. Ngày đã tính trước khi đạt mốc
  miễn không hoàn lại.

### Gói tháng 24/7

Giá tháng = trần 30 ngày cùng RAM (bảng trên), CS2 cộng phụ phí disk
**+50.000₫/tháng** (disk lớn; dòng CS2 vẫn chờ điều khoản thương mại
trước khi bán managed). Tháng không bao giờ rẻ hơn trần giờ chơi —
giá trị của nó là bật 24/7, không auto-sleep/metering. Quota RAM
tháng ≤30% RAM bán được (node 32GB → 8,4GB), hết slot → waitlist +
gợi ý giờ chơi/buổi. Preset 32GB không xuất bản tháng trên node 32GB;
16GB chỉ mở khi có node 64GB hoặc slot tháng trống thật.

### Buổi chơi nhóm (session + chia tiền)

| RAM | Buổi 3h | Buổi 5h (1,5×) | Gia hạn +1h |
|---|---:|---:|---:|
| ≤4GB | 8.000 | 12.000 | 2.000 |
| 6–8GB | 14.000 | 21.000 | 3.500 |
| 12GB | 20.000 | 30.000 | 5.000 |
| 16GB | 26.000 | 39.000 | 6.500 |

- Neo theo giờ chơi cùng RAM: buổi ≤4GB 8.000₫ ≈ 7,4× tiền giờ thuần
  3h (1.080₫) — phần chênh là trọn gói nhóm: giữ slot giờ cao điểm,
  link chia tiền VietQR từng người (chia 4 = 2.000₫/người), giữ
  world/backup, không ai phải nạp ví ứng hộ. Giá cũ 20.000₫ (18× giờ
  thuần mới) không còn đứng vững cạnh giá giờ đã duyệt nên hạ theo.
- Gói buổi (bundle) 5/10/20 buổi giảm **5/10/15%**, hạn 90/180/365
  ngày — giữ nguyên. Chia tiền luôn số nguyên VND, chủ buổi gánh phần
  lẻ làm tròn.
- Buổi đầu ≤4GB/3h: **4.000₫** (một lần/tài khoản chưa từng trả tiền
  buổi; chia 4 = 1.000₫/người). Mức cũ 9.000₫ cao hơn giá buổi mới
  nên hạ xuống nửa giá.
- UI chia tiền gợi ý nạp ví từ 20.000₫ một lần thay vì nhiều QR nhỏ.

### Code/bot + free tier

| Gói | RAM | CPU | Disk | Egress | Giá/tháng | Pay-by-run |
|---|---:|---:|---:|---|---:|---:|
| Free | 256MB | 0,1 vCPU | 512MB | 2 Mbps · 10GB | 0 | — |
| Mini | 512MB | 0,25 vCPU | 2GB | 5 Mbps · 50GB | 9.000 | 25₫/h |
| Standard | 1GB | 0,5 vCPU | 5GB | 10 Mbps · 100GB | 19.000 | 50₫/h |
| Plus | 2GB | 1 vCPU | 10GB | 25 Mbps · 300GB | 39.000 | 100₫/h |
| Pro | 4GB | 2 vCPU | 20GB | 50 Mbps · 600GB | 69.000 | 175₫/h |

- Pay-by-run (auto-sleep) hòa vốn ~360–394 giờ thức/tháng, trần 30
  ngày = giá tháng. Bot gateway 24/7 trả tháng.
- Sandbox áp cứng vào container, chỉ quảng bá cái đã triển khai:
  CPU/RAM/disk/pids theo gói, không root (user thường, bỏ mọi
  capability, `no-new-privileges`), rootfs chỉ đọc + `/tmp` giới hạn,
  egress có trần tốc độ + quota tháng, bot/cron chỉ kết nối ra,
  app/worker đúng 1 cổng HTTP, token che ••••, chống đào coin/spam/
  DDoS/quét mạng theo `CODE_TOS_RULES_VI`.
- **Free tier**: pool = `freePoolPercentOfNode` (mặc định 5%) × tổng
  RAM node (32GB → 1,6GB ≈ 6 gói 256MB), tính trong
  `server/publish.ts` (`freePoolState`, hiện trong `quotaState`),
  **không ăn quota tháng game**. Một dịch vụ free còn hạn mỗi tài
  khoản, kỳ hạn 1 tháng, không coupon, tự ngủ khi trống. Pool đầy
  hoặc đã có gói free → đơn bị chặn với lý do rõ ràng. Gói free là
  gói 0₫ duy nhất được xuất bản. Gia hạn free: hết hạn thì đăng ký
  lại nếu pool còn slot (chưa có luồng gia hạn 0₫ tự động — xem cờ
  tồn đọng trong báo cáo triển khai).

### Promo / coupon

- `THANGDAU25`: tháng đầu gói game **−25%**, một lần/tài khoản, trong
  quota slot tháng; gia hạn giá đầy đủ. Giữ nguyên: trên thang mới
  4GB tháng đầu còn 71.250₫.
- `CODEMINI50` (mới): Code Mini tháng đầu **−50% còn 4.500₫**, một
  lần/tài khoản. Mã cũ `CODEMINI9K` bị seed tắt: giảm cố định
  10.000₫ trên giá Mini mới 9.000₫ sẽ thành miễn phí ngoài ý muốn.
- Nạp ví VietQR từ 100.000₫ tặng thêm 2% số dư (chỉ kênh ngân hàng/
  SePay). Thẻ cào ghi nhận 82% mệnh giá, hiển thị trước khi nạp;
  cổng thật chưa ký nên mặc định đóng (`docs/card-topup.md`).
- Hoàn tiền 72 giờ đơn đầu về ví (buổi đã chơi không hoàn; bundle chỉ
  hoàn phần chưa dùng) — xem `/refund/`.

## Kinh tế node và cổng đặt node đầu tiên

Node Rise-Game-1 32GB Singapore ~US$72/tháng + US$72 cài đặt theo
bảng giá USD Asia (catalog SG niêm yết S$96,24 + S$96,24 cài đặt;
checkout SG tính theo SGD/thuế thật lúc đặt — cổng cứng dưới đây
vẫn dùng mốc USD quy đổi cho tới khi chủ shop chốt số checkout)
(`docs/ovh-source.md`, kiểm chứng 2026-12-26/28) ≈ 2,07tr ₫/tháng gồm
phân bổ phí cài đặt 12 tháng ở 26.500₫/USD; RAM bán được 28GB sau dự
phòng host → chi phí ~73,8k/GB-tháng khi đầy 100%.

Nói thẳng: ở giá đã duyệt, **giờ chơi thuần trên node 32GB không tự
hòa vốn** — toàn bộ 28GB thức 24/7 ở ~85₫/GB-giờ cũng chỉ ~1,71tr
₫/tháng, và trần còn cắt phần trên. Giá này là giá ra mắt để kiểm
chứng nhu cầu; hòa vốn cần tổ hợp: oversell RAM có kiểm soát (server
game hiếm khi dùng hết RAM cấp), buổi nhóm giờ cao điểm, code filler
lấp RAM lúc game ngủ, và/hoặc node 64GB rẻ hơn theo GB (Rise-Game-2
~US$100, bán được ~60GB → ~47,8k/GB-tháng). Mốc rà soát: sau 60–90
ngày bán thật, đối chiếu doanh thu/GB-tháng và tỉ lệ chạm trần để
quyết định giữ/tăng giá hoặc đổi cỡ node.

**Cổng pre-commitment (cổng cứng, sửa 2026-12-28)**: cổng cũ
"waitlist/pre-commitment đạt ~60–70% chi phí node" quá lạc quan (cộng
waitlist chưa trả, so với chi phí tháng đã phân bổ setup) — nay chỉ là
số nhu cầu tham khảo ở Admin. Cổng quyết định đặt node đầu tiên là
đồng thời: **(1) tiền ĐÃ THU thật** (hóa đơn dịch vụ/buổi đã trả, chưa
hoàn; nạp ví/waitlist/quan tâm chưa trả không tính) đạt **ngưỡng %
tiền mặt tháng đầu gồm phí cài đặt** — mặc định đề xuất **100%** của
(US$72 + US$72) × 26.500 = **3.816.000₫ chưa thuế**, ngưỡng cuối chờ
chủ shop duyệt, cấu hình ở `shop_settings.commitment_gate_config_v1`;
và **(2) node đích thật sự orderable ở Singapore** lúc đó (stock watch
Admin → Checklist ra mắt; 2026-12-28 cả KS-GAME-sgp lẫn
RISE-GAME-1-sgp đều `unavailable`). Slot gói tháng đợt đầu cap theo
RAM vật lý node đích (32GB → bán được 28GB → cap tháng 8,4GB ≈ 2 slot
4GB). Đây là cổng quyết định, không phải logic mua tự động: đặt hàng
thật vẫn khóa cứng sau cờ duyệt và quyết định của chủ shop
(`docs/ovh-source.md` mục 3).

## Seed, DB hiện hữu và migration cho operator

- DB mới: draft game seed giá tháng = trần cùng RAM; draft code seed
  đủ Free/Mini/Standard/Plus/Pro (10 egg × 5 tier); coupon
  `THANGDAU25` + `CODEMINI50` bật sẵn.
- Seed **không ghi đè** giá/trạng thái admin đã đặt (chỉ điền giá khi
  còn NULL và draft chưa mở bán; coupon seed dùng INSERT OR IGNORE).
  Ngoại lệ duy nhất: `CODEMINI9K` bị tắt như giải thích ở trên.
- DB đã lưu cấu hình giá cũ (`pricing_config_v1`): cấu hình đã lưu vẫn
  thắng mặc định mới — giá không tự đổi sau lưng admin. Operator áp
  giá đã duyệt bằng preset **"Giá đã duyệt 26/12/2026"** trong
  Admin > Mã giảm giá & giá (chỉ điền form, rà soát rồi bấm Lưu; lưu
  sẽ đồng bộ thang tháng theo thang trần), sau đó rà giá draft ở
  Admin > Xuất bản & quota trước khi xuất bản. Draft code cũ
  (Mini 256MB 19k…) không tự đổi giá: sửa giá inline hoặc xóa draft
  template chưa sửa để seed lại theo tier mới.

## Xuất bản + quota + waitlist (admin)

Màn **Admin > Xuất bản & quota** (`/admin/publish/`, quyền staff bit
0): duyệt draft game + code theo dòng/game, sửa giá inline, xuất
bản/gỡ hàng loạt có hộp xác nhận — atomic và ghi nhật ký từng gói.
Code: `server/publish.ts`.

Guardrail quota: quota RAM tháng = `quotaPercent` (mặc định 30%) ×
RAM bán được (node − dự phòng host). RAM đã bán tính từ service tháng
game còn hạn (buổi chơi và pay-by-play không tính; đơn chưa thanh
toán không giữ quota; code/bot là filler ngoài quota; free tier tính
vào pool 5% riêng). Xuất bản gói lớn hơn quota còn lại, hoặc khi quota
đã đầy, bị chặn trừ khi admin ghi lý do override (audit kèm ảnh chụp
quota). Preset 32GB chặn cứng trên node 32GB. Tạo đơn tháng game cũng
kiểm tra quota trong transaction: hết slot → lỗi `monthly quota
full`, khách vào **waitlist** (theo từng gói, FIFO, một entry
active/khách/gói). Đơn free kiểm tra pool + một-gói/tài khoản trong
cùng transaction.

Waitlist: có slot trống hệ thống báo theo thứ tự vào hàng, giữ slot
`waitlistHoldHours` (mặc định 48h, phần giữ tính vào quota; hết hạn
giữ thì entry expire). Báo qua email khi SMTP sẵn sàng; chưa có SMTP
hoặc mode `mock` thì ghi nhận mock trong hàng đợi + nhật ký, mode
`off` tắt báo tự động. Cấu hình node/quota/free-pool/giữ slot/mode lưu
`shop_settings.publish_config_v1`.
