# Trình cài plugin/mod một chạm (panel Minecraft)

Tab **Plugin & Mod** trong panel game server (`?tab=addons`): tìm/duyệt
**Modrinth — nguồn chuẩn duy nhất** cho plugin/mod/datapack/
resourcepack (và **modpack `.mrpack`** trên egg Modded) cùng ảnh
icon/gallery của dự án, lọc theo phiên bản Minecraft + loader của
server, cài một chạm vào thư mục đích cố định, xem danh sách đã cài,
kiểm tra cập nhật, gỡ (có xác nhận). Không có ô nhập URL tự do ở bất
kỳ đâu trong luồng này.

**Hangar đã gỡ** khỏi tìm kiếm/phiên bản/cài mới (2026-12-26,
nghiên cứu `modrinth-canonical-research-2026-12-26.md`: 87/100 plugin
Paper tải nhiều nhất trên Hangar có bản cài được trên Modrinth).
Đường legacy có cổng chỉ còn: kiểm tra cập nhật cho bản ghi đã cài
từ Hangar trước đây (`service_addons.source='hangar'`, giữ nguyên
CHECK trong DB) và gỡ (không phụ thuộc nguồn). Cài/cập nhật tự động
từ Hangar bị từ chối rõ ràng; giao diện gắn nhãn "Hangar · nguồn cũ".
Tìm kiếm đánh dấu bản ghi legacy cùng slug là **đã cài**
(`installedViaLegacy`), và cài bản Modrinth của cùng plugin sẽ
**tự di trú/thay thế** bản ghi + jar Hangar cũ trong cùng luồng
(bughunt10 M4) — không bao giờ để hai jar trùng plugin; gỡ một bản
ghi dùng chung đường dẫn với bản ghi khác chỉ xoá bản ghi, không
xoá jar của bản ghi còn lại.
Khoảng trống đã biết — **ProtocolLib, Floodgate bản Paper, BetterRTP**
(chưa có bản Paper trên Modrinth) — đi qua tải jar thủ công trong mục
Tệp, giao diện nói rõ điều này thay vì để người dùng tưởng panel hỏng.
Deep link cũ `?source=hangar` tự chuyển về Modrinth, không lỗi.

## Lọc theo cấu hình server

Phiên bản/loader lấy từ cấu hình thật của dịch vụ, theo đúng thứ tự
cấp phát: mặc định của egg < `env`/`environmentJson` của gói <
`service_env_overrides` của từng dịch vụ (`MINECRAFT_VERSION`,
`SERVER_SOFTWARE`, `LOADER`). Quy tắc loader Modrinth:

- Paper: `paper, spigot, bukkit`; Purpur: `purpur, paper, spigot, bukkit`;
  Folia: chỉ `folia` (Modrinth có facet `folia` riêng).
- Modded: đúng loader đã chọn (`fabric`/`forge`/`neoforge`).
- Datapack: loader `datapack`; resourcepack: loader `minecraft`.
- Bedrock và egg không phải Minecraft Java: tab hiện giải thích,
  không gọi upstream.

## An toàn artifact (dùng chung với công thức cộng đồng)

- Client chỉ gửi `source + kind + projectId + versionId`; mọi URL
  upstream do server dựng và tải qua `fetchArtifactCapped`
  (`server/egg-recipes.ts`): allowlist host Modrinth
  `api.modrinth.com`/`cdn.modrinth.com` kiểm cả redirect, HTTPS
  DNS-pinned chống rebinding, trần 64MB/file. (Host Hangar chỉ còn
  trong đường legacy kiểm tra cập nhật/công thức đã đăng.)
- Tương thích được **kiểm lại lúc cài** từ metadata tươi (loaders +
  game_versions), không tin kết quả search hay dữ liệu client gửi.
- Đối chiếu hash trước khi ghi: Modrinth không công bố sha256 nên
  đối chiếu `hashes.sha512` + kích thước, rồi ghim **sha256 của
  bytes đã kiểm** vào bảng `service_addons` cùng
  version/file/thư mục đích.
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
  chính của loader khác. Kể cả version chỉ có một file, nếu tên file
  ghi loader khác (vd `coolmod-forge.jar` trên Fabric) cũng bị chặn;
  jar sources/javadoc/dev không bao giờ là file chính (fabric-api
  thật vẫn được chọn), datapack/resourcepack lấy file `.zip` hợp lệ
  kể cả khi file primary sai đuôi.
- Gợi ý phụ thuộc: Modrinth `dependencies` (tên tra qua
  `/v2/projects?ids=`); đánh dấu đã cài/chưa cài, cảnh báo phụ thuộc
  bắt buộc còn thiếu sau khi cài. Không tự cài đệ quy phụ thuộc.

## Ảnh dự án Modrinth (icon/gallery) qua cache proxy

Trình duyệt **không bao giờ hotlink** `cdn.modrinth.com`. Thẻ tìm
kiếm, danh sách đã cài và thẻ modpack hiện icon dự án; ảnh
`featured_gallery` chỉ hiện trong khung phiên bản/chi tiết đã mở
(không bao giờ trong danh sách — ảnh gallery nặng); màu dự án
(`color`) làm viền nhấn + nền ô chữ cái dự phòng. Lúc cài (đơn lẻ +
modpack), `icon_url`/`color` được ghim vào bản ghi từ metadata dự
án Modrinth (fetch song song với tải file, chờ tối đa 3 giây trong
khóa cài — ảnh là trang trí, không chặn hoàn tất cài). Bản ghi cũ
được backfill qua bulk `/v2/projects?ids=` **ở nền** khi liệt kê
(không chặn danh sách đã cài); câu trả lời bulk thành công là
trạng thái cuối cho từng bản ghi (`artwork_checked_at`) nên dự án
không có icon không bị hỏi lại mãi, và màu được backfill độc lập
với icon (bughunt10 M6). Bản ghi Hangar cũ giữ ô chữ cái.

Mọi ảnh đi qua `GET /api/addon-image?u=…` (đăng nhập, rate-limit
600/phút/tài khoản) → `server/modrinth-images.ts`: allowlist đúng
một host `cdn.modrinth.com` + đường dẫn `/data/…` ảnh (kiểm lại
đường dẫn ở **mọi** redirect hop), tải qua fetcher DNS-pinned như
artifact, trần icon 512KB / gallery 2MB, kiểm
`Content-Type: image/*` **và** magic bytes khớp nhau, **trần kích
thước canvas** đọc từ header PNG/JPEG/WebP/GIF/SVG (icon ≤2048px/
4MP, gallery ≤8192px/25MP — chặn decode bomb file nhỏ khai
100000×100000), SVG chứa script/event handler bị từ chối, SVG còn
lại phục vụ kèm `Content-Security-Policy: sandbox` + `nosniff`.
Cache dương trong DB (`modrinth_image_cache`): tên file đúng dạng
hash 40-hex (neo toàn tên) là bất biến → TTL 30 ngày
(`immutable`), tên mutable kiểu `icon.png` → 1 ngày + revalidate
ETag (`If-None-Match`/304), stale-if-error 7 ngày (phục vụ với
`max-age` ngắn, không gia hạn TTL trình duyệt), trần LRU theo cả
**byte (256MB gồm overhead/bản ghi) lẫn số bản ghi**, kế toán tăng
dần trong bộ nhớ (không quét SUM toàn bảng mỗi lần ghi). Kết quả
âm (404/không hợp lệ, 1 giờ) và lỗi tạm thời (5xx/429/timeout,
backoff 60 giây, kể cả đường stale-if-error) chỉ nằm trong map bộ
nhớ có trần số lượng — liệt kê URL tuỳ ý không tạo bản ghi DB
không giới hạn hay ghi SQLite đồng bộ mỗi request (bughunt10
M1/M2). Fetch ảnh upstream qua spacing/cooldown dùng chung theo
host (CDN 50ms) + trần đồng thời toàn hệ thống; CDN trả 429 thì
toàn host nguội theo `X-Ratelimit-Reset`. Lỗi bất kỳ → ô dự phòng
mica tự vẽ. IP/referer của khách không lộ sang bên thứ ba, và CDN
Modrinth sập không làm vỡ panel. (Panel chưa gửi CSP toàn trang;
chính CSP sandbox của response proxy chứa SVG bên thứ ba — nếu sau
này thêm CSP panel thì `img-src 'self'` là đủ nhờ proxy này.)
Ghi nhãn nguồn bằng chữ thường "Modrinth" (không dùng logo —
thương hiệu của Rinth, Inc.).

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
  6/10 phút. Upstream còn được throttle theo host qua ngân sách
  dùng chung `server/upstream-throttle.ts` cho cả trình cài đặt,
  resolve công thức và proxy ảnh (Modrinth API **240ms** khoảng
  cách bắt đầu = 250/phút, chừa biên dưới giới hạn 300
  request/phút/IP tính theo IP egress chung của cả fleet; legacy
  Hangar 260ms; CDN ảnh 50ms), tôn trọng `429` +
  `X-Ratelimit-Reset` (cooldown toàn host áp cả cho caller đã xếp
  hàng trước khi 429 tới — kiểm lại sau giấc ngủ slot rồi xếp lại
  sau cooldown — + thử lại một lần khi chờ ngắn), hàng đợi có trần,
  deadline
  tổng 15 giây cho metadata; tải artifact tối đa 4 luồng đồng thời
  toàn hệ thống — modpack dùng tối đa một nửa số luồng (lane riêng)
  để cài đơn lẻ luôn còn chỗ, hàng đợi chờ có ngân sách riêng và
  deadline tải 120 giây chỉ bắt đầu khi đã có luồng, slot-bận được
  thử lại trong deadline thay vì làm hỏng cả pack) + cache metadata 60 giây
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
- Rate limit Modrinth: **300 request/phút/IP**, header
  `X-Ratelimit-Limit/Remaining/Reset`; User-Agent bắt buộc phải định
  danh ứng dụng — mọi fetch upstream gửi
  `8w6s/micahost/0.1.0 (+https://github.com/8w6s/micahost)`.
  Kết quả search mang `icon_url`, `gallery`, `featured_gallery`,
  `color`; mọi URL ảnh/file đều trên một host `cdn.modrinth.com`,
  tên file chứa hash nội dung nên URL bất biến (cache dài hạn an
  toàn), icon biến đổi `_96.webp` trung vị ~9KiB, gallery có thể
  tới vài MB (không tải trong danh sách). Điều khoản API cho phép
  hiển thị nội dung qua dịch vụ của mình, không yêu cầu ghi nguồn;
  câu "personal, non-commercial use" ở mục IP còn mơ hồ với panel
  trả phí — **cần email Modrinth xin xác nhận trước khi thu tiền**
  (quyết định của chủ dự án, chưa gửi).
- Hangar v1 (chỉ còn legacy kiểm tra cập nhật): ẩn danh đọc được
  dữ liệu public; rate limit 20 req/5s. Versions:
  `GET /api/v1/projects/{slug}/versions?platform=PAPER&platformVersion=1.21.4&limit=25`,
  mỗi version có `channel{name}`, `createdAt`,
  `platformDependencies.PAPER` (dạng `1.21.x`, `1.16-1.18.2`),
  `downloads.PAPER{downloadUrl, externalUrl,
  fileInfo{name,sha256Hash,sizeBytes}}`. Xoá hẳn đường legacy khi
  không còn bản ghi/công thức nào tham chiếu Hangar.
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
(`ops.json`, `whitelist.json`, `eula.txt`, `server.jar`,
`user_jvm_args.txt`, `velocity.toml`, `forwarding.secret`,
`paper-global.yml`…), mọi đoạn đường dẫn bắt đầu bằng dấu chấm
(`.env`, `config/.env`, `.git/…`), thư mục gốc viết hoa (`Mods/` —
Minecraft không nạp, manifest sẽ nói dối) và đuôi
thực thi/script (`.sh`, `.exe`, `.dll`…); không bao giờ chạy script
trong pack. `overrides/` áp trước, `server-overrides/` đè lên,
`client-overrides/` không bao giờ áp lên server; overrides trần
1000 file/128MB, file gốc (vd `server.properties`) được phép trừ danh
sách chặn. Entry zip ngoài chuẩn (vd `Overrides/` viết hoa) không
được áp nhưng được đếm + nêu tên trong kết quả/giao diện thay vì im
lặng bỏ qua. Zip reader từ chối thêm: header cục bộ lệch mục lục
(tên/method/CRC), zip nhiều đĩa, mục lục vượt kích thước khai báo,
dữ liệu lạ ở đầu file (SFX), tên entry mã hoá cũ không phải UTF-8/ASCII.

Trước khi tải body pack, file `.mrpack` lớn hơn toàn bộ đĩa gói bị từ
chối ngay; sau khi parse plan và **trước khi tải file index**, ngân
sách đĩa được kiểm: pack + bản chụp dự phòng (file bị thay/cách ly/
loại, tính theo kích thước thật trên đĩa, file pack cũ được trừ vì
chuyển vào snapshot chứ không nhân đôi) + snapshot thế hệ trước +
addon đơn lẻ không bị đụng tới phải vừa đĩa gói, nếu không từ chối
với con số MB cụ thể (`disk-limit`, song ngữ). Tối đa 2 pack cài đồng
thời toàn hệ thống theo ngân sách RAM 256MB (body pack + buffer
staging). Hiện diện/kích thước mọi đường dẫn sẽ đụng tới được kiểm
trước (một listing mỗi thư mục cha): listing lỗi/bị cắt (kể cả Docker
exec vượt trần output — cờ `truncated` được truyền lên) hoặc đích đang
là thư mục thì hủy trước khi di chuyển bất cứ thứ gì, không đoán
"file không tồn tại".

Áp dụng theo staging + journal: mọi file tải/trích xuất + kiểm hash vào
`.mica-modpack-staging-<rand>/` trước; chỉ khi đủ mới rename vào chỗ.
Commit chạy song song có trần (6 rename đồng thời, hai pha: chuyển
file cũ vào snapshot rồi rename file mới), dọn staging/snapshot cũ
bằng một lệnh xoá đệ quy thay vì từng file; các pha ghi staging/
commit/dọn có deadline riêng (tổng 30 phút, tải 15 phút). Agent cache
tổng dung lượng quota theo delta ghi (TTL 10 giây/256 lần ghi) thay vì
quét toàn cây mỗi file. File bị ghi đè, file pack cũ bị loại và
**mod `.jar` hiện có ngoài pack** (chuẩn modpack: server phải chạy
đúng bộ mod của pack) được chuyển vào bản chụp dự phòng
`.mica-modpack-prev-<rand>/` (giữ một thế hệ, ghi trong bản ghi pack)
thay vì xoá — đây là snapshot trước cài của `mods/`+config bị đụng
tới; giao diện vẫn nhắc sao lưu toàn server trước pack lớn. Lỗi ở bất
kỳ bước nào trước khi ghi DB đều hoàn tác journal (xoá file mới, trả
file cũ từ snapshot) và dọn staging.

Khóa cài/gỡ theo dịch vụ có timeout chờ 45 giây (`busy` song ngữ) thay
vì xếp hàng vô hạn: thao tác xếp hàng sau pack lớn hoặc lỗi nhanh,
hoặc bị kiểm tra ý định cũ — gỡ pack phải khớp đúng pack/version đã
xác nhận, cài lại đúng project+version vừa được lượt trước cài xong
(thử lại sau timeout proxy) là no-op để không phá snapshot gốc. Trong
lúc cài/gỡ đang chạy, API panel chặn thao tác file/nguồn/console/
backup-restore của cùng dịch vụ (409) và giao diện hiện trạng thái
đang cài sau khi tải lại trang. Cài đơn lẻ không ghi đè được file
thuộc manifest pack, mod cài thêm cạnh pack được cảnh báo sẽ bị cách
ly khi cập nhật pack; bản ghi addon trùng file bị pack ghi đè/cách
ly/loại bỏ đều bị huỷ liên kết.

Một server giữ một pack (`service_modpacks` +
`service_modpack_files` manifest từng file kèm sha256/nguồn
index/overrides/server-overrides); cài pack khác = thay pack cũ theo
cùng cơ chế, cập nhật = cài phiên bản mới (file bị loại vào snapshot).
Gỡ pack: file manifest còn đúng kích thước ghim mới bị xoá, file đã
bị sửa sau khi cài (kích thước lệch) được giữ lại và báo rõ; snapshot
được **khôi phục** về chỗ cũ (mod cách ly + config cũ quay lại) rồi
dọn cây snapshot — chỉ khi đích đã bị chiếm lại thì snapshot mới giữ
lại kèm cảnh báo nêu đường dẫn, không mồ côi im lặng. World không bị
đụng tới; file xoá không được thì giữ bản ghi để gỡ lại. Kiểm tra cập
nhật gồm cả pack, chỉ gợi ý khi ngày phát hành mới hơn thật (thiếu
ngày = không gợi ý hạ cấp) và bị gate operable như cài. Loader version
của pack được ghi + cảnh báo lúc cài là server không ghim đúng phiên
bản đó; Minecraft phải khớp đúng phiên bản (không nới `1.21` cho
`1.21.4` — mod có thể không tương thích). Node Docker cần server đang
chạy mới cài/gỡ được (exec vào container) và lỗi nêu rõ điều đó
(`not-running`); node agent làm được khi server tắt. Rate limit cài
pack 3/10 phút, gỡ 6/10 phút; cần xác nhận rõ ràng (`confirm`) và chỉ
chủ dịch vụ/quản trị tối cao, audit như cài plugin/mod. Cài đồng bộ
trong một request — pack rất lớn có thể chạm timeout của proxy phía
trước, khi đó journal/snapshot vẫn giữ server nhất quán và thử lại
cùng version là no-op an toàn.

## Chưa làm

- Cài modpack nền (background job + tiến trình) cho pack >1GB hoặc
  mạng chậm; ghim loader version đúng theo pack lúc provision.
- Tự cài đệ quy phụ thuộc bắt buộc; tự khởi động lại server sau cài.
- Egg Velocity/Waterfall khi có trong catalog (Modrinth có facet
  `velocity`/`waterfall`, không cần hồi sinh Hangar).
- Xoá đường legacy Hangar (kiểm tra cập nhật + resolver công thức)
  khi không còn bản ghi đã cài/công thức đã đăng nào dùng Hangar.
