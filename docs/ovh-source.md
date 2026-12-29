# Nguồn hạ tầng OVHcloud cho Micahost

Quyết định 2026-12-26: dùng OVHcloud làm nguồn node game server cho tới khi
có quyết định khác. Tài liệu này ghi số liệu đã kiểm chứng, kiến trúc
adapter và runbook mua node đầu tiên. **Chưa mua gì, chưa có tài khoản OVH
thật trong hệ thống; đặt hàng thật bị khóa cứng trong code.**

## 1. Số liệu kiểm chứng (2026-12-26)

Giá ex. GST/VAT, cấu hình gốc, trả theo tháng. Kiểm chứng từ trang chính
thức OVHcloud/Kimsufi cùng ngày; giá có thể đổi — kiểm tra lại ở
configurator trước khi mua.

| Gói | CPU | RAM | Lưu trữ | Băng thông | Giá/tháng | Phí cài đặt | APAC |
|---|---|---|---|---|---|---|---|
| Rise-Game-1 | Ryzen 5 5600X 6c/12t 3.7/4.6 GHz | 32–64 GB | 2×512 GB NVMe | 1 Gbps, quota ra 25 TB | **US$72** | **US$72** | Có (SGP/SYD/YNM) |
| Rise-Game-2 | Ryzen 7 5800X 8c/16t 3.8/4.7 GHz | 64–128 GB | 2×960 GB NVMe | 1 Gbps, quota ra 25 TB | **US$100** | **US$100** | Có |
| SYS-GAME-1 | Ryzen 5 3600X 6c/12t 3.8/4.4 GHz | 32–64 GB | 2×512 GB NVMe | 500 Mbps | **US$55.30** | chưa kiểm chứng riêng | **Không có variant Singapore** trong catalog SG (kiểm chứng 2026-12-28, mục Stock watch) |
| SYS-GAME-2 | Ryzen 7 3800X 8c/16t 3.9/4.5 GHz | 64 GB | 2×960 GB NVMe | 500 Mbps | **US$72** | chưa kiểm chứng riêng | **Không có variant Singapore** trong catalog SG (kiểm chứng 2026-12-28) |

Nguồn:
- https://www.ovhcloud.com/asia/lp/baremetal/game/ (SYS-GAME-1 US$55.30,
  Rise-Game-1 US$72 + cài đặt US$72, Rise-Game-2 US$100 + US$100;
  ghi chú traffic APAC bị tính riêng)
- https://eco.ovhcloud.com/asia/rise/ (Rise-Game-1 spec; APAC: 1 Gbps,
  giới hạn 25 TB/tháng gồm trong giá)
- https://www.kimsufi.com/en/use-cases/uc-game-server-hosting/
  (SYS-GAME-1/2, Rise-Game-1 spec + giá USD)
- https://www.ovhcloud.com/en-sg/lp/baremetal/game/ (giá SGD: Rise-Game-1
  S$96.24 + cài đặt S$96.24; SYS-GAME-1 S$73.99, khuyến mãi S$62.89 năm đầu
  tại thời điểm crawl — khuyến mãi có thể đã hết)

Nhận xét số khởi điểm của parent: Rise-Game-1 ~US$72 Ryzen 5 5600X
32–64 GB ✔; SYS-GAME-1 ~US$55.30 Ryzen 5 3600X 32 GB ✔ (RAM tới 64 GB);
Rise APAC 25 TB ✔; phí cài đặt ~1 tháng ✔ (Rise-Game đúng bằng 1 tháng).

### Băng thông APAC
- Dedicated APAC (SGP/SYD/YNM): chỉ traffic **ra** tính vào quota
  (Rise: 25 TB/tháng gồm trong giá); vượt quota thì **bị bóp băng thông**
  và nhận email mời nâng cấp, không tự tính phí vượt theo tài liệu OVH.
  Nâng cấp qua API/console (gói 50/100/150 TB hoặc unmetered — giá tùy
  dòng máy, kiểm tra lúc mua).
  Nguồn: https://docs.us.ovhcloud.com/en/bare-metal-cloud/dedicated-servers/all-about-apac-region-servers
- 25 TB/tháng ≈ 77 Mbps trung bình liên tục — đủ cho nhiều server game
  (Minecraft/Rust thường vài Mbps/server), rủi ro chính là tải file/modpack
  và backup ra ngoài. Cần theo dõi quota trong admin khi vận hành thật.

### Phí cài đặt & kỳ hạn
- Eco (Kimsufi/SYS/Rise): phí cài đặt = 1 tháng tiền thuê khi trả tháng.
  Nhiều nguồn thứ cấp (đọc catalog OVH 2026-12-14) ghi trả trước 12/24
  tháng thì miễn phí cài đặt và giảm ~5%; trang chính thức Asia chưa ghi
  rõ điều này cho Rise-Game — **chưa kiểm chứng chính thức**, xác nhận ở
  checkout. Không nên cam kết 12 tháng cho node đầu tiên khi chưa có khách.
  Nguồn thứ cấp: https://vpsprovider.io/ovh-alternative

### VPS thay thế (test rẻ, không phải node chính)
VPS-1..4 (giá "from", kỳ hạn dài nhất): 4 GB/US$4.54, 8 GB/US$8.50,
12 GB/US$12.32, 24 GB/US$23.37; có ở SGP/SYD/YNM nhưng quota APAC chỉ
0.5/1/1/3 TB rồi bóp xuống **10 Mbps** — quá thấp cho node game bán thật,
chỉ hợp test panel/agent.
Nguồn: https://servernewshub.com/ovhcloud-vps-2027-range-december-2026/
(đọc từ trang VPS OVH 2026-12-09), đối chiếu https://xcloud.host/best-singapore-vps-hosting/

### Latency Singapore → Việt Nam & Anti-DDoS Game
- SGP là datacenter OVH gần VN nhất (SYD/YNM xa hơn hẳn). Ping thực tế
  VN→SGP thường ~30–50 ms tùy ISP/đường truyền — **ước lượng, chưa đo**;
  đo bằng looking glass/ping khi có node thật trước khi hứa SLA.
- Game DDoS Protection: firewall lớp 7 theo giao thức game, always-on,
  hai chiều, cấu hình theo từng IP + port/game; có profile Minecraft
  Java (query)/Bedrock, Rust, CS2, FiveM, ARK… Rise-Game/SYS-GAME thuộc
  dòng game nên được hưởng lớp này (xác nhận lại trên console khi có máy).
  Nguồn: https://docs.ovhcloud.com/en/guides/bare-metal-cloud/dedicated-servers/firewall-game-ddos
  và https://www.ovhcloud.com/en/security/game-ddos-protection/

### OVH API (v1)
- Auth: Application Key + Application Secret + Consumer Key; mỗi request
  ký `X-Ovh-Signature = $1$ + SHA1(AS+CK+METHOD+URL+BODY+TIMESTAMP)`,
  kèm `X-Ovh-Application/Consumer/Timestamp`. Endpoint theo vùng tài khoản
  (eu.api.ovh.com/1.0, ca.api.ovh.com/1.0, api.us.ovhcloud.com/1.0).
  Nguồn: https://docs.ovhcloud.com/en/guides/manage-and-operate/api/api-right-delegation
- Đặt hàng: `POST /order/cart` → `POST /order/cart/{id}/assign` →
  `POST /order/cart/{id}/eco` (planCode từ `GET /order/catalog/public/eco`)
  → cấu hình datacenter → `GET/POST /order/cart/{id}/checkout` →
  `GET /me/order/{id}`.
- Dedicated: `GET /dedicated/server[/{serviceName}]`,
  `POST .../reinstall` (cài OS), `POST .../reboot`, `GET .../task/{id}`,
  IP qua `GET /ip?routedTo.serviceName=...`. Không có start/stop kiểu VM —
  máy vật lý chỉ reboot/rescue/reinstall.
- planCode thật ở subsidiary SG **đã kiểm chứng 2026-12-28** từ
  catalog public (mục Stock watch dưới): KS-GAME `24skgame012-sgp`,
  RISE-GAME-1 `24risegame012-sgp`. Đặt hàng vẫn bắt map qua
  `MICAHOST_OVH_PLAN_CODES` (kiểm lại lúc đặt, planCode có thể đổi
  theo thế hệ) và chặn khi chưa map.

### Stock watch Singapore (kiểm chứng thật 2026-12-28)

API công khai, **không cần credential** (đã gọi thật, không đặt hàng):

- Tồn kho: `GET https://ca.api.ovh.com/v1/dedicated/server/datacenter/availabilities?planCode=<code>`
  → mảng variant (RAM/storage) với `datacenters[].availability`
  (`unavailable`/`1H-low`/`1H-high`/`24H`/`72H`/`unknown`/coming-soon).
- Giá: `GET https://ca.api.ovh.com/v1/order/catalog/public/eco?ovhSubsidiary=SG`
  (host EU từ chối subsidiary SG; host CA phục vụ APAC). Payload
  ~12 MB nên code chỉ cache giá trích xuất 24 giờ.
- Kết quả 2026-12-28 ~20:25 JST: **KS-GAME `24skgame012-sgp`**
  (i7-7700K, 32/64GB, S$42.99/tháng + S$42.99 setup chưa thuế) và
  **RISE-GAME-1 `24risegame012-sgp`** (Ryzen 5 5600X, 32/64GB,
  S$96.24 + S$96.24 chưa thuế) đều có trong catalog SG với
  datacenter `sgp` nhưng availability **`unavailable`** cả hai variant
  — có niêm yết ≠ có stock. SYS-GAME-1/2 không có variant `-sgp`
  trong catalog SG (chỉ fra/gra/lon/sbg/waw/bhs).
- Code: `server/ovh/stock-watch.ts` — Admin → Checklist ra mắt hiện
  trạng thái orderable/coming-soon/hết stock/chưa kiểm được + giá/
  setup + thời điểm kiểm; cache tồn kho 10 phút (persist
  `shop_settings.ovh_stock_watch_v1`), lỗi fetch = `unknown`
  fail-closed (không bịa stock), không tự order. Tắt bằng
  `MICAHOST_OVH_STOCK_WATCH=0`; planCode override qua
  `MICAHOST_OVH_PLAN_CODES` (`ks-game`/`rise-game-1`).
- Chưa có stock thì không quảng cáo ping Singapore như đã có sẵn;
  copy công khai ghi có điều kiện theo gói (sửa 2026-12-28).

## 2. Kiến trúc trong Micahost

- `server/ovh/catalog.ts` — danh mục gói + cờ `verified`; số chưa kiểm
  chứng không được dùng để hứa với khách.
- `server/ovh/pricing.ts` — chi phí nguồn USD→VND + phân bổ phí cài đặt,
  capacity theo RAM (trừ dự phòng host, oversell tùy chọn), giá gợi ý theo
  tier 2/4/6/8 GB với margin + occupancy admin chỉnh. Ví dụ mặc định
  (26.500 ₫/USD, margin 60%, lấp đầy 70%, phân bổ 12 tháng): Rise-Game-1
  tốn ~2.067.000 ₫/tháng, chứa 7 server 4 GB (hoặc 14 server 2 GB),
  giá gợi ý 4 GB ≈ 675.000 ₫/tháng. Giá gợi ý chỉ ở admin — shop khách
  không đổi tới khi admin tự xuất bản.
- `server/ovh/client.ts` — `OvhClient` interface, `MockOvhClient` cho
  test/dev, `HttpOvhClient` ký request thật. Chỉ bật khi
  `MICAHOST_ENABLE_INFRA=1` + đủ `MICAHOST_OVH_APP_KEY/APP_SECRET/CONSUMER_KEY`;
  checkout còn cần `MICAHOST_OVH_ALLOW_ORDER=1` (mặc định khóa cứng).
- `server/ovh/provisioning.ts` — state machine lưu DB (`ovh_provisioning`),
  resumable: chọn gói → cart → checkout → chờ giao → cài OS → bootstrap
  Mica Agent (sinh token/node + script cài Docker/agent/systemd) → đăng ký
  `infra_nodes` driver `mica-agent` → health check → ready. Lỗi giữ
  `failedFrom` để retry đúng bước; cart/order dùng idempotency key cố định
  nên resume không tạo đơn trùng.
- Admin: `/admin/ovh-source/` (chỉ hiện khi `MICAHOST_ENABLE_INFRA=1`) —
  bảng gói, máy tính margin, danh sách provisioning; chưa có key thật thì
  chạy mock và ghi rõ "mock, không tiêu tiền".
- `server/providers/` — interface provider chung (`InfraProvider`:
  quote/cart/checkout/reconcile/delivery/install/reboot/start/stop/IP/
  health/terminate + capability flags). OVH là implementation đầu tiên
  (bọc client đã có guard), `MockProvider` cho test/demo,
  `ManualProvider` cho node admin tự cấp; provider tương lai cắm cùng
  contract, contract test chạy chung cho mọi implementation. Máy vật lý
  OVH không có start/stop và chưa có đường hủy qua API đã kiểm chứng:
  capability khai `false`, terminate trả hướng dẫn hủy trên console +
  cảnh báo hóa đơn vẫn chạy — không giả vờ đã hủy.
- Provisioning chạy trên provider, ghi `provider_id`, `order_ref`,
  quote snapshot (giá tháng + phí cài đặt lúc tạo) và thao tác gần nhất.
  `provisioningGuidance()` phân loại rủi ro hóa đơn
  none/possible/active/mock để UI cảnh báo trước khi bỏ bản ghi; hủy
  sau khi đã có đơn (hoặc checkout mơ hồ) bắt admin xác nhận đã xử lý
  hóa đơn ở nhà cung cấp. Bật node bị gate: không mock + endpoint HTTPS
  hostname thật + health agent xanh. Thao tác node (health/IP/reboot/
  start/stop/reinstall/terminate) xác nhận theo mức nguy hiểm
  (đọc: tự do; nguồn: checkbox; phá hủy: gõ tên node) và ghi audit;
  reinstall tự tắt node tới khi bootstrap lại.
- Xoay token agent không downtime (`server/agent-rotation.ts` + agent
  0.5): begin sinh token mới (hiện một lần, lưu mã hóa) → admin cài
  `MICA_AGENT_TOKEN_NEXT` + restart agent (agent nhận cả hai token) →
  confirm bằng health probe rồi panel mới đổi token, token cũ vào
  grace 24h cho wake callback (node vẫn ký bằng token chính cũ) →
  admin promote NEXT thành `MICA_AGENT_TOKEN`, xóa token cũ, complete.
  Confirm thất bại thì không đổi gì.
- Version skew (`server/agent-version.ts`): agent báo version +
  protocol + features trên `/v1/health`; panel phân loại
  ok/outdated/unsupported/newer. Dưới sàn hỗ trợ (0.4) thì health node
  degraded và đẩy cấu hình wake/egress bị từ chối kèm lý do rõ ràng
  thay vì lỗi mờ trên node.
- Module cũ `server/ovhcloud.ts` (đồng bộ giá VPS) giữ nguyên, không liên
  quan luồng dedicated này.

## 3. Runbook mua node đầu tiên (khi chủ shop phê duyệt)

1. Tạo tài khoản OVHcloud (subsidiary Singapore/Asia), xác minh danh tính,
   thêm phương thức thanh toán. **Bước này do chủ shop làm.**
2. Tạo API application (createApp) lấy App Key/Secret; tạo Consumer Key
   với quyền tối thiểu: `GET /me`, `POST /order/cart*`, `GET /me/order/*`,
   `GET/POST /dedicated/server*`, `GET /ip*`.
3. Kiểm lại planCode + stock: catalog public SG ở host CA
   (`https://ca.api.ovh.com/v1/order/catalog/public/eco?ovhSubsidiary=SG`)
   và stock watch Admin → Checklist ra mắt; điền
   `MICAHOST_OVH_PLAN_CODES={"ks-game":"24skgame012-sgp","rise-game-1":"24risegame012-sgp"}`
   (giá trị kiểm chứng 2026-12-28, xác nhận lại lúc đặt).
4. Đặt env: `MICAHOST_ENABLE_INFRA=1`, `MICAHOST_OVH_APP_KEY/APP_SECRET/CONSUMER_KEY`,
   `MICAHOST_OVH_SUBSIDIARY=SG`. Kiểm tra tồn kho SGP + giá cuối ở
   configurator (gồm thuế) trước khi bật `MICAHOST_OVH_ALLOW_ORDER=1`.
5. Admin → Nguồn OVHcloud → provider OVHcloud, tạo provisioning
   Rise-Game-1 @ SGP (chỉ full admin). Kiểm tra dòng báo giá snapshot
   (US$72/tháng + US$72 cài đặt, chưa thuế) khớp configurator. Hệ thống
   chạy cart → checkout → chờ giao → cài OS; lỗi ở bước nào bản ghi giữ
   đúng bước đó để retry, checkout mất phản hồi thì đối soát đơn cũ,
   không tự đặt lại. Đừng bỏ bản ghi sau khi đã có đơn: máy đang tính
   phí, hủy phải hủy trên OVH console + tắt auto-renew.
6. Khi tới `bootstrapping_agent`/`health_check`: bấm "Xem script
   bootstrap" (chứa token node, chỉ hiện một lần), chạy qua SSH trên
   máy, đặt Caddy HTTPS 443 → `127.0.0.1:9710` với hostname thật, sửa
   endpoint node trong Admin → Hạ tầng thành `https://<hostname>`,
   rồi "Chạy tiếp" để health check xanh → node `ready` (vẫn tắt).
7. Bấm "Bật node nhận khách" (gate: HTTPS hostname + health xanh),
   xuất bản gói game trong Admin → Gói dịch vụ với giá đã chốt, mở bán
   thử cho nhóm nhỏ, theo dõi quota traffic APAC + ping VN→SGP thực tế.
8. Tắt lại `MICAHOST_OVH_ALLOW_ORDER` ngay sau khi đặt xong; chỉ bật
   lại khi chủ shop phê duyệt đơn tiếp theo.

## 4. Quyết định còn mở

- Region: khuyến nghị **Singapore (SGP)** — gần VN nhất, Rise-Game có bán.
- Node đầu: khuyến nghị **Rise-Game-1 trả tháng** (US$72 + US$72 cài đặt)
  thay vì cam kết 12 tháng; SYS-GAME-1 rẻ hơn nhưng chưa xác nhận có ở SGP.
- Margin: mặc định 60% trên chi phí tại lấp đầy 70% — cần chủ shop chốt
  theo giá thị trường VN trước khi xuất bản gói.
