# Code / Bot Hosting — chạy thuê code/tool có giới hạn

Dòng dịch vụ chạy code/tool (bot Discord/Telegram, worker/app Node/Bun/Python,
cron tool) cạnh game hosting. Cùng chuẩn **Mica Egg** (`eggs/*.mica.json`,
`mica.*`, round-trip PTDL_v2) — không format mới. Giới hạn nằm ở resource
preset của egg (Free/Mini/Standard/Plus/Pro) + tag/cờ:

- tag `outbound-only`: bot/cron — **không mở cổng vào**, chỉ kết nối ra.
- tag `inbound-port`: app/worker — mở đúng **1 cổng HTTP có tên** (>1024).
- rule biến `secret`: token/API key, hiển thị `••••••••`, - rule biến `secret`: token/API key, hiển thị `••••••••`, không vào log/backup.

Trường hợp dùng (2026-12-29): khách thuê **chỉ để chạy API** cũng là nhu cầu
chính thức — chọn gói code/worker (`inbound-port`), app nghe cổng HTTP của
egg, không cần website hay bot đi kèm. Copy landing/services đã nêu rõ trường
hợp này; logic cổng HTTP đã có trong egg worker, chưa có gói đóng nhãn riêng
"API-only" (backlog: cân nhắc nhãn/gói riêng khi có khách thật hỏi).

## Egg

| Egg | Runtime | Cổng vào | Token |
|---|---|---|---|
| discord-bot-node / discord-bot-bun / discord-bot-python | Node 22 / Bun 1 / Python 3.12 | Không | `DISCORD_TOKEN` |
| telegram-bot-python / telegram-bot-node | Python 3.12 / Node 22 | Không | `TELEGRAM_TOKEN` |
| bun-bot (generic cũ, đã align tier) | Bun 1 | Không | `BOT_TOKEN` |
| node-worker / bun-worker | Node 22 / Bun 1 | HTTP 3000 | `APP_API_KEY` (tùy chọn) |
| python-worker | Python 3.12 | HTTP 8000 | `APP_API_KEY` (tùy chọn) |
| cron-runner | Bun 1 (template `mica-cron.mjs`) | Không | `TOOL_API_KEY` (tùy chọn) |

Mỗi egg có startup, install script time-box 300s (`timeout`, `--ignore-scripts`
cho npm/bun — round5 bỏ fallback `bun install` chạy lifecycle script), health check (console pattern / HTTP), console color rules, file mẫu
và backup path không chứa `.env`.

## Gói giới hạn (tier)

| | Free | Mini | Standard | Plus | Pro |
|---|---|---|---|---|---|
| Giá/tháng (đã duyệt 2026-12-26) | 0 | 9.000 ₫ | 19.000 ₫ | 39.000 ₫ | 69.000 ₫ |
| Pay-by-run (cron ngủ được) | — | 25 ₫/giờ | 50 ₫/giờ | 100 ₫/giờ | 175 ₫/giờ |
| CPU | 0.1 vCPU | 0.25 vCPU | 0.5 vCPU | 1 vCPU | 2 vCPU |
| RAM (không swap) | 256 MB | 512 MB | 1 GB | 2 GB | 4 GB |
| Disk | 512 MB | 2 GB | 5 GB | 10 GB | 20 GB |
| Pids tối đa | 32 | 64 | 128 | 256 | 512 |
| Egress | 2 Mbps · 10 GB/tháng | 5 Mbps · 50 GB/tháng | 10 Mbps · 100 GB/tháng | 25 Mbps · 300 GB/tháng | 50 Mbps · 600 GB/tháng |
| Restart crash-loop | on-failure ×3 | ×5 | ×5 | ×10 | ×10 |

Sản phẩm draft `code-<egg>-<tier>` được seed tắt (`enabled=0`, template) vào
catalog; admin xuất bản là bán được qua order/provisioning sẵn có
(`panel_type='code'`, kind hosting). Free lấy từ pool ~5% RAM node, một
dịch vụ còn hạn mỗi tài khoản, kỳ hạn 1 tháng (`docs/pricing.md`).

## Điểm thực thi giới hạn (enforcement)

1. **Docker core** (`server/docker.ts` `provisionDockerContainer` +
   `hardening` từ `server/code-hosting.ts#buildCodeContainerLimits`):
   `Memory=MemorySwap`, `NanoCpus`, `PidsLimit`, `CapDrop: ALL`, `CapAdd: []`,
   `Privileged: false`, `no-new-privileges`, `User: 10001:10001`,
   `ReadonlyRootfs` + tmpfs `/tmp` noexec/nosuid/nodev giới hạn,
   ulimit nofile (hard = soft, trần là trần thật) + `core=0` (không dump
   bộ nhớ chứa token vào workspace), `ShmSize` theo ngân sách tmpfs của
   tier, `Init` reaping zombie, `BlkioWeight` thấp hơn game, log
   rotation, `RestartPolicy: on-failure` có trần, label
   `mica.line/tier/egress-*`. Bot/cron: không `ExposedPorts/PortBindings`
   kể cả khi config sản phẩm lỡ để port. Round5: docker-direct kiểm tra
   trần tier (CPU/RAM/disk/pids/nofile/user/cap/ports) **trước** mọi
   lệnh tới daemon — text cpu/ram trong catalog không vượt được gói.
2. **Mica Agent** (`agent/agent.ts` `limits`): cùng bộ giới hạn khi cấp phát
   qua node agent; agent từ chối user khác `10001:10001`, mọi `capAdd`,
   và mọi giá trị vượt trần tier lớn nhất (Pro: 2 vCPU/4GB/20GB/512
   pids/50 Mbps/600 GB, tối đa 1 cổng) kể cả ở endpoint cập nhật
   resources — panel lỗi/bị chiếm cũng không cấp được container
   game-scale dưới giá Free/Mini.
3. **Provisioning** (`server/shop.ts#autoProvisionService`): nhánh `code` lấy
   egg+tier từ provision config, merge env/token khách đã lưu (bảng
   `service_code_env`), áp hardening; CPU/RAM/disk lấy **từ tier**,
   không từ text catalog/slider. Thiếu egg/tier hợp lệ → fail rõ ràng.
4. **Env/token endpoint nội bộ** (`/api/code/[id]/env`, hunt61: giữ +
   harden, không tắt, không phải API công khai): chưa có UI panel nào gọi
   tới và copy khách hàng nói thẳng điều đó. Session cookie + kiểm tra
   Origin của middleware như panel API nội bộ; ghi/xoá chỉ chủ dịch vụ
   hoặc full admin (staff giới hạn chỉ đọc masked với bit 2), rate-limit
   theo tài khoản+dịch vụ, secret write-only (GET trả masked theo cả cờ
   lưu trữ lẫn phân loại egg hiện tại), mã hoá AES-256-GCM khi lưu,
   validate theo rule của egg (integer/in/min/max/required) + chặn key
   nguy hiểm (`LD_*`, `NODE_OPTIONS`...); dịch vụ đã chấm dứt không ghi
   được nữa, đang tạm ngưng vẫn ghi được để xoay token bị lộ. Giá trị
   mới chỉ vào container khi container được **tạo lại/cấp phát lại** —
   restart thường dùng lại env của container cũ, không áp giá trị mới.
   Khách không dán token vào chat/email/ticket; đường hiện tại là tệp
   cấu hình riêng ngoài `data/` qua trình quản lý tệp (không vào bản
   sao lưu, `.env` bị agent loại khỏi archive) cho tới khi có form
   trong panel (backlog freeze).
5. **Panel**: dịch vụ code dùng chung Docker panel với game (console stdin,
   file, power, log) qua `panel_type IN ('game','code')`.

## Chống lạm dụng

- Quy định tiếng Việt ở `/code/#quy-dinh` (`CODE_TOS_RULES_VI`): không đào
  coin, không spam/DDoS/scan/credential stuffing, một cây tiến trình, cổng
  mạng, token, xử lý vi phạm.
- `evaluateSustainedCpu`: CPU trung bình ≥85% trần trong ≥30 phút, hoặc
  ≥75% trong ≥90 phút (round5: đào ở 89% cố định / duty-cycle 80% trước
  đây lọt ngưỡng 90%) → cờ nghi đào coin để admin xem xét, không tự ban.
  `evaluateEgressUsage`: 80% cảnh báo, 100% bóp băng thông xuống 1 Mbps
  tới kỳ sau (khi shaping trên node đang bật) hoặc dừng container
  (fallback) + báo cáo, không tự ban. Trần tốc độ áp cho **cả chiều tải
  vào** (ingress flood) ở sampler panel lẫn shaping node; quota tháng
  vẫn tính chiều gửi (egress đã bán). Counter reset do restart/recreate
  giữa hai lần lấy mẫu bị tính tối thiểu elapsed × tốc độ gói ở cả
  agent (F6) lẫn sampler panel (round5, node docker-direct) — flood rồi
  restart không còn là đường trốn quota. `evaluateCrashLoop`:
  backoff 5s nhân đôi, trần 5 phút; 5 crash/10 phút → giữ dừng + thông
  báo khách.
- `flagCodeAbuse` (`server/shop/abuse.ts`) biến các cờ trên thành abuse
  report (`mining`/`resource_abuse`) trong hàng đợi admin sẵn có kèm audit
  log; admin suspend/mở khóa qua `actOnAbuseReport`. Phát hiện không tự ban.

## Billing

- Thuê tháng: hóa đơn/ví/VietQR như gói thường (order → invoice → provision).
- Auto-sleep/pay-by-use: dùng chung máy auto-sleep + ledger ví của game
  (`server/shop/sleep.ts`); giá giờ/block 15 phút suy từ giá tháng của tier
  (`codeBillingOptions`). Idle của bot = không sự kiện gateway + delta mạng
  không đáng kể (`isCodeIdle`); cron ngủ giữa các lần chạy.
- Session rental: không áp dụng cho dòng này.

## Egress shaping + đếm quota tháng

- **Agent** (`agent/agent.ts` mục egress): đếm byte TX/RX từ Docker stats
  mỗi phút + lúc power/delete + khi panel đọc, cộng dồn vào
  `.egress/<server>.json` trên node (sống qua recreate container, restart
  agent, panel sập; xóa/reinstall không reset được meter). Kỳ tháng neo
  theo ngày kích hoạt dịch vụ (1–28, giờ VN), sang kỳ mới tự reset +
  khôi phục tốc độ. Panel kéo report qua `GET /v1/servers/:id/egress`,
  đẩy throttle/restore qua `POST` cùng đường; sampler panel
  (`server/code-abuse.ts`) merge số liệu agent, lưu mirror vào
  `code_usage_state` và hiển thị usage/quota trong panel code +
  `GET /api/code/[id]/usage` (chủ dịch vụ/admin đọc).
- **Shaping** (cờ `MICA_AGENT_EGRESS_SHAPING=1`, mặc định **tắt**): egress
  container vào host veth dạng ingress nên redirect sang IFB riêng từng
  container rồi HTB + fq_codel (burst 100ms), chiều tải vào shape bằng
  HTB root trên veth; thiếu tc/IFB thì fallback nftables
  `limit rate over … drop` theo IP container (chain TX/RX riêng).
- **Destination guard** (round5, cùng cờ shaping + nft): container code
  bị drop khi kết nối tới dải địa chỉ nội bộ/metadata/link-local/CGNAT/
  multicast (gồm `169.254.0.0/16` — metadata `169.254.169.254`,
  `10/8`, `172.16/12`, `192.168/16`, IPv6 `fc00::/7`, `fe80::/10`...)
  và gửi mail trực tiếp qua cổng 25 (spam; submission 465/587 vẫn
  được). Jump rule nằm ở cả forward **và input** hook nên traffic tới
  chính host/gateway cũng bị chặn/bóp; đường tc cài thêm chain guard
  nft riêng và ghi `shaping.guard` thật/giả trong report. Node
  docker-direct không có nft nên không có guard/shaping — chỉ sampler
  phản ứng của panel; bán code hosting nên ưu tiên node Mica Agent
  bật shaping. Container installer của egg cũng bị shape/guard theo
  tier và byte của nó **tính vào quota tháng** (round5) — xoá
  `.mica-installed` từ trong bot rồi recreate không còn cửa sổ
  install miễn phí.
  Áp lúc tạo/start, gỡ lúc stop/delete, reconcile lúc agent boot + sweep
  60s. Mọi lệnh là argv qua `execFile` (không shell), iface/IP/rate/pid
  đều validate chặt. Thiếu cờ/quyền (`CAP_NET_ADMIN`)/tool → no-op có ghi
  `shaping.reason` (`disabled`, `no-cap-net-admin`, `missing-tc`,
  `nft-only`, `tc-failed:…`) và sampler phản ứng của panel (cảnh báo 80%,
  dừng ở 100%/vượt tốc độ) vẫn là lớp thực thi fallback.
- **Verify trên node OVH thật trước khi bật cờ**: (1) kernel có module
  `ifb` + `sch_htb`/`sch_ingress`/`act_mirred` (hoặc nftables), agent chạy
  root/CAP_NET_ADMIN, có `iproute2` + `util-linux` (nsenter); (2) tạo bot
  test, kiểm tra `tc qdisc/class show dev mifb…`, đo tốc độ thật
  (iperf/curl) khớp trần gói và mức bóp 1 Mbps; (3) restart container +
  agent + reboot node → shaping tự áp lại, meter không reset; (4) lưu
  lượng IPv6 (hiện chỉ shape eth0/IPv4 — bridge riêng từng server, kiểm
  tra Docker có cấp IPv6 không) và traffic container↔host/gateway có bị
  tính/bóp ngoài ý muốn không; (5) nhiều container cùng lúc không tranh
  IFB/chain, xóa container dọn sạch qdisc/chain; (6) round5: từ trong
  bot thử `curl 169.254.169.254`, ping gateway/LAN, gửi SMTP cổng 25
  (phải bị drop), tải file lớn chiều vào (phải bị bóp theo gói), và
  kiểm tra byte installer xuất hiện trong usage kỳ.

## Cần node/agent thật để thực thi (chưa có trong panel)
- **Lấy mẫu CPU định kỳ** cho `evaluateSustainedCpu` và **đếm crash** cho
  `evaluateCrashLoop`: cần scheduler/agent feed số liệu; hàm + đường abuse
  report đã sẵn.
- **Wake trước lịch cron** khi auto-sleep bật: scheduler phải start container
  trước phút cron kế tiếp, nếu không job bị trễ tới lần wake sau.
- Workspace bind mount phải thuộc uid 10001 trên node để rootfs chỉ đọc +
  user thường ghi được thư mục dịch vụ (agent chown khi tạo).
- Disk quota vẫn phụ thuộc storage driver (overlay2+xfs pquota...) như game.
