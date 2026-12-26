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
(`joinWaitlist`/`notifyWaitlistIfSlotFree`). Bughunt24 (2026-12-27) bịt
các đường tiếp nối của dữ liệu legacy: cờ orderable dùng chung
(`isCatalogProductOrderable` — home/order/services/status/coupon/
`/api/catalog`/nâng cấp gói), admin tạo service trực tiếp, kiểm lại
lúc tiền về (`applyInvoicePaidTransition`: hóa đơn cũ của game bị chặn
được cộng ví đúng một lần, không tạo/gia hạn/nâng cấp), phát hành hóa
đơn gia hạn tay + tự động, trả phần chia/cover/QR khách/gia hạn buổi/
đổi credit gói buổi, và chuyển sang trả theo giờ chơi. Hạn đã trả của
service cũ không bị đụng — chỉ tiền mới bị từ chối. Interest demand-only
bị loại khỏi tổng cổng pre-commit (`precommitGateState.interestExcluded*`,
admin thấy dòng riêng; waitlist legacy của game bị chặn cũng loại khỏi
cam kết và gộp vào dòng loại trừ) và không bao giờ được báo "đã mở bán"
khi game chưa bán được (`notifyInterestIfSalesOpen`). Trang `/games/` +
`/games/<slug>/` hiện nhãn/thông báo giấy phép VI/EN, không hiện
giá/CTA mua cho game chưa bán được; `held` không hiện form quan tâm.

Publishable tính lại 2026-12-27: 7 egg bán được / 21 gói game, trong
đó 13 gói ≤8GB xuất bản không cần override quota trên node 32GB mặc
định, 8 gói 10–16GB cần override quota, 36 gói chặn cứng giấy phép
(chi tiết + danh sách ở `docs/production-deploy.md` mục 7).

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
| Rust | `allowed-conditions` | Community Server and Hosting Guidelines của Facepunch (cập nhật 2025-07-15): được monetise community server, gồm thu phí/subscription cho việc dùng server, với điều kiện ghi rõ không chính thức, người đã mua Facepunch DLC vẫn truy cập tự do, không cấp DLC cho người chưa mua/bypass kiểm tra sở hữu, không phân phối game gốc; Facepunch giữ quyền rút phép. https://facepunch.com/legal/servers |
| Garry's Mod | `allowed-conditions` | Cùng guidelines Facepunch như Rust (Garry's Mod được nêu tên trong đó) và cùng điều kiện ghi nhãn không chính thức/DLC/không phân phối game. GSLT token phía khách (`license:gslt`) là yêu cầu Steam riêng, tự nó không phải quyền bán hosting. https://facepunch.com/legal/servers |
| Project Zomboid | `allowed-conditions` | Điều khoản The Indie Stone mục 4.1: chủ server thu tiền người chơi trên server của mình là được; 4.2: không thu tiền item/mod/gameplay làm độc quyền cho server đó, ngoài quyền truy cập server thì không monetise khía cạnh nào của game. Căn cứ là điều khoản server cụ thể này, không phải quy tắc thương mại chung; còn nghi ngờ thì hỏi The Indie Stone trước. https://store.steampowered.com//eula/108600_eula_1 |
| Palworld | `unverified` | Chưa tìm thấy quyền bán hosting/monetise server rõ ràng trong điều khoản Pocketpair kiểm chứng được; EULA cấp phép dùng cá nhân, phi thương mại và không nói tới bán hosting. Không coi là sạch giấy phép; hỏi Pocketpair bằng văn bản trước khi bán. https://eula.pocketpair.jp/palworld |
| Satisfactory | `unverified` | Dedicated server tool miễn phí/tải anonymous, nhưng chưa xác nhận được quyền bán hosting thương mại trong điều khoản Coffee Stain kiểm chứng được (nút thuê server của đối tác trong game không phải quyền chung đã kiểm chứng). Không coi là sạch giấy phép. |
| ARK: Survival Evolved | `consent-required` | Terms/EULA Studio Wildcard cấp phép cá nhân, không chuyển nhượng và ghi rõ không được rent/lease/lend Software Product; chưa kiểm chứng được quyền bán hosting thương mại. Chỉ bán khi có đồng ý bằng văn bản của Studio Wildcard. https://playark.com/ark-survival-evolved-terms-of-use/ |
| 7 Days to Die | `consent-required` | EULA The Fun Pimps (cập nhật 2025-11-04): dùng cá nhân phi thương mại, cấm commercially exploit, cấm rent/lease/sell khi chưa có express prior written consent; server được nhận donation nhưng chủ server không được thu tiền. Chỉ bán khi có đồng ý bằng văn bản. https://7daystodie.com/eula |
| V Rising | `consent-required` | EULA Stunlock (cập nhật 2026-04-15): giấy phép giải trí cá nhân; mục 7(a) cấm dùng Services thương mại/cho lợi ích bên thứ ba ngoài phạm vi EULA cho phép, và không cấp quyền bán hosting. Chỉ bán khi có đồng ý bằng văn bản. (Chạy Wine là rủi ro kỹ thuật riêng, chưa kiểm chứng.) https://store.steampowered.com//eula/1604030_eula_1 |

Toàn bộ game trong catalog hiện đã rà soát (vòng 1 + vòng 2,
2026-12-27): không còn game `unreviewed`. Trạng thái đó vẫn còn trong
code cho egg game mới/tùy chỉnh chưa rà soát — admin thấy cảnh báo và
không được trình bày với khách như đã sạch giấy phép; rà soát xong mới
ghi vào bảng này + registry.

## Cách mở chặn một game

1. Kiểm chứng điều khoản gốc hiện hành của hãng (hoặc nhận đồng ý bằng
   văn bản, lưu ngoài repo — không commit thư từ pháp lý vào git).
2. Đổi trạng thái trong `GSP_REGISTRY` (`server/gsp-licensing.ts`) kèm
   `basis`/`sourceUrl`/`checkedAt` mới, đổi tag `gsp:*` trong egg.
3. Cập nhật bảng trên; chạy test (`server/gsp-licensing.test.ts` bắt
   registry/tag khớp và guardrail còn nguyên).
4. Interest demand-only đã đăng ký sẽ được báo khi game bán được + gói
   xuất bản + node bật, qua luồng notify sẵn có.

Lưu ý vận hành để giữ điều kiện từng hãng — Minecraft (Mojang): giá như
nhau cho mọi người cho cùng gói, online-mode bật mặc định, không bán
rank/perk pay-to-win mặc định trong panel, không dùng logo/tên Mojang
gây hiểu nhầm chính thức. Rust/Garry's Mod (Facepunch): ghi rõ server
không chính thức, không chặn DLC của người đã mua, không cấp DLC cho
người chưa mua, không phân phối game gốc. Project Zomboid (The Indie
Stone): chỉ thu tiền truy cập/hosting, không bán item/mod/gameplay độc
quyền cho server. Factorio: chỉ dùng bản headless miễn phí, không phân
phối lại game/asset trả phí.
