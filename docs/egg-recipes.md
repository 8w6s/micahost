# Egg lai + thư viện công thức cộng đồng

Mục 3 của `docs/unique-roadmap.md`. Pterodactyl 2.0/Pelican đã có catalog
320 egg cài 1 chạm cho admin; phần Micahost làm khác là **công thức của
người dùng**: egg gốc + plugin/mod ghim đúng phiên bản + cấu hình, chia sẻ
bằng mã/link để bạn bè dựng server giống hệt trong một chạm.

## Định dạng công thức (`mica-recipe/1`, `server/egg-recipe.ts`)

```jsonc
{
  "schema": "mica-recipe/1",
  "name": "SMP sinh tồn nhóm bạn",
  "description": "Paper + LuckPerms + Dynmap…",
  "baseEggId": "minecraft-paper",        // chỉ egg gốc trong allowlist
  "runtimeVersion": "26.3",
  "tags": ["smp", "sinh-ton"],
  "artifacts": [{
    "kind": "plugin",                     // plugin|mod|datapack|resourcepack
    "name": "LuckPerms",
    "source": { "type": "modrinth", "projectId": "luckperms", "versionId": "AbC123xY" },
    // versionId = MÃ phiên bản Modrinth (opaque id trên trang phiên
    // bản, dạng AbC123xY) — KHÔNG phải tên phiên bản như "5.4.141";
    // resolver gọi GET /v2/version/<id> và lỗi sẽ nhắc rõ điều này.
    // hoặc { "type": "url", "url": "https://…" }  (chỉ HTTPS công khai)
    // "hangar" đã ngừng cho công thức mới/sửa/nhập/fork (2026-12-26);
    // chỉ công thức đã đăng trước đó còn đọc/cài được (legacy).
    "fileName": "LuckPerms-Bukkit-5.4.141.jar",
    "sha256": "<64 hex>"                  // bắt buộc với mọi nguồn
  }],
  "configOverrides": { "server.properties": { "max-players": "20" } },
  "variables": { "MINECRAFT_VERSION": "26.3" },
  "attribution": { "forkedFromName": "…", "forkedFromAuthor": "…" } // khi remix
}
```

Chia sẻ hai cách, cùng một validator khi nhập:

- **Mã gọn** `MICA1.<base64url(deflate JSON)>.<checksum>` — dán vào
  "Công thức của tôi" là nhập thành bản riêng tư.
- **File JSON** `*.mica-recipe.json` — tải từ trang chi tiết.

## An toàn (không script tự do)

- Công thức **không bao giờ chứa script**: khóa kiểu `installScript`,
  `script`, `startup`, `command`, `dockerImages`… ở bất kỳ độ sâu nào đều
  bị từ chối toàn bộ khi parse.
- Script cài đặt duy nhất được chạy là của **egg gốc trong allowlist**
  (`BASE_EGGS`, khớp `eggs/*.mica.json`).
- Mỗi artifact ghim **sha256**; node tải file rồi `verifyArtifactBytes`
  trước khi đặt vào thư mục đích cố định theo loại (`plugins/`, `mods/`,
  `world/datapacks/`, `resourcepacks/`). Lệch hash = từ chối file.
- Nguồn URL: chỉ HTTPS, chặn localhost/IP private/host nội bộ và URL chứa
  credential. Tên file/đường dẫn config theo allowlist, chặn `..`.
- Nguồn Modrinth (chuẩn duy nhất cho công thức mới): metadata + file
  chỉ tải từ host allowlist `api.modrinth.com`/`cdn.modrinth.com`,
  kiểm tra cả redirect, tải qua HTTPS DNS-pinned (chống rebinding),
  giới hạn 64MB/file, User-Agent định danh
  `8w6s/micahost/0.1.0 (+https://github.com/8w6s/micahost)`, tôn
  trọng `429` + `X-Ratelimit-Reset`. Plugin chưa có trên Modrinth
  (vd ProtocolLib, Floodgate bản Paper, BetterRTP) dùng nguồn URL
  HTTPS công khai. Host Hangar
  (`hangar.papermc.io`/`hangarcdn.papermc.io`) bị chặn cả ở nguồn
  URL cho công thức mới/sửa/nhập (bughunt10 L4) — không mở lại
  phụ thuộc Hangar qua cửa URL; chỉ còn trong đường legacy cài
  công thức đã đăng. Resolve artifact Modrinth/Hangar đi qua
  ngân sách spacing/cooldown dùng chung với trình cài đặt
  (`server/upstream-throttle.ts`: Modrinth 240ms, Hangar 260ms,
  cooldown 429 áp cho cả hàng đợi đang chờ).
- **Trước khi trừ ví**: mọi artifact được resolve + tải + đối chiếu sha256
  ghim; bất kỳ lỗi nào (không tìm thấy phiên bản, lệch hash, host lạ) đều
  huỷ trước khi trừ tiền. Lỗi cấp phát/cài đặt sau khi trừ → hoàn ví tự động.
- `buildInstallPlan()` suy ra kế hoạch cài đặt từ công thức — bước chạy
  script duy nhất là `base-egg-install`.

## Chia sẻ, phiên bản, kiểm duyệt (`server/egg-recipes.ts`)

- Đăng cần tài khoản; giới hạn 10 công thức/giờ, tối đa 50/tài khoản
  (API còn rate-limit theo thao tác).
- Hiển thị: `public` (thư viện `/recipes/`), `private` (chỉ chủ),
  `hidden` (kiểm duyệt). Sửa = **phiên bản mới** (v1, v2…); bản cài ghim
  `version + content_hash` nên tác giả ra v2 không đổi server đã dựng từ v1.
- **Fork/remix** tạo bản riêng tư thuộc về người fork, giữ ghi nguồn
  (tên + tác giả + version gốc, snapshot không phụ thuộc bản gốc).
- **Báo cáo**: 3 báo cáo từ 3 tài khoản khác nhau → tự ẩn chờ kiểm duyệt;
  admin ẩn/hiện lại được, chủ tự ẩn được nhưng không tự gỡ ẩn kiểm duyệt.
  Công thức hidden/private không cài được bởi người ngoài (hidden: cả chủ).
- **Dùng công thức này**: chọn gói game khớp egg gốc → tải + kiểm tra
  sha256 mọi artifact (trước khi trừ ví) → trả tháng đầu bằng ví, tạo
  order/invoice/service thật, ghim version, cấp phát, dừng container, ghi
  artifact/config qua agent/docker file API rồi khởi động lại. Lỗi sau khi
  trừ tiền → hoàn ví tự động, `install_count` chỉ tăng khi cài xong.

## Nguồn Hangar — legacy, chỉ công thức đã đăng (hangar.papermc.io)

Từ 2026-12-26, `parseRecipe` **từ chối** artifact `source.type:
"hangar"` ở mọi đường tạo mới (đăng, sửa ra phiên bản mới, nhập
JSON/mã chia sẻ, fork) với lỗi ổn định `recipe hangar retired`
(song ngữ VI/EN); tác giả chuyển thành phần đó sang Modrinth hoặc
URL HTTPS. Công thức Hangar **đã đăng trước đó** vẫn xem/cài trực
tiếp được qua đường legacy có cổng (`allowLegacyHangar` chỉ dùng
khi đọc payload đã lưu), vẫn đối chiếu sha256 ghim trước khi trừ
ví. Nhưng **chia sẻ/xuất JSON bị từ chối rõ ràng** cho công thức
legacy (bughunt10 L3): không phát mã/file mà đường nhập sẽ từ
chối; giao diện hiện ghi chú thay cho mã chia sẻ, và sửa công
thức legacy hiện cảnh báo + xoá tên phiên bản Hangar thay vì âm
thầm đổi nhãn thành Modrinth. Xoá resolver này khi không còn công
thức đã đăng nào dùng Hangar.

Sự thật API kiểm chứng 2026-12-26 từ OpenAPI công khai của Hangar
(<https://hangar.papermc.io/v3/api-docs>, trang đọc
<https://hangar.papermc.io/api-docs>) + smoke read-only trực tiếp
(project `ViaVersion`, version `5.9.0` và bản snapshot):

- **Không cần auth cho dữ liệu công khai**: API cho phép dùng ẩn danh với
  thông tin public; API key/JWT chỉ cần cho nội dung không công khai.
  Micahost không lưu key Hangar nào. Hangar yêu cầu `User-Agent` có ý
  nghĩa — installer gửi `8w6s/micahost/0.1.0 (+https://github.com/8w6s/micahost)`.
- **Rate limit mặc định 20 request / 5 giây** (có overdraft ban đầu);
  một lần cài tốn 1 request metadata + 1 request tải file cho mỗi
  artifact Hangar, nằm trong giới hạn này ở quy mô hiện tại.
- Endpoint dùng: `GET /api/v1/projects/{slug}/versions/{nameOrId}`
  (slug phân biệt hoa/thường, vd `ViaVersion`; `versionId` trong công
  thức là **tên version chính xác**, vd `5.9.0`, hoặc id số). Phản hồi
  `Version.downloads` là map theo nền tảng (`PAPER`/`WATERFALL`/
  `VELOCITY`), mỗi mục gồm `downloadUrl`, `externalUrl` và
  `fileInfo { name, sha256Hash, sizeBytes }`.
- File hosted trên Hangar nằm ở `hangarcdn.papermc.io` (endpoint
  `.../{platform}/download` trả 301 về CDN; Micahost dùng thẳng
  `downloadUrl` từ metadata). Phiên bản chỉ có `externalUrl` (link ngoài
  Hangar, download trả 303) **bị từ chối cài tự động** — tác giả dùng
  nguồn URL HTTPS thay thế, nơi sha256 ghim vẫn là chốt kiểm tra.
- Quy tắc resolve (`resolveHangarDownload`/`downloadHangarArtifact` trong
  `server/egg-recipes.ts`), mọi lỗi đều trước khi trừ ví:
  1. Chỉ plugin của egg `minecraft-paper`, lấy file nền tảng `PAPER`
     (egg Velocity/Waterfall chưa có trong catalog).
  2. Version trả về phải khớp tên/id đã ghim và `visibility: public`.
  3. `downloadUrl` phải HTTPS trên allowlist
     `hangar.papermc.io`/`hangarcdn.papermc.io` (kiểm cả redirect).
  4. `fileInfo.sha256Hash` phải khớp sha256 ghim trong công thức và
     `sizeBytes` ≤ 64MB (khớp `sizeBytes` ghim nếu có) — kiểm từ
     metadata trước khi tải file.
  5. Tải file qua HTTPS DNS-pinned, đối chiếu lại sha256 trên bytes
     thực tế trước khi trừ ví; cài qua agent như Modrinth/URL.
- Giới hạn còn lại: tác giả vẫn dán tay slug/version/sha256 (chưa có
  lookup tự điền); version snapshot có thể bị Hangar dọn theo thời gian
  nên nên ghim bản release; project đổi slug sẽ khiến resolve lỗi rõ
  ràng trước khi trừ tiền chứ không cài nhầm file.

## Giao diện

- `/recipes/` — thư viện công khai: tìm kiếm, lọc thẻ, sắp xếp lượt dùng/mới.
- `/recipes/<id>/` — chi tiết: thành phần + nguồn + sha256, cấu hình, mã
  chia sẻ/link/JSON, lịch sử phiên bản, fork, báo cáo, dựng server.
- `/customer/recipes/` — đăng/sửa (ra phiên bản mới), nhập mã chia sẻ,
  quản lý công thức của tôi + server đã dựng từ công thức.

API: `GET/POST /api/recipes/`, `GET/PATCH /api/recipes/<id>/`
(`?version=N`, `?export=json`), `POST /api/recipes/<id>/{fork,report,use}/`.

## Chưa làm (bước sau)

- Tra cứu metadata Modrinth để tự điền version/sha256 khi đăng
  (hiện tác giả dán tay từ trang nguồn).
- Egg Velocity/Waterfall (Modrinth có facet `velocity`/`waterfall`;
  legacy Hangar chỉ PAPER cho egg Minecraft Paper).
- Xoá resolver Hangar legacy khi không còn công thức đã đăng nào
  tham chiếu Hangar.
- Đánh giá sao/bình luận, egg gốc mới (Fabric/Forge…) khi có node thật.
- Thanh toán VietQR trực tiếp cho lần dựng đầu (hiện trả bằng ví; nạp ví
  qua VietQR như thường).
