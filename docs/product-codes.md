# Mã sản phẩm `M*-xRRX`

Mỗi sản phẩm trong catalog có một mã ngắn để khách và nhân viên đọc,
nói và tìm nhanh, ví dụ khi hỗ trợ: “gói **MC-0811** của bạn…”.

## Định dạng

```
M * - x R R X
│ │   │ └┬┘ └─ thứ tự trong nhóm + vùng (0–9)
│ │   │  └──── mã vùng hai chữ số theo phân cấp
│ │   └─────── mã nhóm sản phẩm trong dịch vụ (0–9)
│ └─────────── chữ dịch vụ
└───────────── Micahost
```

Ví dụ: **MC-0811** = code/bot, nhóm 0, vùng **81**, thứ tự 1.
Mã vùng phân cấp: chữ đầu là khu vực, chữ sau là thành phố trong
khu vực — **8 = châu Á, 81 = Singapore**.

| Chữ | Dịch vụ |
| --- | --- |
| `G` | Server game |
| `C` | Code / Bot (bot Discord/Telegram, web/API, worker, cron) |
| `H` | Hosting ứng dụng |
| `V` | VPS (chỉ khi dòng VPS được bật; hiện ẩn sau cờ) |

## Vùng (`RR`)

Bảng vùng tập trung ở `PRODUCT_REGIONS` trong
`src/lib/id.ts`; thêm vùng mới chỉ sửa bảng đó.

| Mã | Khu vực | Thành phố |
| --- | --- | --- |
| `81` | 8 — châu Á | Singapore (mặc định, node đầu) |
| `82` | 8 — châu Á | Tokyo |
| `83` | 8 — châu Á | Hà Nội |
| `11` | 1 — Bắc Mỹ | Los Angeles |
| `41` | 4 — châu Âu | Frankfurt |

Vùng của sản phẩm suy từ location đầu tiên khớp bảng; chưa gắn
location thì dùng vùng mặc định `81` Singapore.

## Nhóm (`x`)

- **Game `MG`**: nhóm theo họ game — `0` Minecraft, `1` sinh tồn PvP
  (Rust/ARK/DayZ), `2` sinh tồn co-op (Valheim/Sons of the Forest/
  7 Days to Die), `3` co-op nhẹ (Palworld/Core Keeper/Terraria),
  `4` sandbox/RP/FPS (Garry's Mod/FiveM/CS2), `5` xây dựng/tự động hóa
  (Satisfactory/Factorio), `6` zombie/RPG (Project Zomboid/V Rising),
  `9` dự phòng cho egg chưa khai báo nhóm.
- **Code/Bot `MC`**: nhóm theo tier giới hạn — `0` Free, `1` Mini,
  `2` Standard, `3` Plus, `4` Pro; thứ tự là egg trong tier.
- **Hosting `MH`** và **VPS `MV`**: hiện một nhóm `0`, thứ tự theo gói.

Mỗi nhóm + vùng tối đa 10 sản phẩm (thứ tự `0`–`9`), mỗi dịch vụ tại
một vùng tối đa 100 mã. Nhóm đầy thì bộ cấp mã tràn sang nhóm trống
tiếp theo trong cùng dịch vụ + vùng; hết 100 mã thì báo lỗi rõ thay
vì cấp trùng.

## Quy tắc vận hành

- Nguồn sự thật duy nhất: `src/lib/id.ts` (định dạng, bảng
  chữ dịch vụ, bảng vùng, bảng nhóm, bộ cấp mã). Không nơi nào khác
  tự ghép mã — đúng quy luật cấm hardcode (`docs/no-hardcode.md`).
- Mã lưu bền ở `catalog_products.product_code`, duy nhất toàn catalog
  (unique index). Cấp một lần khi seed/backfill hoặc khi admin tạo gói;
  đổi tên, giá hay cấu hình **không** đổi mã.
- Mã định dạng cũ `M*-xX` (chưa có vùng) được migrate tự động khi
  seed: chèn mã vùng theo location, giữ nguyên nhóm + thứ tự
  (`MG-01` → `MG-0811`).
- Artifact không phải sản phẩm bán (demo, gói custom sinh khi checkout,
  ví nạp tiền) không có mã.
- Egg game mới: khai báo nhóm trong `GAME_PRODUCT_GROUPS` trước khi mở
  bán, nếu không sản phẩm rơi vào nhóm dự phòng `9`.
- Admin thêm gói (chọn dịch vụ + vùng, mã tự cấp), sửa vùng (tái mã
  giữ nhóm + thứ tự nếu mã đích trống) và xóa gói chưa có đơn; gói đã
  có đơn không xóa được, chỉ tắt mở bán.
- Mã hiện trên thẻ gói ở catalog, bảng gói trong admin, thẻ dịch vụ
  admin và ticket hỗ trợ (danh sách + chi tiết); tìm ticket/dịch vụ
  theo mã cũng được, ví dụ gõ `MC-0811`.
