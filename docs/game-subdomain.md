# Subdomain game miễn phí + SRV

Mỗi dịch vụ game nhận **một** địa chỉ đẹp `<name>.<base>` (vd
`survival-smp.play.micahost.vn`) thay cho IP:cổng khó nhớ. Code:
`server/shop/subdomain.ts` (claim/rename/release/reconcile),
`server/shop/dns-provider.ts` (adapter Cloudflare + mock), UI card trong
GameServerPanel (tab Console + Cài đặt), API panel `subdomain` /
`subdomain-check` / `subdomain-claim` / `subdomain-rename` /
`subdomain-release`, scheduler reconcile 60s trong API process.

## Bật tính năng (quản trị cần cung cấp)

Tính năng **tắt hoàn toàn** khi chưa đặt base domain. Để bật cần:

1. **Một domain/namespace riêng** cho địa chỉ game, khuyến nghị subdomain
   dạng `play.<domain-của-bạn>` nằm trong một zone Cloudflare. Base
   domain không được là chính domain shop (`MICAHOST_ORIGIN`/
   `MICAHOST_DOMAIN`) hay domain cha của nó — hệ thống từ chối cấu
   hình đó vì tên khách nhận sẽ đứng cạnh panel/www và reconcile có
   thể ghi đè bản ghi DNS của quản trị. Namespace
   này do hệ thống quản lý toàn bộ: reconcile sở hữu các bản ghi
   A/AAAA/CNAME/SRV tại đúng tên đã nhận dưới base domain (bản ghi có
   comment thủ công khác sẽ bị báo xung đột, không bị ghi đè).
2. **Cloudflare API token** chỉ cần quyền `Zone.DNS Edit` trên đúng zone
   đó + **Zone ID** của zone.

```sh
MICAHOST_GAME_DOMAIN=play.example.com
MICAHOST_CLOUDFLARE_API_TOKEN=<token Zone.DNS Edit>
MICAHOST_CLOUDFLARE_ZONE_ID=<32-hex zone id>
# MICAHOST_DNS_PROVIDER=cloudflare   # mặc định khi có token+zone; off = tắt sync
```

Thiếu token/zone: khách vẫn nhận/giữ tên được, trạng thái sync hiện
"chưa cấu hình" trong panel và tự đồng bộ khi quản trị bổ sung.
`MICAHOST_DNS_PROVIDER=mock` chỉ cho dev/demo, production từ chối boot.

Node game cần có **public host** (`nat_public_host` của node/dịch vụ hoặc
IP công khai của dịch vụ) để bản ghi A/AAAA/CNAME trỏ tới; thiếu thì sync
ở trạng thái chờ kèm lý do hiển thị trong panel.

## Bản ghi DNS được tạo

| Loại | Tên | Đích |
|---|---|---|
| A / AAAA | `<name>.<base>` | IP công khai của node |
| CNAME | `<name>.<base>` | hostname của node (khi node host là tên miền) |
| SRV | `_minecraft._tcp.<name>.<base>` | node host : cổng wake (mode node), panel origin : cổng wake proxy (mode panel), hoặc cổng publish của container (mode off) — chỉ Minecraft Java |

TTL 300, luôn DNS-only (không proxy Cloudflare — traffic game không qua
được HTTP proxy). Bản ghi không comment trùng nội dung tại tên đã nhận
được "nhận nuôi" bằng cách đóng dấu comment sở hữu + TTL 300 +
proxied=false, nên khi giải phóng chúng bị xóa thật thay vì ở lại trỏ
về node/cổng cũ. Danh sách bản ghi Cloudflare được đọc đủ mọi trang;
quá nhiều trang thì sync dừng (fail closed) thay vì quyết định từ
danh sách một phần. Bedrock (UDP) và game khác không có SRV; địa chỉ hiển
thị kèm cổng (`<name>.<base>:<port>`).

SRV trỏ vào wake proxy nên người chơi chỉ nhập tên, không cần cổng, và
wake proxy định tuyến/đánh thức theo đúng hostname đã nhận — kể cả khi
server chưa bật tự ngủ (route `awake`, splice thẳng) và khi đang ngủ
(đánh thức khi vào game). Config đẩy xuống node và resolver panel-mode
đều gồm fqdn đã nhận bên cạnh hostname legacy.

## Vòng đời tên

- **Nhận tên**: 3–32 ký tự `a-z0-9-`, không trùng, không thuộc danh sách
  dành riêng (www/api/panel/minecraft/micahost…) và bộ lọc từ ngữ cơ bản.
  Mỗi dịch vụ game đang active một tên; kiểm tra trùng bằng transaction
  + unique index nên hai người nhận cùng lúc chỉ một người thắng.
- **Đổi tên**: cách nhau 24 giờ; tên cũ giữ chỗ 14 ngày (chủ cũ nhận lại
  được, người khác không) để tránh cướp địa chỉ cộng đồng vừa đổi.
- **Giải phóng / chấm dứt dịch vụ**: bản ghi DNS bị xóa bởi reconcile,
  tên giữ chỗ 14 ngày như trên. Scheduler cũng tự giải phóng subdomain
  của dịch vụ đã terminated nếu hook bị lỡ.
- **Đồng bộ**: claim/rename/release sync ngay; scheduler 60s retry với
  backoff (tối đa 6 giờ), kiểm tra lại bản ghi đã synced mỗi giờ (node
  đổi host/cổng tự cập nhật). Lỗi sync hiện trong panel kèm lý do đã
  khử secret.
- **Quyền/giới hạn**: chỉ chủ dịch vụ hoặc quản trị tối cao mới
  nhận/đổi/giải phóng; rate limit theo tài khoản + dịch vụ; mọi thao tác
  ghi audit log + lịch sử dịch vụ.
