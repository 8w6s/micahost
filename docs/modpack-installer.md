# Trình cài plugin/mod một chạm (panel Minecraft)

Tab **Plugin & Mod** trong panel game server (`?tab=addons`): tìm/duyệt
Modrinth (plugin/mod/datapack/resourcepack, và **modpack `.mrpack`** trên
egg Modded) và Hangar (plugin PAPER), lọc theo phiên bản Minecraft +
loader của server, cài một chạm vào thư mục đích cố định, xem danh sách
đã cài, kiểm tra cập nhật, gỡ (có xác nhận). Không có ô nhập URL tự do
ở bất kỳ đâu trong luồng này.

## Lọc theo cấu hình server

Phiên bản/loader lấy từ cấu hình thật của dịch vụ, theo đúng thứ tự
cấp phát: mặc định của egg < `env`/`environmentJson` của gói <
`service_env_overrides` của từng dịch vụ (`MINECRAFT_VERSION`,
`SERVER_SOFTWARE`, `LOADER`). Quy tắc loader Modrinth:

- Paper: `paper, spigot, bukkit`; Purpur: `purpur, paper, spigot, bukkit`;
  Folia: chỉ `folia` (và tắt Hangar — build PAPER không đảm bảo
  folia-supported).
- Modded: đúng loader đã chọn (`fabric`/`forge`/`neoforge`).
- Datapack: loader `datapack`; resourcepack: loader `minecraft`.
- Bedrock và egg không phải Minecraft Java: tab hiện giải thích,
  không gọi upstream.

## An toàn artifact (dùng chung với công thức cộng đồng)

- Client chỉ gửi `source + kind + projectId + versionId`; mọi URL
  upstream do server dựng và tải qua `fetchArtifactCapped`
  (`server/egg-recipes.ts`): allowlist host (Modrinth
  `api.modrinth.com`/`cdn.modrinth.com`, Hangar
  `hangar.papermc.io`/`hangarcdn.papermc.io`) kiểm cả redirect,
  HTTPS DNS-pinned chống rebinding, trần 64MB/file.
- Tương thích được **kiểm lại lúc cài** từ metadata tươi (loaders +
  game_versions / platformDependencies), không tin kết quả search
  hay dữ liệu client gửi.
- Đối chiếu hash trước khi ghi: Hangar dùng `fileInfo.sha256Hash`;
  Modrinth không công bố sha256 nên đối chiếu `hashes.sha512` +
  kích thước. Cả hai đều ghim **sha256 của bytes đã kiểm** vào bảng
  `service_addons` cùng version/file/thư mục đích.
- Version Hangar chỉ có `externalUrl` bị từ chối cài tự động.
- Ghi file qua tên tạm + rename replace nguyên tử (không để jar ghi
  dở; cập nhật cùng tên file và ghi đè đã xác nhận đều chạy trên cả
  agent lẫn Docker — rename thường vẫn từ chối đích đã tồn tại).
  File trùng tên được chuyển sang tên backup trong lúc ghi: nếu ghim
  DB lỗi, jar cũ đang chạy được khôi phục. Cập nhật xoá file cũ nếu
  đổi tên; file trùng tên chưa được quản lý cần xác nhận ghi đè (xác
  nhận nêu đúng tên file server đã phân giải); file thuộc plugin/mod
  khác đã cài thì từ chối. Kiểm tra trùng tên fail-closed: không
  liệt kê được thư mục (hoặc listing bị cắt) thì hủy cài. Cài/gỡ
  cùng một dịch vụ được khóa tuần tự (mutex theo service).
- Thư mục đích theo loại: `plugins/`, `mods/`,
  `<level-name>/datapacks/` (đọc `level-name` từ server.properties,
  mặc định `world`), `resourcepacks/` (cảnh báo cần tự trỏ
  `resource-pack` trong server.properties) — qua agent/Docker file
  API như công thức, trần ghi 64MB trên cả hai driver và trần tổng
  dung lượng addon theo đĩa gói. Danh sách đã cài đối chiếu lại
  hiện diện/kích thước trên đĩa; file thiếu/khác bản ghim được đánh
  dấu và cho cài lại để sửa. Plugin/mod mới chỉ chạy sau khi khởi
  động lại server (giao diện nhắc rõ; không tự restart).
- Version Modrinth nhiều loader đóng gói nhiều jar: chọn file ghi rõ
  loader của server; không xác định được thì chặn thay vì lấy file
  chính của loader khác.
- Gợi ý phụ thuộc: Modrinth `dependencies` (tên tra qua
  `/v2/projects?ids=`), Hangar `pluginDependencies.PAPER`; đánh dấu
  đã cài/chưa cài, cảnh báo phụ thuộc bắt buộc còn thiếu sau khi cài.
  Không tự cài đệ quy phụ thuộc.

## Quyền, giới hạn, audit

- Đọc (danh sách đã cài/tìm/phiên bản): ai có quyền panel với dịch
  vụ (chủ hoặc nhân sự bit 2). Cài/gỡ/kiểm tra cập nhật: **chỉ chủ
  dịch vụ hoặc quản trị tối cao** (kiểm tra cập nhật là việc upstream
  hàng loạt nên gate như cài).
- Dịch vụ tạm ngưng/hết hạn: vẫn xem được danh sách/tìm kiếm, cài/gỡ/
  kiểm tra cập nhật bị chặn ở cả API gate lẫn module (kể cả admin);
  trạng thái được kiểm tra lại sau khi tải xong, trước khi ghi.
- Rate limit theo tài khoản+dịch vụ+thao tác: search/versions
  60/phút, install 10/10 phút, remove 20/10 phút, update-check
  6/10 phút. Upstream còn được throttle theo host (Hangar 260ms,
  Modrinth 120ms khoảng cách bắt đầu, hàng đợi có trần, deadline
  tổng 15 giây cho metadata; tải artifact tối đa 4 luồng đồng thời
  toàn hệ thống, deadline tổng 120 giây) + cache metadata 60 giây
  có trần số lượng lẫn dung lượng (riêng lúc cài luôn lấy tươi).
- Audit: cài/gỡ thành công ghi `service_events` (ai, plugin/mod gì,
  version, nguồn, đường dẫn); nhân sự thao tác trên dịch vụ khách còn
  có bản ghi panel-action trước khi chạy như các thao tác khác.
- Trần 200 plugin/mod được quản lý mỗi dịch vụ; kiểm tra cập nhật
  tối đa 50 mục/lần (ưu tiên mục lâu chưa kiểm tra, giao diện báo rõ
  đã kiểm tra bao nhiêu/tổng), ưu tiên bản Release mới nhất, chỉ gợi
  ý khi ngày phát hành mới hơn thật (không gợi ý hạ cấp).

## Sự thật API (kiểm chứng trực tiếp 2026-12-26)

- Modrinth v2 không cần auth cho dữ liệu công khai. Search:
  `GET /v2/search?query&facets=[["project_type:plugin"],["versions:1.21.4"],["categories:paper",...]]&index=relevance|downloads&offset&limit`.
  Project đa loại (vd LuckPerms) báo `project_type: "mod"` kèm
  `all_project_types: ["mod","plugin"]` — phải xét thành viên của
  `all_project_types`, không chỉ `project_type`.
  Versions: `GET /v2/project/{id}/version?loaders=[...]&game_versions=[...]`,
  file chính có `hashes.sha512` (không có sha256), `size`, `primary`;
  `dependencies[]` chỉ có id + `dependency_type`.
- Hangar v1 ẩn danh đọc được dữ liệu public; rate limit 20 req/5s,
  yêu cầu User-Agent có ý nghĩa. Search:
  `GET /api/v1/projects?platform=PAPER&version=1.21.4&query&sort=downloads&limit<=25&offset`
  trả `{pagination:{count}, result:[{name, namespace:{owner,slug},
  avatarUrl, stats:{downloads,stars}, supportedPlatforms}]}`.
  Versions: `GET /api/v1/projects/{slug}/versions?platform=PAPER&platformVersion=1.21.4&limit=25`
  (gồm cả kênh Snapshot — giao diện hiện badge kênh; kiểm tra cập
  nhật ưu tiên Release). Mỗi version: `channel{name}`, `createdAt`,
  `platformDependencies.PAPER` (dạng `1.21.x`, `1.16-1.18.2`),
  `pluginDependencies.PAPER[]`, `downloads.PAPER{downloadUrl,
  externalUrl, fileInfo{name,sha256Hash,sizeBytes}}`.
- Smoke trực tiếp từ VM dev phải đi qua proxy fake-IP (DNS trả
  198.18/15) nên fetcher DNS-pinned từ chối đúng thiết kế; smoke
  kiểm chứng hình dạng API qua proxy, còn đường tải thật dùng
  fetcher ghim DNS như công thức (đã có test mock HTTP).

## Modpack `.mrpack` (egg Modded)

Loại **Modpack** chỉ hiện trên egg `minecraft-modded`
(Fabric/Forge/NeoForge); Paper/Purpur/Folia chạy plugin nên bị từ chối
cả ở UI lẫn API. Tìm kiếm facet `project_type:modpack` + phiên bản +
loader; lúc cài kiểm lại metadata tươi (loader + game_versions), tải
`.mrpack` từ `cdn.modrinth.com` (trần 128MB), đối chiếu sha512 + kích
thước trước khi mở.

Giải nén bằng zip reader tự viết (không thêm dependency): trần 4000
entry, từ chối symlink/entry mã hoá/path traversal/trùng tên, CRC32
kiểm từng file trích xuất, chỉ method store/deflate. `modrinth.index.json`
(trần 4MB) phải là formatVersion 1, `dependencies.minecraft` khớp đúng
phiên bản server và đúng một loader khớp loader server (Quilt bị từ
chối vì egg chưa có; loader version của pack chỉ ghi lại để hiển thị —
egg tự cài loader mới nhất tương thích lúc provision, không ghim theo
pack). File trong index: `env.server=unsupported` (client-only) bị bỏ
qua; còn lại (required + optional) tải từ allowlist theo spec
(`cdn.modrinth.com`, `github.com`, `gitlab.com`, `raw.githubusercontent.com`
+ host redirect của GitHub) qua fetcher DNS-pinned, đối chiếu sha512 +
kích thước từng file, trần 64MB/file, 600 file, tổng 1GB. Đường dẫn
đích chỉ dưới thư mục cho phép (`mods/` chỉ `.jar`, `config/`, `kubejs/`,
`resourcepacks/`/`datapacks/`/`world/datapacks/` chỉ `.zip`,
`defaultconfigs/`, `scripts/`, …), chặn basename nhạy cảm
(`ops.json`, `whitelist.json`, `eula.txt`, `server.jar`…) và đuôi
thực thi/script (`.sh`, `.exe`, `.dll`…); không bao giờ chạy script
trong pack. `overrides/` áp trước, `server-overrides/` đè lên,
`client-overrides/` không bao giờ áp lên server; overrides trần
1000 file/128MB, file gốc (vd `server.properties`) được phép trừ danh
sách chặn.

Áp dụng theo staging + journal: mọi file tải/trích xuất + kiểm hash vào
`.mica-modpack-staging-<rand>/` trước; chỉ khi đủ mới rename vào chỗ.
File bị ghi đè, file pack cũ bị loại và **mod `.jar` hiện có ngoài pack**
(chuẩn modpack: server phải chạy đúng bộ mod của pack) được chuyển vào
bản chụp dự phòng `.mica-modpack-prev-<rand>/` (giữ một thế hệ, ghi
trong bản ghi pack) thay vì xoá — đây là snapshot trước cài của
`mods/`+config bị đụng tới; giao diện vẫn nhắc sao lưu toàn server
trước pack lớn. Lỗi ở bất kỳ bước nào trước khi ghi DB đều hoàn tác
journal theo thứ tự ngược (xoá file mới, trả file cũ từ snapshot) và
dọn staging. Một server giữ một pack (`service_modpacks` +
`service_modpack_files` manifest từng file kèm sha256/nguồn
index/overrides/server-overrides); cài pack khác = thay pack cũ theo
cùng cơ chế, cập nhật = cài phiên bản mới (file bị loại vào snapshot),
gỡ = xoá đúng file trong manifest (world + snapshot giữ nguyên; file
xoá không được thì giữ bản ghi để gỡ lại). Bản ghi plugin/mod đơn lẻ
trùng file bị pack ghi đè/cách ly sẽ bị huỷ liên kết. Rate limit cài
pack 3/10 phút, gỡ 6/10 phút; cần xác nhận rõ ràng (`confirm`) và chỉ
chủ dịch vụ/quản trị tối cao, audit như cài plugin/mod. Kiểm tra cập
nhật gồm cả pack. Cài đồng bộ trong một request (deadline 15 phút,
tải 4 luồng) — pack rất lớn có thể chạm timeout của proxy phía trước,
khi đó journal/snapshot vẫn giữ server nhất quán.

## Chưa làm

- Cài modpack nền (background job + tiến trình) cho pack >1GB hoặc
  mạng chậm; ghim loader version đúng theo pack lúc provision.
- Tự cài đệ quy phụ thuộc bắt buộc; tự khởi động lại server sau cài.
- Egg Velocity/Waterfall (Hangar VELOCITY/WATERFALL) khi có trong catalog.
