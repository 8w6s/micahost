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
  "excluded": { "secretFiles": 2, "redactedFiles": 1, "unmanagedJars": ["SomePlugin.jar"] },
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
`whitelist.json`, `banned-players.json`, `config` nếu egg chưa có) —
chỉ file nào tồn tại mới vào. `banned-ips.json`/`usercache.json` không
vào bản xuất mới (IP + lịch sử tên/UUID của người chơi thứ ba; file
bàn giao được khuyến khích đưa cho người khác) nhưng bản chụp cũ chứa
chúng vẫn nhập được. `worldIncluded` = có ít nhất một đường dẫn world/save tồn tại lúc xuất.

Loại trừ bắt buộc (đếm số lượng trong `excluded.secretFiles`, không ghi tên):

- `.env*` (trừ `.example/.sample/.template`) — agent đã bỏ qua sẵn, panel
  lọc lại lần nữa;
- `forwarding.secret`, `velocity.toml`, `paper-global.yml` (chứa velocity
  secret), `user_jvm_args.txt`, mọi file tên khớp
  `*secret*`, `*token*`, `*password*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`,
  `*.jks`, `*.keystore`, `*.ppk`, `*.kdbx`, khóa riêng SSH
  (`id_rsa*`/`id_ed25519*`/`id_ecdsa*`/`id_dsa*`, trừ `.pub`), `.npmrc`,
  `.pypirc`, `.netrc`, `.git-credentials`, `auth.json`;
- thư mục `.git/`, `.ssh/`, `.gnupg/`, `.aws/`, `.azure/`, `secrets/`
  (bất kỳ cấp nào), `.mica-modpack-staging-*`, `.mica-modpack-prev-*`;
- **bí mật trong nội dung config**: file config text nhỏ (≤1 MiB,
  `.properties/.yml/.yaml/.toml/.json/.cfg/.conf/.ini`, gồm
  `server.properties` và `plugins/*/config.yml`) được viết lại khi xuất
  với giá trị của khóa bí mật đã biết bị xóa trắng (`rcon.password`,
  `*password*`, `*token*`, `*secret*`, `api-key`… theo đoạn khóa, kể cả
  camelCase như `mySQLPassword`/`BotToken`) và mật khẩu trong URL
  `scheme://user:pass@` bị che; số file đã che ghi ở
  `excluded.redactedFiles`. Đây là best-effort theo tên khóa: bí mật
  nằm dưới khóa không nhận diện được, hoặc trong file nhị phân/lớn hơn
  1 MiB, vẫn có thể đi theo file — khách chia sẻ file cho người khác
  cần tự rà soát config. Khi nhập lại server của mình, các khóa đã che
  cần điền lại (vd đặt lại `rcon.password`);
- **binary addon được quản lý** (plugin/mod/datapack/resourcepack đã cài
  qua panel và file thuộc manifest modpack): không đóng vào payload, chỉ
  ghi project/version id trong manifest. Khi nhập, panel tải lại từ
  Modrinth qua trình cài sẵn có (kiểm sha512 + kích thước từ metadata tươi,
  rồi đối chiếu sha256 đã ghim) — không bao giờ tin jar trong file tải lên.
- **jar không được quản lý** trong `plugins/`/`mods/` (tải tay): cũng không
  đóng vào, tên file ghi trong `excluded.unmanagedJars` để khách biết mà
  tự mang theo. Giao diện nói rõ điều này trước khi xuất.
- **file tạm spark** (`plugins/spark/tmp/`, `config/spark/tmp/`,
  `spark/*.tmp`): dữ liệu tạm của profiler, không phải dữ liệu server —
  không đóng vào khi xuất; file `.micasnap` cũ còn chứa chúng thì khi
  nhập bị bỏ qua an toàn (không từ chối cả file), cấu hình spark thật
  (`plugins/spark/config.json`) vẫn đi theo.
- **khóa allocation trong `server.properties`** (`server-port`,
  `query.port`, `rcon.port`, `server-ip`): thuộc về allocation của
  server đã viết file, không thuộc bản chụp — bị loại khi xuất. Khi
  nhập (kể cả file cũ còn `server-port` của allocation cũ),
  `server-port` được ghim lại theo cổng container chính của dịch vụ
  đích (suy đúng cách cấp phát suy ra: port của egg, biến `*_PORT`,
  `cfg.port` của gói), các khóa còn lại bị loại để egg tự suy lại ở
  lần tạo lại container; không suy được cổng đích thì loại luôn
  `server-port` thay vì giữ cổng cũ. Các dòng còn lại của
  `server.properties` (motd, level-name, gameplay) giữ nguyên.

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
  đối/ổ đĩa `C:`/`..`/backslash/ký tự điều khiển/tên dành riêng Windows/
  dấu chấm-khoảng trắng cuối đoạn đều từ chối), entry không phải
  file/dir thường (symlink/hardlink/device từ chối), trùng đường dẫn
  trong payload (kể cả trùng để che file manifest thiếu — kiểm hai
  chiều manifest ↔ payload), xung đột hoa/thường hoặc chuẩn hóa
  Unicode, file/dir xung đột, thư mục khai báo kích thước dữ liệu,
  mode payload lệch manifest, file mang quyền thực thi (xuất tự gỡ bit
  thực thi), artifact trùng project/xung đột đường dẫn đích/kích thước
  ngoài trần trình cài, biến chứa shell metachar hoặc giá trị dạng cờ
  (`-Xmx…`) — tất cả bị **từ chối toàn bộ file**. Mọi byte giải nén
  (header, padding, pax/global header, entry bị loại) đều tính vào
  trần nên gzip bomb bị chặn theo trần, không theo kích thước khai.
  Jar trong `plugins/`/`mods/` và đuôi thực thi/script
  (`.sh/.exe/.dll/.so/.bat/.cmd/.ps1`) cũng bị **từ chối toàn bộ file** —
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
- Sau chấm dứt (bughunt59): lượt dọn định kỳ của billing scheduler
  (15 phút) xóa container + tệp trên node của dịch vụ game/code đã
  chấm dứt qua `deleteContainerCore`, thử lại với backoff khi node
  không liên lạc được. `MICAHOST_TERMINATED_CONTAINER_DELETE=0` tạm
  dừng lượt xóa này (ví dụ giữ chứng cứ điều tra) mà không dừng việc
  chấm dứt; mặc định bật.

## Nhập (import)

Khôi phục vào **dịch vụ của chính mình** (cùng egg; Minecraft phải
cùng phiên bản + loader nếu manifest có artifact/modpack), gồm cả dịch vụ
vừa đặt/thanh toán xong còn đang cấp phát (luồng thuê lại, xem dưới). File
không bao giờ tự tạo dịch vụ: chỉ gắn vào dịch vụ đã thanh toán sẵn có.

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
   bản an toàn trước nhập (file + bản ghi addon + bản ghi modpack/kèm
   danh sách file của pack + env override của các biến trong manifest)
   và báo rõ; nếu cả khôi phục an toàn cũng lỗi thì báo id bản an toàn
   để hỗ trợ xử lý tay. Lượt nhập giữ chỗ in-flight từ trước khi kiểm
   tra file (xuất/nhập khác không chen vào lúc parse file lớn) và kiểm
   lại trạng thái/chủ sở hữu/install-busy sau parse; kiểm tra server
   đang chạy mà lỗi thì hủy trước khi ghi, không đoán là đã dừng. Tiến trình hiện ở task tray
   theo pha: kiểm tra file → sao lưu an toàn → dừng server → ghi file →
   tải lại plugin/mod → xong.

Nhập chỉ chạy khi dịch vụ active + chưa hết hạn (như khôi phục sao lưu),
chủ/quản trị tối cao, cần xác nhận rõ ràng, rate limit 3 lần/30 phút,
audit như xuất. Trong lúc nhập, khóa khôi phục sao lưu được giữ nên
file/power/addon mutation khác bị chặn như lúc restore.

## Thuê lại: nhập vào dịch vụ vừa đặt (re-rent)

Khách hết hạn tải bản chụp, đặt gói mới cùng egg, thanh toán xong là tải
file lên được ngay — không cần chờ cấp phát xong:

- Điểm vào: link "Khôi phục từ file .micasnap" ở hóa đơn đã thanh toán,
  thẻ cấp phát trong panel, hoặc tab Sao lưu (`?tab=backups&snap=import`).
- **Kiểm tra trước (preview)**: file được kiểm toàn bộ (checksum, schema,
  trần kích thước) và đối chiếu egg/phiên bản Minecraft+loader với gói vừa
  đặt (đọc từ cấu hình sản phẩm, chưa cần node/container). Hộp xác nhận
  hiện tóm tắt manifest: egg, phiên bản, ngày tạo, số tệp/dung lượng, có
  world không, plugin/mod + modpack sẽ tải lại, biến cấu hình, jar tải tay
  không nằm trong file. Lệch egg/phiên bản thì chặn ngay với lý do rõ ràng
  (kèm phiên bản trong bản chụp), không xếp hàng.
- Xác nhận khi server đã sẵn sàng → nhập ngay như mục Nhập. Server còn
  `pending`/`provisioning` (hoặc active nhưng chưa gắn node agent) → file
  đã kiểm được giữ ở `snap-tmp/pending/` + hàng `snap_pending_imports`
  (một bản chờ/dịch vụ, tối đa 3 bản chờ/tài khoản, hết hạn chờ
  `MICAHOST_SNAP_PENDING_TTL_HOURS`, mặc định 72 giờ).
- Runner (scheduler 1 phút + panel poll tự kích) nhập tự
  động khi dịch vụ active trên node Mica Agent: claim `queued → running`
  và mọi chuyển trạng thái cuối đều nguyên tử theo DB nên runner chồng
  nhau không chạy trùng/không ghi đè hàng đã xong; gửi lại cùng file khi
  đang chờ là idempotent, file khác bị chặn tới khi hủy bản đang chờ
  (nút hủy trong panel). Nhập chạy đúng đường cũ: sao lưu an toàn trước
  nhập, rollback khi lỗi, tiến trình ở task tray, server để dừng sau khi
  xong. File chờ bị tráo trên đĩa (sha256 khác lúc xếp hàng) bị từ chối
  trước khi ghi. Bị chặn tạm thời (đang khôi phục/cài plugin, dịch vụ
  hết hạn chờ gia hạn) thì hàng quay lại `queued` tới hạn TTL thay vì
  thất bại và mất file; dịch vụ chuyển tài khoản giữa chừng thì hủy rõ
  ràng. Hàng chờ chưa sẵn sàng không chặn hàng đã sẵn sàng phía sau;
  hết hạn TTL được quét riêng. Trần giữ file: tối đa 3/tài khoản (kiểm
  trong transaction), trần tổng byte tùy chọn
  `MICAHOST_SNAP_PENDING_MAX_BYTES`, và từ chối giữ file khi đĩa panel
  còn dưới dự trữ `MICAHOST_SNAP_PENDING_MIN_FREE_BYTES` (mặc định
  1 GiB).
- Cấp phát thất bại / dịch vụ tạm ngưng-chấm dứt / node không phải Mica
  Agent / quá hạn chờ / runner gián đoạn giữa chừng: hàng chờ chuyển
  `failed`/`expired` với lý do rõ ràng + đường liên hệ hỗ trợ trong panel
  (kèm mã dịch vụ), file chờ bị xóa. Kết quả chờ hiện trong panel 7 ngày.
- Không có đường tạo dịch vụ miễn phí: hàng dịch vụ chỉ tồn tại sau thanh
  toán; upload vào id không tồn tại/tài khoản khác bị từ chối, quota gói
  (đĩa) vẫn chặn qua trần giải nén theo đĩa gói đích như nhập thường.

## Cắt khỏi MVP (cố ý)

- Tạo dịch vụ mới từ file (chưa đặt/thanh toán) / đổi egg / đổi phiên bản
  Minecraft từ file.
- Docker-driver node (không có archive API như agent) — cùng giới hạn với
  sao lưu tệp hiện tại.
- Mã hóa file bằng mật khẩu, ký số, nén zstd, xuất từng phần (chọn world
  riêng), nhập jar tải tay, tự khởi động lại server sau nhập.
- Xóa hẳn file trên node khi chấm dứt sau cửa sổ (khoảng trống vòng đời
  sẵn có, xem trên).
