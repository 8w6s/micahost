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
    "source": { "type": "modrinth", "projectId": "luckperms", "versionId": "5.4.141" },
    // hoặc { "type": "hangar", "projectId": "dynmap", "versionId": "3.7" }
    // hoặc { "type": "url", "url": "https://…" }  (chỉ HTTPS công khai)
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
- **Dùng công thức này**: chọn gói game, trả tháng đầu bằng ví → tạo
  order/invoice/service thật, ghim version, gọi `autoProvisionService`;
  chưa có node/cấu hình cấp phát thì service `pending` như luồng buổi chơi.
  Kế hoạch artifact (nguồn + hash) ghi vào `service_events`.

## Giao diện

- `/recipes/` — thư viện công khai: tìm kiếm, lọc thẻ, sắp xếp lượt dùng/mới.
- `/recipes/<id>/` — chi tiết: thành phần + nguồn + sha256, cấu hình, mã
  chia sẻ/link/JSON, lịch sử phiên bản, fork, báo cáo, dựng server.
- `/customer/recipes/` — đăng/sửa (ra phiên bản mới), nhập mã chia sẻ,
  quản lý công thức của tôi + server đã dựng từ công thức.

API: `GET/POST /api/recipes/`, `GET/PATCH /api/recipes/<id>/`
(`?version=N`, `?export=json`), `POST /api/recipes/<id>/{fork,report,use}/`.

## Chưa làm (bước sau)

- Node/Mica Agent tải artifact thật từ Modrinth/Hangar + verify hash khi
  cấp phát (prototype ghi kế hoạch vào `service_events`, chưa tải file).
- Tra cứu metadata Modrinth/Hangar để tự điền version/sha256 khi đăng
  (hiện tác giả dán tay từ trang nguồn).
- Đánh giá sao/bình luận, egg gốc mới (Fabric/Forge…) khi có node thật.
- Thanh toán VietQR trực tiếp cho lần dựng đầu (hiện trả bằng ví; nạp ví
  qua VietQR như thường).
