# Pin Docker image theo digest

Tag trôi (`:latest`, `:debian`, `:java_25`, `:1`, `:22-slim`) có thể đổi
nội dung bất cứ lúc pull nào — runtime của khách đã trả tiền đổi dưới
chân họ, và một image bị chiếm quyền upstream sẽ vào thẳng node.
Micahost pin mọi image trong `eggs/*.mica.json` (`dockerImages` +
`installContainer`) theo digest: `repo:tag@sha256:<digest>`, trong đó
digest là của **manifest list / OCI index** nếu image multi-arch (không
pin từng arch — Docker tự chọn arch của node khi pull).

Cổng xuất bản chặn gói game/code mở bán với image chưa pin
(`server/games-catalog.ts:isPinnedDockerImage`, áp ở
`shop.saveCatalogProduct` và `publish.bulkPublish`): pin digest hoặc tag
phiên bản cụ thể (major.minor trở lên) mới qua. Nháp được giữ tag trôi.
Admin → Xuất bản hiện trạng thái pin từng gói (digest + ngày resolve /
tag phiên bản / chưa pin).

## Lệnh

```sh
bun run images:pin                # báo cáo egg/image/tag/digest/resolved-at, không ghi
bun run images:pin -- --write     # ghi tag@sha256:… vào egg + eggs/image-pins.json
bun run images:pin -- --check     # digest đã pin còn tồn tại trên registry? (exit 1 nếu mất/chưa pin)
bun run images:pin -- --only minecraft-paper,terraria
bun run images:pin -- --tier top  # top | second | code
bun run images:pin -- --json --strict   # cho CI: exit 1 nếu còn unresolved
```

Cơ chế (`server/image-pinning.ts`): Docker Registry HTTP API v2 / OCI
distribution spec, HEAD manifest theo tag (fallback GET manifest —
metadata nhỏ, **không pull layer**), token ẩn danh theo
`WWW-Authenticate` challenge (Docker Hub, GHCR, registry OCI công khai
khác), retry 429/503 theo `Retry-After`. Không dùng credential. Registry
private/host nội bộ hoặc token ẩn danh bị từ chối → báo **unresolved**
kèm lý do, image giữ nguyên chưa pin — không bao giờ đoán digest.
`HTTPS_PROXY`/`HTTP_PROXY` được tôn trọng (Bun fetch không tự đọc env).

Fallback Docker Hub: một số proxy egress chặn response manifest thành
công (treo tới timeout). Khi đường registry lỗi mạng/token cho image
Docker Hub, script hỏi Hub API công khai
(`hub.docker.com/v2/repositories/<repo>/tags/<tag>`) — trường `digest`
ở đó là digest manifest list của tag, cùng giá trị registry trả ở
`Docker-Content-Digest`. Báo cáo ghi rõ khi resolve qua fallback này.
GHCR không có API công khai tương đương (Packages API cần auth).

`eggs/image-pins.json` là manifest pin: mỗi `repo:tag` → digest,
registry, media type, `resolvedAt` (lần đầu digest này được pin),
`lastCheckedAt`. UI đọc file này để hiện ngày resolve. Sau `--write`,
nháp template chưa sửa trong DB tự đồng bộ `provision_config` theo egg
ở lần seed kế tiếp (giá/trạng thái admin đã đặt không bị đụng); gói đã
xuất bản/đã sửa tay thì không tự đổi — sửa image của gói hoặc gỡ xuất
bản rồi xuất bản lại sau khi rà.

## Nhịp re-pin

- **Trước mỗi đợt xuất bản**: chạy `--write`, rà diff egg (digest đổi =
  upstream đã phát hành bản mới — đọc changelog image nếu là bản nhảy
  lớn), commit riêng một commit pin.
- **Hằng tháng**: `--check` (digest còn tồn tại) + `--write` để nhận
  bản vá bảo mật của base image; test dựng thử 1 server mỗi dòng game
  top-tier trên node test trước khi đợt pin chạm gói đang bán.
- **Khi có advisory bảo mật** của base image (Debian/Node/Python/Bun/
  Java yolks): re-pin ngay, không chờ nhịp tháng.
- Image cộng đồng (Wine: `trueosiris/vrising`,
  `jammsen/sons-of-the-forest-dedicated-server`) pin digest chỉ khóa
  *phiên bản*, không tạo niềm tin: vẫn cần quyết định build image
  Wine riêng của Micahost trước khi bán rộng hai dòng này.

## Rollback

Digest cũ nằm trong lịch sử git của egg + `image-pins.json`:

```sh
git log --oneline -- eggs/            # tìm commit pin trước
git show <commit>:eggs/<egg>.mica.json | grep -A3 dockerImages
```

Khôi phục bằng cách sửa ref trong egg về `repo:tag@sha256:<digest cũ>`
(hoặc `git revert` commit pin), commit, deploy; nháp template tự đồng
bộ, gói đang bán sửa image thủ công trong Admin. Server đang chạy
không bị ảnh hưởng cho tới lần recreate/pull kế tiếp. Lưu ý registry có
thể GC digest không còn tag trỏ tới sau thời gian dài — `--check` phát
hiện sớm; rollback xa hơn vài tháng nên kiểm tra digest còn tồn tại
trước khi hứa với khách.

## Trạng thái đợt pin đầu (2026-12-26)

10/13 image duy nhất đã pin (toàn bộ Docker Hub: `debian:bookworm-slim`,
`alpine:3.19`, `ubuntu:24.04`, `oven/bun:1`, `node:22-slim`,
`node:20-slim`, `python:3.12-slim`, `python:3.11-slim`,
`trueosiris/vrising:latest`,
`jammsen/sons-of-the-forest-dedicated-server:latest`).

Chưa resolve được trong môi trường dev hiện tại (proxy egress chặn
response manifest đã xác thực của GHCR — request treo tới timeout, cả
`curl` lẫn Bun; token ẩn danh vẫn lấy được): 
`ghcr.io/parkervcp/yolks:debian` (mọi game SteamCMD),
`ghcr.io/pterodactyl/yolks:java_21`, `ghcr.io/pterodactyl/yolks:java_25`
(Minecraft Java). Chạy trên máy dev/node không qua proxy chặn manifest:

```sh
bun run images:pin -- --write --only minecraft-paper,minecraft-modded,terraria
# hoặc toàn bộ: bun run images:pin -- --write --strict
```

rồi commit diff egg + `image-pins.json`. Tới lúc đó các gói dùng yolks
GHCR vẫn bị cổng pin chặn xuất bản — đúng thiết kế, đừng gỡ cổng.

Chưa thuộc phạm vi đợt này: `CUSTOM_WEB_RUNTIME_IMAGES` trong
`server/shop.ts` (runtime web tùy chỉnh `node:22-alpine`…) chưa pin —
pin theo cùng quy trình khi mở bán dòng web tùy chỉnh.

Kiểm chứng trên node thật trước đợt bán đầu: pull thử một ref đã pin
(`docker pull debian:bookworm-slim@sha256:…`) và dựng thử server, vì
panel/agent gọi Docker Engine `/images/create?fromImage=<ref>` nguyên
văn — ref dạng `tag@digest` là chuẩn Docker nhưng cần xác nhận trên
phiên bản Docker của node OVH.
