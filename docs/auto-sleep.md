# Tự ngủ + trả theo giờ chơi (prototype, roadmap #2)

Trạng thái: prototype chạy thật trong panel game (Docker core). Bật/tắt theo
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
- Đơn giá giờ suy từ giá tháng: `giá tháng / 720`, làm tròn lên bội 100 ₫,
  tối thiểu 100 ₫/giờ (vd gói 72.000 ₫/tháng → 100 ₫/giờ → 25 ₫/block).
  Có cột override `hourly_price_vnd` cho admin chỉnh sau.
- **Chống trừ trùng**: mỗi block có khóa duy nhất
  `sleep:<service>:<awakeSince>:<blockIndex>`; trừ ví + dòng ledger + con
  trỏ `charged_blocks` commit cùng transaction. Restart tính lại block đến
  hạn từ timestamp đã lưu, không trừ lại.
- **Giới hạn truy thu**: tick chỉ trừ tối đa 96 block (24 giờ) mỗi lần;
  phần backlog do hệ thống gián đoạn được miễn, tránh hóa đơn sốc.
- **Ví không bao giờ âm**: block không đủ tiền được ghi ledger 0 ₫ (miễn),
  server ngủ, đánh thức cần ví đủ tối thiểu 1 block. Cảnh báo ví sắp hết
  qua email một lần mỗi buổi.
- **Trần chi tiêu 30 ngày trượt**: mặc định bằng giá tháng, chỉnh được
  (50k/100k/200k/không giới hạn) trong panel. Chạm trần → ngủ + email,
  không đánh thức được tới khi nâng trần hoặc cửa sổ 30 ngày trượt qua.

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

## Wake-on-join (hook đã có, proxy chưa làm)

`requestWakeOnJoin(serviceId, source)` trong `sleep.ts` là hook nội bộ cho
proxy kiểu lazymc + trang start công khai:

- Proxy giữ kết nối login Minecraft tối đa ~25 giây, gọi hook, rồi chuyển
  tiếp vào container khi đã thức. `sleepingMotd()` cho MOTD "đang ngủ, vào
  game để đánh thức" trong server list.
- Hook dùng chung mọi guard với nút Đánh thức: suspended/hết hạn/ví rỗng/
  chạm trần đều không thức. Caller phải xác thực trước (link start ký theo
  service cho trang công khai; proxy chạy trên node với token agent).
- Chưa làm trong prototype: proxy giữ kết nối, trang start công khai, ký
  link. Lý do: cần chạy trên node thật cạnh Mica Agent và kiểm chứng với
  client Minecraft thật.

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
- Chưa có phí đĩa khi ngủ, chưa có loại gói trả-theo-giờ riêng (xem trên).

---

# Vòng 2 (2026-12-26): gói trả theo giờ chơi, wake-on-join proxy, tính theo phút

## Loại gói riêng "trả theo giờ chơi" (không trùng tiền tháng)

Mỗi dịch vụ thuộc một trong hai loại (`service_sleep_settings.billing_type`):

- **`monthly`** — gói tháng cổ điển. Bật tự ngủ vẫn cộng thêm tiền giờ chơi
  như prototype; panel hiện **cảnh báo trùng tiền** rõ ràng kèm nút chuyển đổi.
- **`pay_by_play`** — không phí tháng, không hóa đơn gia hạn, không tạm ngưng
  vì hết hạn tháng (scheduler gia hạn/tạm ngưng bỏ qua hẳn). Chỉ trả:
  1. **Giờ chơi** khi server thức (block 15 phút hoặc từng phút, xem dưới).
  2. **Phí đĩa khi ngủ**: mặc định 10% giá tháng tham chiếu/tháng, làm tròn
     lên bội 1.000 ₫, tối thiểu 1.000 ₫ (gói 72.000 ₫ → 8.000 ₫/tháng →
     267 ₫/ngày). Admin chỉnh được theo gói. Tính theo ngày đã bắt đầu,
     ngày lẻ cuối ≤ 1 giờ được miễn (ngủ ngắn không mất phí đĩa); mỗi ngày
     là một dòng ledger `kind='disk'` + giao dịch ví gộp. Ví không đủ thì
     phí ngày đó được miễn (ledger 0 ₫) + email cảnh báo, dữ liệu không bị
     xóa; dịch vụ bị tạm ngưng (suspended) không tích phí đĩa và không
     đánh thức được.

**Chuyển đổi** (`convertToPayByPlay`, nút trong panel): hoàn phần phí tháng
chưa dùng vào ví theo ngày (`giá tháng × thời gian còn lại / 30 ngày`, làm
tròn xuống, trần 12 tháng), hủy hóa đơn gia hạn chưa thanh toán, bật tự ngủ
luôn. Chuyển hai lần bị chặn (không hoàn trùng). Gói trả theo giờ chơi không
tắt tự ngủ được trong panel (tránh thành server miễn phí); quay lại gói tháng
là thao tác hỗ trợ thủ công. Trần chi tiêu 30 ngày mặc định vẫn bằng giá
tháng tham chiếu và chỉ áp cho giờ chơi, không áp phí đĩa.

**Cờ theo sản phẩm**: admin đặt trong form gói game (provision_config):
`billingType: 'pay_by_play'`, `diskFeeMonthlyVnd`, `hourlyPriceVnd`,
`meteringMinutes`. Card gói trên web hiện giá/giờ chơi + phí đĩa + trần thay
vì giá/tháng. Khách mua gói này vẫn thanh toán kỳ đầu như thường; khi bật tự
ngủ lần đầu hệ thống tự chuyển đổi và hoàn phần còn lại vào ví (số tiền đầu
kỳ thành số dư chơi). Chưa làm: checkout 0 ₫/nạp ví trực tiếp cho gói này.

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
  trên node cạnh Mica Agent). Resolver mặc định map `services.hostname` →
  cổng host của container Docker. Giới hạn: Bedrock (UDP) chưa hỗ trợ;
  cổng backend khi container đang dừng lấy từ inspect, không có thì mặc
  định 25565 — cần node thật + client Minecraft thật để kiểm chứng đầu-cuối
  (đặc biệt modpack/Forge handshake và thời gian khởi động > 25 giây).

**Link đánh thức công khai** `/wake/<token>`: token ký HMAC-SHA256
(`v1.<serviceId>.<exp>.<sig>`, hạn 30 ngày, secret
`MICAHOST_WAKE_LINK_SECRET` ≥ 16 ký tự; không có secret thì tính năng tắt,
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
