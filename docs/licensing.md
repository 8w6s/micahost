# Giấy phép bán hosting game (GSP licensing, 2026-12-27)

Micahost thu tiền chạy server game của hãng khác (GSP = game server
provider). Được bán hay không tùy điều khoản từng hãng — không có một
câu trả lời chung. Tài liệu này ghi trạng thái đã rà soát, nguồn điều
khoản gốc đã kiểm chứng, và guardrail trong code. **Đây không phải tư
vấn pháp lý** và không khẳng định game nào "sạch giấy phép" ngoài đúng
nội dung điều khoản công khai đã đọc tại ngày kiểm chứng; điều khoản
hãng có thể đổi, phải đọc lại trước khi mở bán thật.

Nguồn sự thật trong code: `server/gsp-licensing.ts` (registry + policy).
Mỗi egg game mirror trạng thái ở tag `gsp:<status>`; test bắt hai nơi
khớp nhau. Đổi trạng thái = sửa cả registry lẫn tag egg sau khi kiểm
chứng lại điều khoản. **Không có override trong admin** — lý do override
quota không mở được chặn giấy phép.

## Trạng thái

| Trạng thái | Nghĩa | Xuất bản/đặt hàng/buổi/waitlist | Đăng ký quan tâm |
|---|---|---|---|
| `allowed` | Điều khoản hãng cho phép bán hosting thương mại | Được | Bình thường, tính cổng pre-commit |
| `allowed-conditions` | Thu tiền được khi giữ điều kiện của hãng | Được, kèm cảnh báo điều kiện cho admin | Bình thường, tính cổng |
| `consent-required` | Cấm thuê/dùng thương mại khi chưa có đồng ý bằng văn bản | **Chặn cứng** | Nhận dạng nhu cầu (demand-only): không tính cổng, chỉ báo khi bán được thật |
| `unverified` | Chưa xác nhận được quyền bán trong điều khoản hãng | **Chặn cứng** | Demand-only như trên |
| `held` | Tạm giữ khỏi bán quản lý chờ rà soát điều khoản/kỹ thuật | **Chặn cứng** | Không nhận |
| `unreviewed` | Chưa rà soát | Được nhưng admin thấy cảnh báo; khách không thấy tuyên bố đã rà soát | Bình thường, tính cổng |

Guardrail áp ở mọi đường tiền: xuất bản hàng loạt (`bulkPublish`), lưu
gói trong catalog editor (`assertCatalogSaveAllowed` qua
`saveCatalogProduct`), tạo đơn (`createOrder`, kể cả gói legacy đã bật
tay), thuê buổi + mua gói buổi (`createRentalSession`,
`buySessionBundle`, `listSessionProducts`), waitlist
(`joinWaitlist`/`notifyWaitlistIfSlotFree`). Interest demand-only bị loại
khỏi tổng cổng pre-commit (`precommitGateState.interestExcluded*`, admin
thấy dòng riêng) và không bao giờ được báo "đã mở bán" khi game chưa bán
được (`notifyInterestIfSalesOpen`). Trang `/games/` + `/games/<slug>/`
hiện nhãn/thông báo giấy phép VI/EN, không hiện giá/CTA mua cho game
chưa bán được; `held` không hiện form quan tâm.

## Bảng game đã rà soát (kiểm chứng 2026-12-27)

| Game | Trạng thái | Căn cứ (điều khoản gốc) |
|---|---|---|
| Factorio | `allowed` | Terms of Service của Wube ghi rõ được dùng bản headless server miễn phí để chạy dịch vụ thương mại cung cấp server cho người chơi (Wube giữ quyền yêu cầu dừng nếu có vấn đề). https://www.factorio.com/terms-of-service |
| Minecraft Paper/Modded/Bedrock | `allowed-conditions` | EULA cấm dùng thương mại khi chưa được phép; Usage Guidelines cho host/thu tiền server theo điều kiện: giá truy cập như nhau cho mọi người, chỉ tài khoản Minecraft thật (online-mode), người trả tiền dùng được mọi mod đã bật (trừ công cụ admin), tự sở hữu/kiểm soát server, không mặc định pay-to-win. https://www.minecraft.net/en-us/eula (kèm Usage Guidelines mà EULA dẫn tới) |
| Valheim | `consent-required` | EULA Coffee Stain (cập nhật 2025-06-11) mục 5.2.1 cấm share/rent/resell/dùng thương mại; 5.2.4 cấm dùng công khai/thương mại khi chưa có prior written consent. Chỉ bán khi có đồng ý bằng văn bản đã xác nhận. https://www.valheim.com/eula/ |
| Terraria / tModLoader | `unverified` | Chưa tìm thấy quyền bán hosting thương mại rõ ràng trong điều khoản Re-Logic kiểm chứng được; điều khoản tModLoader chỉ phủ tModLoader, không phủ bán hosting Terraria. Không coi là sạch giấy phép. https://re-logic.com/terms-of-use |
| Core Keeper | `unverified` | Dedicated server tool miễn phí/tải anonymous, nhưng chưa xác nhận được quyền bán hosting thương mại trong điều khoản Pugstorm/Fireshine. Không coi là sạch giấy phép. |
| FiveM | `held` | Creator Platform License Agreement của Rockstar/Cfx.re kèm quy tắc authorized host: chỉ host được ủy quyền mới bán server FiveM được, monetization bị giới hạn (Tebex-only…). Giữ tới khi Micahost là authorized host hoặc rà soát xong điều khoản. https://fivem.net/terms |
| Counter-Strike 2 | `held` | Giữ chờ rà soát điều khoản GSLT/bán hosting thương mại; có GSLT token không đồng nghĩa đã xác nhận quyền bán hosting. |
| DayZ | `held` | DayZ Server EULA của Bohemia: chỉ dùng phi thương mại, cấm rent/resell/dùng thương mại khi chưa được phép; monetisation cần Bohemia duyệt. Giữ tới khi xác nhận được đường xin phép. https://store.steampowered.com/eula/223350_eula_0 |
| Sons of the Forest | `held` | Giữ chờ rà soát điều khoản bán hosting; server Windows-only chạy Wine cũng chưa kiểm chứng trong Micahost. |

Game còn lại trong catalog (Palworld, Rust, ARK Evolved, Project
Zomboid, Garry's Mod, 7 Days to Die, Satisfactory, V Rising) là
`unreviewed`: chưa rà soát điều khoản bán hosting. Admin thấy cảnh báo
trên từng gói nháp/ứng viên xuất bản; nên rà soát xong từng game trước
khi mở bán game đó, rồi ghi vào bảng này + registry.

## Cách mở chặn một game

1. Kiểm chứng điều khoản gốc hiện hành của hãng (hoặc nhận đồng ý bằng
   văn bản, lưu ngoài repo — không commit thư từ pháp lý vào git).
2. Đổi trạng thái trong `GSP_REGISTRY` (`server/gsp-licensing.ts`) kèm
   `basis`/`sourceUrl`/`checkedAt` mới, đổi tag `gsp:*` trong egg.
3. Cập nhật bảng trên; chạy test (`server/gsp-licensing.test.ts` bắt
   registry/tag khớp và guardrail còn nguyên).
4. Interest demand-only đã đăng ký sẽ được báo khi game bán được + gói
   xuất bản + node bật, qua luồng notify sẵn có.

Lưu ý vận hành Minecraft để giữ điều kiện Mojang: giá như nhau cho mọi
người cho cùng gói, online-mode bật mặc định, không bán rank/perk
pay-to-win mặc định trong panel, không dùng logo/tên Mojang gây hiểu
nhầm chính thức. Factorio: chỉ dùng bản headless miễn phí, không phân
phối lại game/asset trả phí.
