# Tên miền riêng của khách (custom domain)

Mặc định khách dùng địa chỉ Micahost: subdomain game miễn phí
(`<tên>.play.<domain>`, xem `docs/game-subdomain.md`) cho server game,
địa chỉ panel/host cho web/API/code. Tên miền riêng là lựa chọn thêm:
khách tự thêm bản ghi DNS ở nhà đăng ký của họ, trỏ về Micahost.
Hướng dẫn hiện ngay trong panel (`CustomDomainGuide.astro`, công thức
bản ghi ở `server/shop/domain-guide.ts`) trỏ về subdomain Micahost
và cổng thật của dịch vụ. Quy luật IP gốc: không bao giờ đưa IP/host
node cho khách làm đích DNS.

## Server game

- Đã nhận subdomain Micahost: `CNAME play → <tên>.play.<domain>` để
  địa chỉ theo node khi node đổi.
- Chưa nhận subdomain Micahost: chưa có bản ghi địa chỉ nào; nhận
  subdomain miễn phí trước. Không dùng `A play → <IP node>`.
- Minecraft Java thêm `SRV _minecraft._tcp.play → 0 5 <cổng SRV>
  <đích>`: SRV mang cổng nên người chơi chỉ gõ `play.<tên-miền>`.
  Cổng SRV là cổng wake proxy khi bật tự ngủ (mode node/panel) để
  vào game qua tên miền riêng vẫn đánh thức được server, không phải
  cổng publish của container; panel tự điền đúng cổng này.
  Đích SRV là tên miền có bản ghi địa chỉ riêng (subdomain Micahost
  hoặc chính `play.<tên-miền>`), không phải alias CNAME.
- Game khác không có SRV: địa chỉ vẫn là `play.<tên-miền>:<cổng>`.

Cảnh báo bắt buộc trong UI: node dùng chung/NAT thì A/CNAME một mình
chỉ tới node, cổng được cấp mới đưa vào đúng server; không dùng cổng
mặc định của game (25565…) trừ khi đó là cổng được cấp. Bản ghi game
để DNS only, tắt proxy Cloudflare.

## Web / API / code

- `CNAME app → <subdomain Micahost>`; chưa có subdomain thì chưa có
  bản ghi địa chỉ, không trỏ A thẳng IP node.
- CNAME một mình không xác minh sở hữu và không cấp TLS. Luồng thật:
  thêm `TXT _micahost-verify.<tên>` với mã trong panel → xác minh
  (`server/shop/domains.ts`, kiểm tra lại sau 30 ngày) → Micahost cấu
  hình reverse proxy + HTTPS. Trạng thái HTTPS chỉ đổi khi cấu hình
  xong và kiểm tra được; chứng chỉ chưa cấp tự động.
- Tên miền gốc (apex) không đặt CNAME được: dùng subdomain
  (`app.…`, `www.…`).
- Cổng đích không được là cổng panel/API/wake proxy, và trên máy chủ
  dùng chung/NAT chỉ được trỏ vào cổng/dải cổng của chính dịch vụ —
  không trỏ sang cổng của dịch vụ khác trên cùng máy. Tên miền chứa
  nhãn giả mạo thương hiệu (`micahost-…`) bị từ chối.

## Vận hành

- TTL gợi ý 300 giây để đổi node/cổng lan nhanh.
- DNS lan truyền vài phút tới vài giờ; địa chỉ Micahost giữ làm dự
  phòng khi khách sửa DNS sai.
- Đổi node/IP/cổng: khách CNAME về subdomain Micahost không phải sửa
  gì.
