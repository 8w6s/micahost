# .micasnap — bản chụp server mang đi được (MVP)

Ý tưởng của chủ dự án (2026-12-26), ngoại lệ feature-freeze, giữ MVP chặt:
một file `.micasnap` chứa đủ để dựng lại server ở nơi khác (hoặc khôi phục
vào dịch vụ của chính mình), và khi thuê hết hạn thì server **tạm ngưng chứ
không mất ngay** — khách có **7 ngày kể từ lúc hết hạn** để tải file này về
trước khi dịch vụ bị chấm dứt.

## Định dạng file (version 1)

Một file nhị phân duy nhất, không cần giải nén tay:

```
offset 0   8 byte   magic "MICASNAP"
offset 8   u16 BE   format version = 1
offset 10  u32 BE   độ dài manifest (byte)
offset 14  manifest JSON (UTF-8)
           payload: tar + gzip (độ dài + sha256 ghi trong manifest)
cuối file  32 byte  sha256 của mọi byte phía trước (whole-file checksum)
```

zstd không dùng ở MVP: gzip đã có sẵn trong runtime (agent backup dùng
gzip), không thêm dependency. Manifest có trường `payload.codec =
"tar+gzip"` để version sau đổi codec mà không phá file cũ.

### Manifest

```jsonc
{
  "format": "micasnap",
  "version": 1,
  "createdAt": "2026-12-26T15:00:00.000Z",
  "egg": { "id": "minecraft-paper", "category": "minecraft" },
  "game": { "version": "1.21.4", "loader": "paper" },   // null nếu không phải Minecraft Java
  "variables": { "MINECRAFT_VERSION": "1.21.4" },        // chỉ biến không bí mật, xem dưới
  "paths": ["world", "world_nether", "world_the_end", "plugins", "server.properties", "..."],
  "includedPaths": ["world", "plugins", "server.properties"],
  "worldIncluded": true,
  "files": [ { "path": "world/level.dat", "type": "file", "size": 1234,
               "sha256": "…", "mode": 420 } ],          // mọi entry trong payload
  "artifacts": [ { "source": "modrinth", "kind": "plugin",
                   "projectId": "…", "projectSlug": "…", "projectName": "…",
                   "versionId": "…", "versionName": "…",
                   "fileName": "…jar", "targetDir": "plugins",
                   "sha256": "…", "sha512": null, "sizeBytes": 123 } ],
  "modpack": null,                                       // hoặc {projectId, versionId, …}
  "excluded": { "secretFiles": 2, "unmanagedJars": ["SomePlugin.jar"] },
  "payload": { "codec": "tar+gzip", "sizeBytes": 123, "sha256": "…",
               "entries": 42, "totalBytes": 456 },
  "service": { "panelType": "game", "productName": "Minecraft Paper" }
}
```

Không có PII/bí mật trong manifest: không account id/email, không service
id, không IP/hostname, không token. `sha512` của artifact để `null` khi
xuất từ bản ghi cũ (bảng `service_addons` chỉ ghim sha256 của byte đã kiểm
lúc cài; sha512 Modrinth được đối chiếu lại lúc tải lại khi nhập).

### Payload chứa gì, không chứa gì

Payload là tar.gz của **đường dẫn sao lưu của egg**
(`mica.files.backupPaths`, vd `world`, `world_nether`, `world_the_end`,
`plugins`) cộng thêm file cấu hình gốc đã biết của Minecraft
(`server.properties`, `bukkit.yml`, `spigot.yml`, `ops.json`,
`whitelist.json`, `banned-players.json`, `banned-ips.json`,
`usercache.json`, `config` nếu egg chưa có) — chỉ file nào tồn tại mới
vào. `worldIncluded` = có ít nhất một đường dẫn world/save tồn tại lúc xuất.

Loại trừ bắt buộc (đếm số lượng trong `excluded.secretFiles`, không ghi tên):

- `.env*` (trừ `.example/.sample/.template`) — agent đã bỏ qua sẵn, panel
  lọc lại lần nữa;
- `forwarding.secret`, `velocity.toml`, `paper-global.yml` (chứa velocity
  secret), `user_jvm_args.txt`, mọi file tên khớp
  `*secret*`, `*token*`, `*password*`, `*.pem`, `*.key`, `id_rsa*`;
- thư mục `.git/`, `.mica-modpack-staging-*`, `.mica-modpack-prev-*`;
- **binary addon được quản lý** (plugin/mod/datapack/resourcepack đã cài
  qua panel và file thuộc manifest modpack): không đóng vào payload, chỉ
  ghi project/version id trong manifest. Khi nhập, panel tải lại từ
  Modrinth qua trình cài sẵn có (kiểm sha512 + kích thước từ metadata tươi,
  rồi đối chiếu sha256 đã ghim) — không bao giờ tin jar trong file tải lên.
- **jar không được quản lý** trong `plugins/`/`mods/` (tải tay): cũng không
  đóng vào, tên file ghi trong `excluded.unmanagedJars` để khách biết mà
  tự mang theo. Giao diện nói rõ điều này trước khi xuất.

Biến (`variables`): chỉ biến egg `userViewable` mà tên không chứa
TOKEN/SECRET/PASSWORD/KEY/CREDENTIAL và giá trị không chứa ký tự điều
khiển/shell metachar. Biến của gói code/tool (env store có token bot)
không bao giờ vào manifest.

### Trần kích thước

- File `.micasnap` tối đa `MICAHOST_SNAP_MAX_BYTES` (mặc định 4 GiB) cả
  khi xuất lẫn nhập; payload giải nén tối đa theo đĩa gói của dịch vụ đích
  (tối thiểu 4 GiB, tối đa 200 GiB, như khôi phục sao lưu).
- Manifest tối đa 8 MiB, tối đa 200.000 entry (như agent backup), độ sâu
  đường dẫn tối đa 64, một entry tối đa trần giải nén.
- Nhập: kiểm magic/version, whole-file checksum, checksum payload,
  checksum từng entry, schema manifest, path traversal (đường dẫn tuyệt
  đối/`..`/backslash/NUL đều từ chối), entry không phải file/dir thường
  (symlink/hardlink/device từ chối), trùng đường dẫn, file/dir xung đột,
  jar trong `plugins/`/`mods/` và đuôi thực thi/script
  (`.sh/.exe/.dll/.so/.bat/.cmd/.ps1`) bị **từ chối toàn bộ file** —
  script trong payload không bao giờ được chạy; chúng chỉ là file thường
  trong sandbox của egg như mọi file khách tự tải lên mục Tệp.
  Mọi kiểm tra chạy **trước** khi đụng vào server đích.

## Xuất (export)

- Chỉ chủ dịch vụ hoặc quản trị tối cao; nhân sự giới hạn không xuất được.
- Chạy được khi dịch vụ **active, suspended hoặc đã hết hạn** (đây là điểm
  chính: hết hạn vẫn tải được trong cửa sổ 7 ngày). Dịch vụ terminated,
  pending/provisioning, hoặc node không phải Mica Agent / egg không có
  đường dẫn sao lưu thì từ chối rõ ràng.
- Panel lấy tar.gz từ agent (cùng đường backup, denylist của egg + bỏ
  `.env*` ở agent), lọc lại ở panel (bí mật, jar, file modpack), dựng
  manifest + checksum, rồi stream file về trình duyệt. File tạm trên panel
  bị xóa sau khi tải xong/hủy. Rate limit 5 lần/30 phút theo
  tài khoản+dịch vụ; ghi audit `service_events` (+ panel-operation khi
  quản trị xuất hộ).
- Server đang chạy: Minecraft được `save-all flush` trước như sao lưu
  thủ công. Không dừng server để xuất.

## Cửa sổ 7 ngày sau hết hạn

- Hết hạn thuê → tạm ngưng sau grace hiện có (24 giờ), dữ liệu giữ nguyên.
- Hạn chót tải: `expires_at + 7 ngày` (`MICAHOST_SNAP_WINDOW_DAYS`).
  Panel hiện đếm ngược + nút xuất là hành động chính khi suspended/hết hạn.
- Scheduler (15 phút) chấm dứt dịch vụ đã qua hạn chót qua đúng vòng đời
  hiện có (status `terminated`, dừng core, giải phóng subdomain/IP, hủy
  hóa đơn chưa trả) — chỉ dịch vụ **suspended vì quá hạn** (status_note
  quá hạn), không đụng dịch vụ active/còn hạn, pay-by-play, buổi chơi
  (session rental), demo, hay suspended do quản trị/lạm dụng.
  `MICAHOST_SNAP_WINDOW_DELETE=0` tắt việc chấm dứt tự động (cửa sổ/đếm
  ngược vẫn hiện) cho vận hành khi cần.
- Gia hạn trong cửa sổ khôi phục dịch vụ như hiện nay, cửa sổ biến mất.
- Lưu ý trung thực: chấm dứt hiện tại dừng container + giải phóng định
  danh; việc xóa hẳn file trên node vẫn là khoảng trống vận hành sẵn có
  của vòng đời terminate, MVP này không tự chế đường xóa file node riêng.

## Nhập (import)

MVP: khôi phục vào **dịch vụ của chính mình** (cùng egg; Minecraft phải
cùng phiên bản + loader nếu manifest có artifact/modpack). Tạo dịch vụ mới
từ file là bước sau.

1. Tải file lên (raw body stream ra file tạm, không nạp RAM), kiểm toàn bộ
   như mục trần kích thước. File hỏng/không hợp lệ → từ chối, server đích
   không bị đụng.
2. Tạo bản sao lưu an toàn trước nhập (pre-restore, như khôi phục sao lưu);
   thất bại ở bước này thì hủy nhập.
3. Dừng server nếu đang chạy, ghi payload qua agent restore API (agent tự
   kiểm lại archive + denylist, chỉ ghi trong các đường dẫn của manifest
   giao với đường dẫn snapshot của egg đích). Server để dừng sau khi xong.
4. Xóa bản ghi addon cũ của dịch vụ đích (file của chúng đã bị payload ghi
   đè/xóa theo đường dẫn), rồi tải lại từng artifact + modpack từ Modrinth
   qua trình cài sẵn có, đối chiếu sha256 đã ghim; lệch hash = lỗi.
5. Áp biến không bí mật vào `service_env_overrides` (chỉ khóa là biến egg
   userEditable; có hiệu lực ở lần cấp phát/tạo lại container tiếp theo,
   giao diện nói rõ).
6. Lỗi sau khi đã ghi file (vd Modrinth sập, hash lệch): tự khôi phục lại
   bản an toàn trước nhập và báo rõ; nếu cả khôi phục an toàn cũng lỗi thì
   báo id bản an toàn để hỗ trợ xử lý tay. Tiến trình hiện ở task tray
   theo pha: kiểm tra file → sao lưu an toàn → dừng server → ghi file →
   tải lại plugin/mod → xong.

Nhập chỉ chạy khi dịch vụ active + chưa hết hạn (như khôi phục sao lưu),
chủ/quản trị tối cao, cần xác nhận rõ ràng, rate limit 3 lần/30 phút,
audit như xuất. Trong lúc nhập, khóa khôi phục sao lưu được giữ nên
file/power/addon mutation khác bị chặn như lúc restore.

## Cắt khỏi MVP (cố ý)

- Tạo dịch vụ mới / đổi egg / đổi phiên bản Minecraft từ file.
- Docker-driver node (không có archive API như agent) — cùng giới hạn với
  sao lưu tệp hiện tại.
- Mã hóa file bằng mật khẩu, ký số, nén zstd, xuất từng phần (chọn world
  riêng), nhập jar tải tay, tự khởi động lại server sau nhập.
- Xóa hẳn file trên node khi chấm dứt sau cửa sổ (khoảng trống vòng đời
  sẵn có, xem trên).
