# Tự ngủ + trả theo giờ chơi (roadmap #2)

> Vòng 1 dưới đây là ghi chép prototype gốc và đã bị vòng 2/3 ở cuối
> file thay thế ở các điểm: phí đĩa khi ngủ, loại gói trả-theo-giờ
> riêng, tính theo phút và wake-on-join proxy đều **đã có**. Giá/trần
> hiện hành: `docs/pricing.md`.

Trạng thái: chạy thật trong panel game (Docker core). Bật/tắt theo
từng server, mặc định tắt. Code: `server/shop/sleep.ts`, UI card trong
GameServerPanel (tab Console + Cài đặt), API `sleep` / `sleep-toggle` /
`sleep-wake` / `sleep-now` trong panel API, scheduler 60s trong API process.

## Định vị so với đối thủ (nghiên cứu 2026-12-25)

Tính tiền theo giờ không còn là điểm độc nhất ở VN: KingHost đã có tính
theo phút (từ 17/12/2026), tắt máy chỉ tính đĩa, có trần chi tiêu; Pixalab
tính theo giờ. Điểm khác biệt Micahost hướng tới:

1. **Tự ngủ thật + đánh thức khi vào game (wake-on-join)** — đối thủ tính
   tiền theo thời gian bật, khách vẫn phải tự tắt/bật. Micahost tự ngủ khi
   hết người và (giai đoạn sau) tự thức khi bạn bè vào server.
2. **Trần chi tiêu mặc định bằng giá gói tháng** — trả theo giờ chơi không
   bao giờ đắt hơn gói tháng trong 30 ngày trượt. Đây là lời hứa cố định
   giá cho học sinh sợ cháy ví, thay cho gói buổi cố định ở mức tối thiểu.
3. **Lịch sử tính tiền chi tiết** — mỗi block 15 phút là một dòng ledger
   (`service_usage_ledger`) + giao dịch ví, xem được trong lịch sử ví.

## Mô hình trạng thái

Trạng thái ngủ tách khỏi `services.status` (vẫn `active` khi ngủ) nên logic
hết hạn/tạm ngưng không đổi:

```
awake -> idle_warning -> stopping -> sleeping -> waking -> awake
```

- `idle_warning`: 5 phút cuối trước khi ngủ (hoặc 1/3 thời gian chờ nếu
  chờ ngắn), panel hiện đếm ngược, gửi `say` cảnh báo trong game một lần.
- `stopping`/`waking` là claim chống chạy trùng (tick + bấm tay); claim
  treo quá 5 phút (process crash) được tick khôi phục.
- Dịch vụ `suspended`/`expired`/`terminated`: tick ép ngủ + dừng container,
  không bao giờ đánh thức được từ panel hay wake-on-join. Hết hạn dừng máy
  ngay cả trong thời gian gia hạn chờ (grace) — trả theo giờ thì chỉ chạy
  khi còn hạn.
- Bấm Start/Stop thường trong panel vẫn đồng bộ được: tick nhận diện
  container chạy/dừng ngoài luồng ngủ và tính tiền tương ứng.

## Phát hiện trống người (theo độ tin cậy)

1. **Minecraft query (GameSpy4 UDP)** khi biết host/port và egg bật query —
   số người chính xác.
2. **Log console** join/leave (Docker logs kèm timestamp; neo mẫu
   `]: <tên> joined the game` để chat chứa cụm từ đó không bị đếm nhầm).
3. **Delta byte mạng** từ inspect/stats, chỉ khi chưa biết số người
   (ping server-list cũng tạo traffic nên không bao giờ ghi đè số 0 đã biết).

CPU không dùng làm tín hiệu: server Minecraft trống vẫn ăn CPU tick chunk.
Ngưỡng chờ mặc định 15 phút (đúng roadmap), chỉnh 5–120 phút theo server.
Đồng hồ trống bắt đầu lại từ lúc đánh thức để chủ server có trọn thời gian
chờ để vào game.

## Tính tiền

- Đơn vị: **block 15 phút đã bắt đầu**, VND nguyên, trừ ví. Block hoàn
  thành được tick trừ; block dở cuối buổi trừ khi ngủ/tắt. Tối thiểu 1
  block mỗi lần thức (chống bật/tắt lạm dụng như roadmap yêu cầu).
- Đơn giá giờ theo thang RAM đã duyệt 2026-12-26 (`docs/pricing.md`):
  4GB → **360 ₫/giờ → 90 ₫/block**, 8GB 680 ₫/giờ, 16GB 1.240 ₫/giờ.
  Có cột override `hourly_price_vnd` + override theo sản phẩm cho admin
  chỉnh.
- **Chống trừ trùng**: mỗi block có khóa duy nhất
  `sleep:<service>:<awakeSince>:<blockIndex>`; trừ ví + dòng ledger + con
  trỏ `charged_blocks` commit cùng transaction. Restart tính lại block đến
  hạn từ timestamp đã lưu, không trừ lại.
- **Giới hạn truy thu**: tick chỉ trừ tối đa 96 block (24 giờ) mỗi lần;
  phần backlog do hệ thống gián đoạn được miễn, tránh hóa đơn sốc.
- **Ví không bao giờ âm**: block không đủ tiền được ghi ledger 0 ₫ (miễn),
  server ngủ, đánh thức cần ví đủ tối thiểu 1 block (trừ khi đã chạm
  trần mặc định — giờ chơi đang miễn phí). Cảnh báo ví sắp hết qua
  email một lần mỗi buổi.
- **Trần 30 ngày lăn** (giờ chơi + phí đĩa): mặc định theo RAM
  (4GB = 95.000 ₫). Chạm trần mặc định → ngừng tính tiền, **chơi tiếp
  miễn phí** tới khi cửa sổ trượt qua. Trần khách tự đặt trong panel
  (50k/100k/200k) là ngân sách cứng: chạm trần → ngủ + email, không
  đánh thức được tới khi nâng trần. "Không giới hạn" bỏ trần mặc định.

### Lệch so với đối thủ / việc để sau

- KingHost tính theo **phút**. Ví VND nguyên không chia hết cho đơn giá
  phút (100 ₫/giờ = 1,67 ₫/phút) nên prototype dùng block 15 phút. Hướng
  nâng cấp: tích lũy giây thức chính xác, quyết toán theo giờ vào ví, giữ
  ledger chi tiết theo phút — cần cột số dư lẻ hoặc quyết toán cuối buổi.
- **Gói buổi giá cố định** thuộc prototype #1 (thuê theo buổi + chia tiền);
  trần mặc định bằng giá tháng là phiên bản tối thiểu của lời hứa đó.
- **Cảnh báo trùng tiền**: dịch vụ đang trả tháng mà bật tự ngủ sẽ bị trừ
  thêm theo giờ. Sản xuất thật cần loại gói riêng "trả theo giờ" (không thu
  tháng, chỉ giữ phí đĩa khi ngủ như KingHost) hoặc hoàn phần tháng còn lại
  khi chuyển đổi. Prototype để chủ server tự bật/tắt và ghi rõ trong panel.

## Wake-on-join (hook vòng 1; proxy đã làm ở vòng 2/3)

`requestWakeOnJoin(serviceId, source)` trong `sleep.ts` là hook nội bộ cho
proxy kiểu lazymc + trang start công khai:

- Proxy giữ kết nối login Minecraft tối đa ~25 giây, gọi hook, rồi chuyển
  tiếp vào container khi đã thức. `sleepingMotd()` cho MOTD "đang ngủ, vào
  game để đánh thức" trong server list.
- Hook dùng chung mọi guard với nút Đánh thức: suspended/hết hạn/ví rỗng/
  chạm trần đều không thức. Caller phải xác thực trước (link start ký theo
  service cho trang công khai; proxy chạy trên node với token agent).
- Vòng 1 chưa làm proxy/trang start/ký link; vòng 2/3 dưới đây đã làm
  cả ba (vẫn cần kiểm chứng đầu-cuối với client thật trên node thật).

## Vận hành: rủi ro Oracle thu hồi máy trống

Node Oracle Always Free có thể bị thu hồi nếu bị coi là idle (CPU/mạng thấp
kéo dài). Nếu mọi server khách cùng ngủ, node trông như không dùng — đúng
lúc mô hình tự ngủ phát huy tác dụng chứa nhiều khách. Cần tính vào vận
hành: giữ một ít tải nền hợp lệ trên node (agent heartbeat, tác vụ bảo trì,
một server cộng đồng luôn thức), theo dõi tiêu chí idle của Oracle, và đừng
để toàn bộ node ngủ dài hạn không hoạt động. Đây là cân nhắc vận hành, không
phải lý do giữ server khách chạy không người.

## Giới hạn prototype

- Chỉ Docker core (game server); VPS Proxmox/web hosting chưa áp dụng.
- Query cần egg bật `enable-query`; chưa có thì dựa log + mạng.
- Scheduler chạy trong API process (như shop scheduler); panel actions chạy
  ở Astro process, dùng chung SQLite WAL.
- (Prototype vòng 1 chưa có phí đĩa/gói trả-theo-giờ riêng; cả hai đã có ở vòng 2 dưới đây.)

---

# Vòng 2 (2026-12-26): gói trả theo giờ chơi, wake-on-join proxy, tính theo phút

## Loại gói riêng "trả theo giờ chơi" (không trùng tiền tháng)

Mỗi dịch vụ thuộc một trong hai loại (`service_sleep_settings.billing_type`):

- **`monthly`** — gói tháng cổ điển. Bật tự ngủ vẫn cộng thêm tiền giờ chơi
  như prototype; panel hiện **cảnh báo trùng tiền** rõ ràng kèm nút chuyển đổi.
- **`pay_by_play`** — không phí tháng, không hóa đơn gia hạn, không tạm ngưng
  vì hết hạn tháng (scheduler gia hạn/tạm ngưng bỏ qua hẳn). Chỉ trả:
  1. **Giờ chơi** khi server thức (block 15 phút hoặc từng phút, xem dưới).
  2. **Phí đĩa khi ngủ**: mặc định 1.000 ₫ nền + 1.000 ₫/GB-tháng
     (4GB → 5.000 ₫/tháng → 167 ₫/ngày), **miễn khi thức ≥30h trong
     30 ngày lăn**. Admin chỉnh được theo gói. Tính theo ngày đã bắt đầu,
     ngày lẻ cuối ≤ 1 giờ được miễn (ngủ ngắn không mất phí đĩa); mỗi ngày
     là một dòng ledger `kind='disk'` + giao dịch ví gộp. Ví không đủ thì
     phí ngày đó được miễn (ledger 0 ₫) + email cảnh báo, dữ liệu không bị
     xóa; dịch vụ bị tạm ngưng (suspended) không tích phí đĩa và không
     đánh thức được.

**Chuyển đổi** (`convertToPayByPlay`, nút trong panel): hoàn vào ví phần
**đã trả thật** cho thời gian chưa dùng (không hoàn theo giá niêm yết:
gói giảm kỳ hạn/coupon chỉ hoàn phần đã trả của thời gian còn lại;
hóa đơn đã hoàn hoặc admin cấp miễn phí không hoàn; trần tổng đã trả
và 12× giá tháng), hủy hóa đơn gia hạn chưa thanh toán, bật tự ngủ
luôn. Chuyển hai lần bị chặn (không hoàn trùng). Gói trả theo giờ chơi không
tắt tự ngủ được trong panel (tránh thành server miễn phí); quay lại gói tháng
là thao tác hỗ trợ thủ công. Trần chi tiêu 30 ngày mặc định bằng giá
tháng tham chiếu và áp cho **tổng giờ chơi + phí đĩa** (chạm trần
mặc định thì ngừng tính cả hai, chơi tiếp; xem `docs/pricing.md`).

**Cờ theo sản phẩm**: admin đặt trong form gói game (provision_config):
`billingType: 'pay_by_play'`, `diskFeeMonthlyVnd`, `hourlyPriceVnd`,
`meteringMinutes`. Card gói trên web hiện giá/giờ chơi + phí đĩa + trần thay
vì giá/tháng. Khách mua gói này vẫn thanh toán kỳ đầu như thường; khi bật tự
ngủ lần đầu hệ thống tự chuyển đổi và hoàn phần còn lại vào ví (số tiền đầu
kỳ thành số dư chơi — tiền trả ở checkout là đặt cọc vào ví, trừ dần
theo giờ chơi/phí đĩa, không phải phí tháng).

## Wake-on-join proxy + link đánh thức + Discord

`server/shop/wake-proxy.ts` — proxy TCP Minecraft (Java edition) kiểu lazymc,
định tuyến theo hostname trong handshake:

- **Ping server-list khi ngủ**: proxy tự trả MOTD "đang ngủ, vào game để
  đánh thức", 0 người chơi; container không khởi động, ping không tính tiền.
- **Login khi ngủ**: giữ kết nối tối đa ~25 giây, gọi `requestWakeOnJoin`
  (dùng chung mọi guard: suspended/hết hạn gói tháng/ví rỗng/chạm trần đều
  không thức), container nhận TCP được thì phát lại bytes handshake+login đã
  đệm rồi splice hai chiều — người chơi vào thẳng không cần kết nối lại.
- **Bị từ chối**: gửi gói login-disconnect kèm lý do tiếng Việt.
- Bật bằng `MICAHOST_WAKE_PROXY_PORT` (mặc định tắt; production nên chạy
  trên node cạnh Mica Agent). Ở mode `panel`, proxy chạy bằng unit riêng
  `micahost-wake-proxy`; process API chỉ nhúng proxy khi đặt rõ
  `MICAHOST_WAKE_PROXY_EMBEDDED=1` (khi đó phải tắt unit riêng — hai
  process tranh một cổng, bên thua sẽ exit lỗi thay vì im lặng). Resolver mặc định map `services.hostname` →
  cổng host của container Docker. Giới hạn: Bedrock (UDP) chưa hỗ trợ;
  cổng backend khi container đang dừng lấy từ inspect, không có thì mặc
  định 25565 — cần node thật + client Minecraft thật để kiểm chứng đầu-cuối
  (đặc biệt modpack/Forge handshake và thời gian khởi động > 25 giây).

**Link đánh thức công khai** `/wake/<token>`: token ký HMAC-SHA256
(`v1.<serviceId>.<exp>.<sig>`, hạn 30 ngày, secret
`MICAHOST_WAKE_LINK_SECRET` ≥ 32 ký tự; không có secret thì tính năng tắt,
fail-closed). Panel hiện link để sao chép gửi bạn bè; trang công khai chỉ
hiện tên server + nút đánh thức, không lộ số dư/tài khoản; API có rate-limit
10 lần/phút/token và vẫn qua mọi guard tiền bạc.

**Discord webhook**: `MICAHOST_DISCORD_WAKE_WEBHOOK_URL` (chỉ chấp nhận
https discord.com/api/webhooks/…) — gửi thông báo khi server thức qua
wake-on-join (proxy hoặc link công khai). Không cấu hình thì không gửi gì.

## Tính tiền theo phút

Đơn vị tính tiền chọn theo server: **15 phút/block (mặc định)** hoặc
**1 phút**. Đơn giá phút = làm tròn lên `đơn giá giờ / 60` theo VNĐ nguyên
(100 ₫/giờ → 2 ₫/phút, panel ghi rõ "120 ₫/giờ thực tế" để không giấu
chênh lệch). Tối thiểu mỗi lần thức vẫn là 15 phút. Ledger vẫn chi tiết từng
đơn vị (từng phút là một dòng), giao dịch ví gộp theo đợt trừ để lịch sử ví
không bị spam. Đổi đơn vị giữa buổi: buổi hiện tại quyết toán theo đơn vị cũ
rồi bắt đầu buổi mới theo đơn vị mới.

---

# Vòng 3 (2026-12-26): wake proxy trên node cạnh Mica Agent

Trước vòng này wake proxy phải chạy trên panel host vì nó đọc DB panel để
route hostname + chạy guard tiền bạc — traffic Minecraft hairpin qua panel
(Oracle free tier băng thông thấp là điểm nghẽn). Vòng 3 chuyển proxy
xuống node, panel vẫn là **authority duy nhất** quyết định đánh thức:

```
Người chơi ──TCP 25565 (SRV hostname)──> Wake proxy trong Mica Agent (node)
                                            │  ping: trả MOTD ngủ tại chỗ
                                            │  login khi ngủ: giữ kết nối ≤25s
                                            ▼
                              POST /api/agent/wake (ký HMAC, xem dưới)
                                            │
Panel: requestWakeOnJoin (mọi guard ví/trần/hết hạn/suspend) ──> power start qua agent
                                            │
Agent poll cổng backend (127.0.0.1:<published>) ──> replay bytes + splice
```

## Chọn mode (`MICAHOST_WAKE_MODE`)

| Mode | Proxy chạy ở | Ghi chú |
|---|---|---|
| `node` | Trên từng node game, trong Mica Agent (`agent/wake-proxy.ts`) | Khuyến nghị. Node phải opt-in `MICA_AGENT_WAKE_PROXY=1`, mở firewall cổng nghe, SRV hostname trỏ về node |
| `panel` | Panel host (`server/shop/wake-proxy.ts`, unit `micahost-wake-proxy`) | Fallback cũ; cần `MICAHOST_WAKE_PROXY_PORT`; traffic qua panel |
| `off` | Không proxy | Chỉ nút Đánh thức trong panel + link `/wake/<token>` |
| (không đặt) | `panel` nếu có `MICAHOST_WAKE_PROXY_PORT`, ngược lại `off` | Tương thích ngược |

Chỉ một mode chạy tại một thời điểm. Đổi mode = đổi env + restart API
(panel) / agent (node) + đổi DNS SRV; không đổi dữ liệu. Panel cưỡng chế
mode ở cả callback lẫn config push: mode `off`/`panel` thì callback ký
hợp lệ cũng bị từ chối 409 và panel không đẩy snapshot nữa, nên config
cũ còn lưu trên node không tự duy trì được (agent vẫn phục vụ MOTD/kick
từ config cũ cho tới khi restart hoặc đổi DNS).

## Đồng bộ config panel → agent

- Panel đẩy **snapshot đầy đủ** mỗi 60 giây và ngay sau mỗi lần agent xin
  đánh thức: `POST /v1/wake/config` (bearer token từng node như mọi API
  agent). Snapshot gồm: `version` đơn điệu tăng (push cũ bị agent từ
  chối), `nodeId`, `panelCallbackUrl` (`<MICAHOST_ORIGIN>/api/agent/wake`),
  `listenPort` (mặc định 25565, `MICAHOST_WAKE_NODE_PORT`), và danh sách
  service tự ngủ trên node đó: hostname, MOTD, trạng thái
  (`awake`/`sleeping`/`unavailable`), cổng backend đã publish.
- Chỉ service bật tự ngủ + có hostname + có container mới được route.
  Trùng hostname trên cùng node → **cả hai bị loại** (không đoán tenant,
  M13), log cảnh báo để admin sửa. Service suspended/hết hạn tháng đẩy
  dạng `unavailable` (agent kick, **không bao giờ splice** kể cả khi
  container còn chạy — guard phía panel là chuẩn); terminated không đẩy.
  Hostname/id không hợp lệ hoặc service thứ 513 trở đi bị loại từng cái
  kèm log cảnh báo, không làm đóng băng snapshot của cả node.
- Agent validate snapshot chặt (≤512 service, backend chỉ loopback/RFC1918
  — không thành open TCP relay, callback URL https hoặc http loopback,
  MOTD/hostname có cap): lỗi cấp snapshot (version/node/callback) giữ
  config cũ; lỗi từng service chỉ loại service đó và báo `rejected` về
  panel. Listener bind lỗi được thử lại ở mỗi lần push và báo
  `ok: false` để panel log cảnh báo thay vì tưởng đồng bộ thành công. Config được
  lưu bền trên node (`.wake-config.json`, không chứa secret) để MOTD +
  kick rõ ràng vẫn hoạt động khi agent restart giữa lúc panel down.
- Một listener cho mỗi `listenPort`, multiplex theo hostname trong
  handshake (như mode panel). Service có thể mang `listenPort` riêng
  (listener riêng, vào bằng IP:port không cần hostname) — panel hiện chưa
  cấp cổng riêng, cơ chế sẵn sàng phía agent.
- `GET /v1/wake/status` + trường `wake` trong `/v1/health`: listener,
  số service đang ngủ, tuổi config, thống kê wake/kick/lỗi để panel/admin
  kiểm chứng. Node chưa bật `MICA_AGENT_WAKE_PROXY=1` trả 409 khi nhận
  config (panel log cảnh báo mỗi tick, không crash).

## Callback agent → panel (ký + chống replay + rate limit)

Login vào service đang ngủ: agent **không tự start container**. Nó gọi
`POST /api/agent/wake` với body `{v, nodeId, serviceId, playerIp, hostname}`
và header ký:

- Khóa = `SHA256("mica-wake-callback-v1\0" + token agent của node)`
  (domain-separated, không dùng token trực tiếp); chữ ký
  `HMAC-SHA256(key, "mica-wake-v1\n<timestampMs>\n<nonce>\n<sha256(body)>")`.
- Panel kiểm: cửa sổ timestamp ±120s, HMAC hằng-thời-gian, nonce chưa
  dùng (cache replay theo node, có cap, đầy thì fail-closed), service
  **thuộc đúng node ký** (node A không đánh thức được service node B dù
  ký đúng cho A), token node ≥32 ký tự.
- Rate limit phía panel: 60/phút/node, 20/phút/service, 10/phút/service+IP
  người chơi. Phía agent: login đồng thời vào cùng service gộp thành
  **một** callback (dedupe), kết quả accepted cache 30s / denied cache
  10s để flood login không đập panel.
- Panel chạy `requestWakeOnJoin(serviceId, 'agent_proxy')` — dùng chung
  mọi guard với nút Đánh thức (suspended/hết hạn/ví rỗng/chạm trần đều
  từ chối kèm lý do tiếng Việt, agent gửi lý do đó trong gói kick).
  Đánh thức thành công vẫn bắn Discord webhook như mode panel.

## Fail-closed khi panel không liên lạc được

- **Ping server-list**: vẫn trả MOTD ngủ từ config gần nhất — danh sách
  server trông còn sống, không tính tiền, không đánh thức.
- **Login khi ngủ**: callback lỗi/timeout/401 → kick với thông điệp rõ
  ("chưa liên lạc được với hệ thống Micahost để đánh thức…"), container
  **không** được start. Không có đường nào agent tự ý thức dậy server.
- **Login khi đang thức** (theo config gần nhất): splice thẳng vào
  backend như thường — panel down không cắt người chơi của server đang
  chạy (container độc lập với panel, đúng nguyên tắc vận hành cũ).
- Config cũ (panel down dài): trạng thái có thể lệch thực tế, nhưng mọi
  lần đánh thức vẫn phải qua panel nên guard tiền bạc không bị bypass;
  service đã xóa/suspend thì backend không nhận TCP hoặc panel từ chối.

## Parity hardening với proxy panel (bughunt2/3)

Cùng cap: 512 kết nối đồng thời, 32/IP, 64 login giữ/service, buffer
handshake ≤64KB, buffer login khi giữ ≤64KB, handshake timeout 10s, giữ
login ≤25s, không bao giờ connect cổng đoán (backendPort null = giữ rồi
kick "đang thức dậy"), hostname lạ bị drop, response callback cap 16KB,
config push response cap 64KB. Test: `agent/wake-proxy.test.ts` +
`server/shop/wake-node.test.ts` (gồm e2e mock panel+agent: push config →
MOTD → login → callback ký → wake → replay bytes + splice).

## Giới hạn còn lại

- Cổng game đã publish của container vẫn public khi server thức: vào
  thẳng cổng đó không đánh thức được (container đang dừng) và không
  bypass tính tiền (tính theo thời gian thức), nhưng bỏ qua MOTD/proxy.
  Muốn kín hẳn cần bind backend loopback-only lúc tạo container (đổi
  port binding = recreate) hoặc firewall dải ephemeral chỉ cho phép qua
  proxy — việc để vòng sau, ghi trong checklist verify node.
- Chưa có UI admin chọn mode (env là quyết định vận hành kèm firewall/DNS;
  trạng thái xem qua `/v1/health` của agent + log panel).
- Bedrock UDP vẫn ngoài phạm vi; modpack/Forge handshake + thời gian khởi
  động >25s vẫn cần verify với client thật trên node thật.
