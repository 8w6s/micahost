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

## Trạng thái pin (cập nhật 2026-12-26, vòng prod2)

**13/13 image duy nhất đã pin digest**, gồm 3 image GHCR yolks trước
đây bị proxy egress chặn manifest — lần chạy lại 2026-12-26 resolve
được qua registry API ẩn danh: `ghcr.io/pterodactyl/yolks:java_21`,
`ghcr.io/pterodactyl/yolks:java_25`, `ghcr.io/parkervcp/yolks:debian`
(digest trong `eggs/image-pins.json`). Toàn bộ 67 lượt dùng image
trong 29 egg đều resolved, 0 unresolved (`images:pin -- --write
--strict`). Hệ quả: cổng pin không còn chặn gói game/code nào; thứ
còn giữ gói ở nháp là quota/license (xem `docs/production-deploy.md`
mục 4).

Chưa thuộc phạm vi đợt này: `CUSTOM_WEB_RUNTIME_IMAGES` trong
`server/shop.ts` (runtime web tùy chỉnh `node:22-alpine`…) chưa pin —
pin theo cùng quy trình khi mở bán dòng web tùy chỉnh.

Kiểm chứng trên node thật trước đợt bán đầu: pull thử một ref đã pin
(`docker pull debian:bookworm-slim@sha256:…`) và dựng thử server, vì
panel/agent gọi Docker Engine `/images/create?fromImage=<ref>` nguyên
văn — ref dạng `tag@digest` là chuẩn Docker nhưng cần xác nhận trên
phiên bản Docker của node OVH.

## Quyết định image Wine (V Rising / Sons of the Forest, 2026-12-26)

Cả hai game chỉ có dedicated server Windows; trên Linux chạy qua
Wine trong image cộng đồng đã pin digest. Pin khóa phiên bản, không
tạo niềm tin — đây là brief để chủ shop chốt giữ/hold, chưa build
image riêng trong đợt freeze.

| | `trueosiris/vrising:latest` (V Rising) | `jammsen/sons-of-the-forest-dedicated-server:latest` (Sons) |
|---|---|---|
| Bảo trì | Docker Hub cập nhật lần cuối ~7 tháng trước (kiểm tra 2026-12-26); README ghi đã test V Rising 1.1. Base Ubuntu 22.04, Wine dòng cũ (bản `winehq` riêng cho lỗi assertion). | Còn bảo trì tích cực: refactor lớn 01/2025 (bỏ root, PUID/PGID), changelog 01/2026 (healthcheck, lọc log, CI test cổng), base `cm2network/steamcmd:root` + WineHQ + Xvfb, `ALWAYS_UPDATE_ON_START`. |
| Rủi ro vận hành | Server passworded join qua Steam có thể không được (README upstream); khởi động có thể tới ~10 phút; log spam fixme Wine; game update lớn (1.2+) có thể vỡ tới khi maintainer cập nhật — mà nhịp cập nhật đang chậm. | RAM thật cao (tối thiểu 8GB, khuyến nghị 16GB cho 4 người) so với preset 8/12/16GB hiện tại; breaking change theo đợt refactor của upstream. |
| Trạng thái bán | Trong subset xuất bản được (6GB). | Đã hold vì license/điều khoản thương mại, không liên quan image. |

**Khuyến nghị:** Sons giữ hold như hiện tại (image tốt không gỡ được
cổng license). V Rising **không bán ở đợt đầu tiên**: giữ nháp tới
khi (a) dựng thử trên node thật qua một chu kỳ update game, hoặc
(b) có image Wine riêng của Micahost. Lý do: đây là image duy nhất
trong subset bán được mà upstream đã ~7 tháng không cập nhật, base
OS/Wine cũ, và lỗi join-server-passworded chạm thẳng trải nghiệm
khách trả tiền; 27 gói game còn lại đủ mở bán. Nếu chủ shop vẫn muốn
bán sớm: gắn nhãn "Wine/thử nghiệm" trên trang gói, giới hạn số
lượng, giá buổi thay vì tháng, và ghi rõ thời gian khởi động dài.

**Build image riêng khi nào:** khi V Rising (hoặc Sons, nếu gỡ được
license) chứng minh có nhu cầu trả tiền. Phạm vi: base Debian slim
pin digest + WineHQ + SteamCMD + Xvfb, entrypoint tự update server
khi start, chạy non-root, healthcheck theo console pattern của egg;
chi phí thật là bảo trì hằng tháng (re-pin base/Wine, test sau mỗi
game update) chứ không phải lần build đầu. Tới lúc đó image cộng
đồng đã pin vẫn là đường lui an toàn vì digest không trôi.

Nguồn (truy cập 2026-12-26): https://hub.docker.com/r/trueosiris/vrising ·
https://deepwiki.com/jammsen/docker-sons-of-the-forest-dedicated-server ·
https://servernewshub.com/best-vps-for-sons-of-the-forest-server-2026/
