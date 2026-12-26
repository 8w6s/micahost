# Catalog game hot VN (2026-12-26)

Danh mục game tự host được có nhu cầu thật ở Việt Nam, mã hoá thành Mica Egg
(`eggs/*.mica.json`, schema `mica-egg/1` như cũ — không phát minh format mới)
và hiển thị tại `/games/` + `/games/<slug>/`. Game không tự host được
(Liên Quân, Free Fire, Roblox, LoL…) không nằm trong catalog.

## Quy ước mã hoá trong schema hiện có

Schema Mica Egg không có trường cho thể loại/số người/auto-sleep/license, và
`mica.ports[]` không có số cổng mặc định. Thay vì thêm trường mới:

- `mica.tags` mang tiền tố máy đọc được: `genre:<slug>`, `players:<min-max>`,
  `sleep:<phương pháp đếm người trống>`, `session:<yes|caution|no>`,
  `license:<none|eula|gslt|fivem-key|steam-own-game>`, `tier:<top|second>`,
  `steam:<app id>`, `gsp:<allowed|allowed-conditions|consent-required|
  unverified|held|unreviewed>` (trạng thái được bán hosting thương mại
  hay không — mirror của registry `server/gsp-licensing.ts`, xem
  `docs/licensing.md`; `license:` là yêu cầu phía khách như GSLT/EULA,
  `gsp:` là quyền bán của Micahost, hai việc khác nhau).
  `server/games-catalog.ts` dịch các tag này thành nhãn tiếng Việt và bộ
  lọc storefront.
- `mica.ports[].description` bắt đầu bằng `Mặc định <số cổng>/<giao thức>` —
  test bắt buộc có số cổng, seed draft lấy cổng chính từ đây.
- Preset luôn 3 mức (nhóm nhỏ / vừa / lớn), RAM+disk tăng dần; CPU tính theo
  % (100 = 1 core) như egg mẫu cũ.

## Sản phẩm nháp (draft)

`seedCatalog()` gọi thêm `seedGameDraftProducts()`: mỗi preset của mỗi egg
thành một `catalog_products` dạng nháp (`is_template=1`, `enabled=0`, chưa
location) kèm **giá tháng gợi ý theo RAM** (2GB 55k … 16GB 319k,
CS2 +50k phụ phí disk, preset 32GB không giá = không xuất bản tháng trên
node 32GB; `docs/pricing.md`), gắn egg qua `provision_config.eggId` (trường mới duy
nhất, có sanitize) kèm dockerImage/startup/cổng chính của egg. Seed dùng
`INSERT OR IGNORE` nên chạy lại không ghi đè giá/trạng thái admin đã duyệt;
trang `/games/` chỉ hiện giá khi sản phẩm đã mở bán thật, còn lại hiện
"Sắp mở bán".

## Bảng game + preset RAM (GB, nhỏ/vừa/lớn)

| Game | Egg | Steam app | Cổng mặc định | RAM | Auto-sleep / session | Lưu ý |
|---|---|---|---|---|---|---|
| Minecraft Paper/Folia/Purpur | minecraft-paper | — | 25565/tcp, query 25565/udp, Geyser 19132/udp | 3/6/12 | query / hợp | Java 25 cho 26.x; Folia chỉ plugin folia-supported |
| Minecraft Modded | minecraft-modded | — | 25565/tcp | 6/10/16 | query / hợp | Fabric/Forge/NeoForge, client khớp mod |
| Minecraft Bedrock | minecraft-bedrock | — | 19132 tcp+udp (NetherNet), 19133/udp | 4/6/10 | log / hợp | BDS 26.60+: transport=nethernet |
| Terraria / tModLoader | terraria | 105600 / 1281930 | 7777/tcp | 2/4/8 | log / hợp | tModLoader cần .NET 8, mod khớp tuyệt đối |
| Palworld | palworld | 2394010 | 8211/udp, REST 8212/tcp, RCON 25575/tcp | 8/16/32 | REST API / cân nhắc | Pocketpair khuyến nghị 16GB, SSD |
| Rust | rust | 258550 | 28015/udp, query 28017/udp, RCON 28016/tcp | 8/12/16 | không / cân nhắc | Force wipe thứ Năm đầu tháng |
| ARK Evolved | ark-evolved | 376030 | 7777+7778/udp, query 27015/udp, RCON 27020/tcp | 6/10/16 | query-cân nhắc / cân nhắc | RAM theo map; ASA Windows-only, chưa bán |
| Valheim | valheim | 896660 | 2456+2457/udp | 4/6/8 | query / hợp | Tối đa ~10 người, backup cặp .db/.fwl |
| Project Zomboid | project-zomboid | 380870 | 16261+16262/udp, RCON 27015/tcp | 8/12/16 | query-cân nhắc / cân nhắc | Heap chừa 2–4GB ngoài heap |
| Counter-Strike 2 | cs2 | 730 | 27015 tcp+udp, CSTV 27020/udp | 4/6/8 (disk 100GB+) | query / hợp | Tick 64 cố định, cần GSLT, CPU x86-64-v2 |
| FiveM | fivem | — | 30120 tcp+udp, txAdmin 40120/tcp | 4/8/16 | txAdmin / cân nhắc | License key Cfx.re, MariaDB cho framework |
| Garry's Mod | garrys-mod | 4020 | 27015 tcp+udp | 2/4/8 | query / hợp | 32-bit trần ~4GB, dùng branch x86-64; GSLT app 4000 |
| DayZ | dayz | 223350 | 2302/udp (+dải lân cận, query 27016) | 8/12/16 | query-cân nhắc / cân nhắc | Không tải anonymous: cần Steam sở hữu game |
| 7 Days to Die | 7-days-to-die | 294420 | 26900 tcp+udp, 26901–26903/udp | 8/12/16 | telnet-cân nhắc / cân nhắc | 8 slot là mức hỗ trợ chính thức |
| Satisfactory | satisfactory | 1690800 | 7777 tcp+udp, 8888/tcp | 8/12/16 | API-cân nhắc / cân nhắc | 7777 không remap; thiếu 8888 kẹt loading |
| Factorio | factorio | — | 34197/udp, RCON 27015/tcp | 2/4/8 | RCON / hợp | Headless từ factorio.com, nặng đơn nhân |
| V Rising | v-rising | 1829350 | 9876+9877/udp, RCON 25575/tcp | 6/8/12 | query-cân nhắc / cân nhắc | Windows-only, Wine; RAM theo lâu đài |
| Sons of the Forest | sons-of-the-forest | 2465200 | 8766, 27016, 9700/udp | 8/12/16 | query / hợp | Windows-only, Wine; tối đa 8 người |
| Core Keeper | core-keeper | 1963720 | 27015+27016/udp (direct IP) | 2/4/6 | log / hợp | Game ID relay không cần mở cổng; cần xvfb |

## Quyết định đáng chú ý

- **ARK Ascended (ASA, app 2430930) không có egg bán**: server ASA chỉ có bản
  Windows (Linux phải Proton/Wine, mong manh), RAM trống map đã 8–10GiB và
  thực tế nên bắt đầu 16GB. ASE có bản Linux native nên là lựa chọn bán được
  trên Docker-core hiện tại. Khi có node Windows hoặc Wine được kiểm chứng
  mới thêm ASA.
- **V Rising / Sons of the Forest** cũng Windows-only nhưng cộng đồng host
  Linux qua Wine + Docker image sẵn (`trueosiris/vrising`,
  `jammsen/sons-of-the-forest-dedicated-server`) nên có egg với
  `update.channel=manual` và ghi rõ **chưa kiểm chứng image trong môi trường
  Micahost** — admin phải test trước khi mở bán.
- **DayZ** không tải anonymous được; egg dùng biến `STEAM_USERNAME`
  (admin quản lý, Steam Guard lần đầu) và `update.channel=manual`.
- **CS2/GMod cần GSLT**, **FiveM cần license key Cfx.re** (free tới giới hạn
  slot OneSync, trên nữa Element Club) — biến riêng trong egg, trang chi
  tiết hiện cảnh báo.
- **Giấy phép bán hosting (GSP, 2026-12-27)**: Factorio được bán theo điều
  khoản Wube; Minecraft/Rust/Garry's Mod/Project Zomboid bán theo điều
  kiện từng hãng; Valheim/ARK Evolved/7 Days to Die/V Rising chờ đồng ý
  bằng văn bản; Terraria/Core Keeper/Palworld/Satisfactory chưa xác nhận
  quyền bán; FiveM/CS2/DayZ/Sons of the Forest tạm giữ. Game chưa bán
  được bị chặn cứng xuất bản/
  đặt hàng/thuê buổi/waitlist (không override), interest demand-only
  không tính cổng đặt node. Chi tiết + nguồn điều khoản gốc:
  `docs/licensing.md`.
- **Image runtime Steam** dùng `ghcr.io/parkervcp/yolks:debian` (họ image
  yolks quen thuộc của egg Pterodactyl) — đã pin digest trong đợt
  13/13 image (2026-12-26, `docs/image-pinning.md`) nhưng **chưa kiểm
  chứng** kéo/chạy được trên node Micahost thật; test từng game bán ra
  trên node đầu tiên trước khi mở bán.
  Health `donePatterns` của một số game Unity/Unreal cũng là mẫu dự kiến,
  cần đối chiếu log thật khi triển khai.
- Cổng RCON/txAdmin/REST/telnet trong egg đều ghi "chỉ admin/hạn chế IP":
  không mở public các cổng này.

## Nguồn research (kiểm chứng 2026-12-26)

Minecraft Java/Bedrock/Geyser, Folia/Fabric/Forge/NeoForge:
- https://serverside.com/blog/how-to-host-a-minecraft-server
- https://vmheaven.io/blog/comparisons/minecraft-server-software
- https://help.minecraft.net/hc/en-us/articles/49914677714957-How-to-Set-Up-a-Minecraft-Bedrock-Edition-Server
- https://minecrafthostingservices.com/guides/bedrock-dedicated-server/

Terraria/tModLoader:
- https://nxeon.cloud/blog/how-to-set-up-a-terraria-server-with-tmodloader
- https://gamehostcloud.com/blog/terraria-dedicated-server-guide

Rust:
- https://gamehostcloud.com/blog/rust-dedicated-server-guide
- https://nexnode.org/en/guides/rust-server-vps

Palworld:
- https://topserver.network/guides/how-to-host-a-palworld-dedicated-server/
- https://gamehostcloud.com/blog/palworld-dedicated-server-guide

ARK ASE/ASA:
- https://hanhosting.com/en/how-to-set-up-an-ark-dedicated-server-on-a-vps-ascended-evolved
- https://dedicatedgameservers.net/articles/ark-survival-evolved-dedicated-server-requirements-2026/

Valheim:
- https://vmheaven.io/blog/guides/valheim-dedicated-server
- https://vps.do/blog/valheim-dedicated-server/

Project Zomboid:
- https://vmheaven.io/blog/guides/project-zomboid-dedicated-server
- https://www.arct.cloud/tutorials/project-zomboid-server

CS2:
- https://servernewshub.com/best-vps-for-cs2-server-2026/
- https://cloudfive.fr/en/guide-creer-serveur-counter-strike-2

FiveM:
- https://vmheaven.io/blog/guides/fivem-server
- https://www.kernelhost.com/en/blog/fivem-server-setup-linux-txadmin

Garry's Mod / DayZ / 7 Days to Die:
- https://servernewshub.com/best-vps-for-garrys-mod-server-2026/
- https://vmheaven.io/blog/guides/dayz-server
- https://servernewshub.com/best-vps-for-7-days-to-die-server-2026/

Satisfactory / Factorio:
- https://satisfactory.wiki.gg/wiki/Dedicated_servers
- https://gameteam.io/blog/factorio-dedicated-server-guide/

V Rising / Sons of the Forest / Core Keeper:
- https://gameteam.io/blog/v-rising-dedicated-server-guide/
- https://gameteam.io/blog/sons-of-the-forest-dedicated-server-guide/
- https://servernewshub.com/best-vps-for-core-keeper-server-2026/

Chưa kiểm chứng (đánh dấu trong egg/docs): image runtime yolks/Wine trên node
Micahost, `donePatterns` log thật của từng game, cổng BattlEye RCON DayZ
(nguồn ghi khác nhau 2310/udp), giới hạn slot free key FiveM theo thời điểm
mở bán, URL tải BDS/FXServer artifact (đổi theo phiên bản, admin điền biến).
