# Mica Egg

Chuẩn "egg" riêng của Micahost: công thức tạo một game server (image,
startup, biến, script cài đặt) — tương thích hai chiều với egg Pterodactyl
(PTDL_v2), cộng phần mở rộng sáng tạo riêng của Mica.

## Tương thích Pterodactyl
- `importPterodactylEgg(json)` — nạp egg Pterodactyl có sẵn, chạy trên Mica.
- `exportPterodactylEgg(egg)` — xuất PTDL_v2, Pterodactyl đọc được.
  Phần mở rộng Mica nằm trong khóa `mica`, Pterodactyl bỏ qua,
  Mica import lại giữ nguyên (round-trip không mất dữ liệu).

## Phần sáng tạo riêng của Mica (`mica.*`)
| Trường | Ý nghĩa |
|---|---|
| `category/icon/color/tags` | Hiển thị storefront theo vibe Mica |
| `runtime` | Engine + phiên bản hỗ trợ (java 17/21, bun 1...) |
| `resourcePresets` | Gói CPU/RAM/disk gợi ý theo use-case |
| `ports[]` | Cổng có tên (Game/Query/Dynmap), protocol, cổng chính |
| `health` | Cách biết server đã lên: console pattern / tcp / http + timeout |
| `console.colorRules` | Luật tô màu console riêng của egg (màu plugin ANSI vẫn thắng) |
| `files.templates` | File mẫu tạo sẵn (eula.txt...) |
| `files.backupPaths` | Đường dẫn sao lưu mặc định (world, plugins...) |
| `features` | plugins/mods/modpacks/databases/schedules — panel hiện tab theo cờ này |
| `update` | Kênh cập nhật stable/beta/manual + nguồn |

## Egg mẫu
- `eggs/minecraft-paper.mica.json` — PaperMC, plugin, 3 cổng, preset SMP.
- `eggs/bun-bot.mica.json` — bot Discord/Telegram bằng Bun.
- 19 egg game hot VN (Minecraft modded/Bedrock, Terraria, Rust, Palworld,
  ARK, Valheim, Project Zomboid, CS2, FiveM + tier 2) — xem
  `docs/games-catalog.md` cho bảng preset/cổng/nguồn research và quy ước
  tag `genre:/players:/sleep:/session:/license:/tier:` trong `mica.tags`.
- Dòng code/tool (bot Discord/Telegram Node/Bun/Python, worker/app, cron):
  `eggs/discord-bot-*.mica.json`, `telegram-bot-*.mica.json`,
  `node-worker`/`bun-worker`/`python-worker`, `cron-runner` — tier giới hạn
  Mini/Standard/Pro qua resource preset, tag `outbound-only`/`inbound-port`,
  rule `secret` cho token. Chi tiết: `docs/code-hosting.md`.

## Lộ trình
1. Admin import/export egg JSON, gắn egg vào gói dịch vụ.
2. Cấp phát Docker-core đọc egg (image/startup/biến/cổng) thay cấu hình rời.
3. Mica Agent trên node thực thi egg — đã có vòng đời container + file API + stats (`agent/README.md`); còn install script, health check, backup.
4. Thư viện egg cộng đồng: chia sẻ, đánh giá, ký số egg.

## Cập nhật bối cảnh (2026-12-25)
- Pterodactyl Panel 2.0.0 và Pelican Panel 1.0.0 cùng ra ngày 2026-12-09.
  Pterodactyl 2.0 bỏ Nest, thay bằng Tags; Application API nest endpoints bị
  gỡ — billing module bị ảnh hưởng nhất. Egg 1.x import được.
- Pelican (fork, AGPLv3) hứa không breaking API/egg format tới 2.0,
  egg import/export thêm YAML.
- Minecraft đổi số phiên bản theo năm: 26.x cần Java 25; Paper stable
  hiện tại 26.3, 26.4 mới alpha. Egg mẫu đã cập nhật Java 25 / 26.3.
- Oracle Always Free Ampere A1 bị cắt nửa từ 2026-06: còn 2 OCPU/12GB.
