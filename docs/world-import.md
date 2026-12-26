# Nhập world Minecraft từ host cũ (.zip) — MVP

Khách đến từ Aternos/host khác thường chỉ có một file `.zip` chứa world,
không có `.micasnap`. Tính năng này nhập world đó vào server Minecraft
Java trong panel (tab Sao lưu, hoặc nút "Nhập world .zip" ở tab Tệp),
dùng lại đúng mô hình an toàn của sao lưu/.micasnap: kiểm tra toàn bộ
file trước, bản sao lưu an toàn trước khi thay, dừng server, ghi qua
Mica Agent, lỗi giữa chừng thì khôi phục lại dữ liệu cũ, xong để server
dừng cho khách tự bật.

## File .zip nhận được

Neo nhận diện là `level.dat` (world Java). Các layout:

- `level.dat` ở gốc zip (nén thẳng nội dung thư mục world). Chỉ các tên
  thuộc world ở cấp gốc được nhập (`region/`, `playerdata/`, `data/`,
  `datapacks/`, `DIM-1/`, `DIM1/`, …); phần còn lại của một zip cả
  server (plugin, jar, `server.properties`, script khởi động) bị bỏ qua
  và đếm trong bản tóm tắt xem trước.
- Một thư mục world `X/level.dat` (singleplayer, Aternos), kèm tùy chọn
  thư mục anh em kiểu Bukkit `X_nether/`, `X_the_end/`. `DIM-1`/`DIM1`
  nằm trong world (kiểu vanilla) giữ nguyên như trong file.
- Zip cả server lồng nhau: thư mục world nông nhất thắng; nếu có nhiều
  world cùng cấp, thư mục trùng tên đích (`world` hoặc `level-name`)
  được chọn và world còn lại báo trong cảnh báo, không nhập. Không có
  thư mục trùng tên đích thì từ chối, yêu cầu nén riêng một world.

Thư mục đích theo `level-name` trong `server.properties` của server
(thường là `world`); giá trị lạ/không đọc được thì về `world`. Chỉ các
thư mục đích có trong file mới bị thay — zip chỉ có overworld thì
Nether/End hiện tại trên server giữ nguyên.

Xem trước (preview) hiện: tên world + phiên bản Minecraft đọc từ
`level.dat` (NBT, chỉ để hiển thị), số tệp/dung lượng giải nén, thư mục
sẽ thay, Nether/End kèm theo, số file region/người chơi/datapack, lần
chơi cuối, phần bị bỏ qua. Khách xác nhận mới nhập.

## An toàn (file .zip là dữ liệu không tin cậy)

Kiểm tra ở panel (`server/world-import-format.ts`) trước khi đụng server:

- Mục lục zip (central directory) và header cục bộ phải khớp nhau;
  zip64 được hỗ trợ; zip nhiều đĩa, có mật khẩu, nén kiểu lạ
  (bzip2/lzma/…) bị từ chối bằng câu rõ ràng. Chỉ nhận stored/deflate.
- Từ chối toàn file nếu có: đường dẫn thoát thư mục (`..`, tuyệt đối,
  ổ đĩa, backslash), symlink/tệp đặc biệt, tệp trùng lặp, xung đột
  hoa/thường, tệp nằm dưới tệp.
- Chỉ thư mục world được nhập. Trong world: jar, script, tệp thực thi
  và tệp bí mật (`.env`, token…) bị từ chối; datapack `.zip` trong
  `datapacks/` là dữ liệu world bình thường nên giữ. `session.lock` cũ
  bị bỏ. Không chạy bất cứ thứ gì từ file, không nhập jar.
- Trần: file zip tối đa `MICAHOST_WORLD_IMPORT_MAX_BYTES` (mặc định
  4 GiB), tổng giải nén kẹp theo đĩa gói (4–200 GiB như khôi phục sao
  lưu), tối đa 200.000 mục, sâu tối đa 64, tỉ lệ nén bất thường (zip
  bomb) bị từ chối. Khi chuyển đổi zip → tar.gz trên panel, byte giải
  nén thật được đếm lại và CRC32 từng tệp được kiểm — file hỏng/khai
  gian thất bại ở panel, server chưa bị dừng hay đụng vào.

Sau khi chuyển đổi xong mới: khóa khôi phục (chặn thao tác tệp/nguồn/
cài plugin chồng chéo), tạo bản sao lưu an toàn `pre-restore` gồm đường
dẫn egg + thư mục đích (kể cả `level-name` tùy chỉnh), dừng server nếu
đang chạy, ghi qua agent `/backup/restore` (agent tự kiểm tra archive
trước khi xóa đường dẫn đích). Ghi lỗi thì tự khôi phục bản an toàn;
khôi phục tự động cũng lỗi thì báo rõ id bản an toàn để khách khôi phục
tay trong mục Sao lưu. Tiến trình hiện ở khay tác vụ (tải lên %, kiểm
tra, giải nén theo tệp/byte, sao lưu an toàn, dừng, ghi, khôi phục).

Quyền + giới hạn: chỉ chủ dịch vụ hoặc quản trị đầy đủ; dịch vụ phải
đang hoạt động, chưa hết hạn, trên node Mica Agent; rate limit như
.micasnap (preview 6, import 3 trong 30 phút); thao tác của nhân sự
trên dịch vụ khách được ghi audit kèm tên file.

## Cấu hình

| Env | Ý nghĩa |
|---|---|
| `MICAHOST_WORLD_IMPORT_MAX_BYTES` | Trần file .zip tải lên (mặc định 4 GiB) |
| `MICAHOST_WORLD_IMPORT_TMP_DIR` | Thư mục tạm trên panel (mặc định `<backup dir>/world-import-tmp`, tự dọn file >24 giờ) |

## Cắt khỏi MVP (cố ý)

- World/server **Bedrock** (`level.dat` thô + `db/`): từ chối bằng câu
  rõ ràng, chưa nhập. Java trước.
- Nhập plugin/mod/cấu hình từ zip cả server: không — plugin/mod đi qua
  trình cài Modrinth, cấu hình giữ của server đích. Mang cả server thì
  dùng `.micasnap` (docs/micasnap.md).
- Xếp hàng nhập khi server đang cấp phát (như re-rent .micasnap): chưa;
  chờ server hoạt động rồi nhập.
- Đổi cấu trúc dimension vanilla ↔ Bukkit (`DIM-1` trong world vs
  `world_nether/DIM-1`): giữ nguyên cấu trúc trong file.
- Game khác Minecraft: chưa; neo `level.dat` là của Minecraft Java.
