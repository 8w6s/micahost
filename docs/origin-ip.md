# Quy luật IP gốc (origin IP)

Khách thuê chỉ thấy phía Micahost: URL/subdomain Micahost, không thấy
IP gốc của nhà cung cấp/node trong panel, API, hướng dẫn DNS, trang
wake/session, email hay thông báo lỗi.

- Bề mặt khách dùng `customerDisplayHost` / `formatCustomerHostPort` /
  `customerPanelUrl` (`src/lib/public-address.ts`): chỉ hostname,
  IP literal bị bỏ qua. Admin/support vẫn thấy endpoint thật.
- Hướng dẫn tên miền riêng chỉ trỏ CNAME/SRV về subdomain Micahost;
  không còn `A → IP node` (xem `docs/custom-domain-guide.md`).
- Provisioning không ghi `management_url = http://<node>:<port>`;
  bản ghi cũ bị lọc ở panel/API.
- Lỗi cấp phát hiện cho khách được redact endpoint/IP.
- Middleware bỏ header `Server` / `X-Powered-By`; Caddy `-Server`.
- Web chính sau Cloudflare proxy (cam) + chỉ mở 80/443 cho dải
  Cloudflare khi có thể (xem `deploy/oracle/README.md`).

## Giới hạn vật lý — đọc kỹ trước khi hứa "ẩn IP"

Hostname vẫn phân giải ra IP qua DNS, và kết nối game trực tiếp
(TCP/UDP) luôn lộ IP đích cho người chơi ở tầng gói tin. Quy luật
trên ẩn IP khỏi URL/giao diện, không ẩn khỏi DNS lookup hay kết nối
trực tiếp. Muốn ẩn thật phải có proxy đứng trước:

- Minecraft: wake proxy ở panel (`MICAHOST_WAKE_MODE=panel`) — SRV
  trỏ về host panel, node không xuất hiện trong DNS khách.
- Web/API: reverse proxy trên domain Micahost sau Cloudflare.
- Game khác/code TCP-UDP: cần L4 proxy (vd Cloudflare Spectrum)
  hoặc chấp nhận IP node phân giải được từ subdomain game
  (bản ghi A DNS-only là bắt buộc cho traffic game không qua proxy).

Vận hành: đặt `nat_public_host` của node là hostname thuộc Micahost
(vd `node-81.micahost.space`), không đặt IP trần, để mọi địa chỉ
hiển thị đều là phía Micahost. VPS là ngoại lệ có chủ đích: IP/SSH
là chính sản phẩm khách mua.
