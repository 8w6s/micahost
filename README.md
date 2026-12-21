# Micahost

Micahost là shop hosting và VPS dùng Astro SSR, Elysia, Bun và SQLite. Astro phục vụ giao diện và các luồng đơn hàng; Elysia cung cấp health check cùng API danh mục tại cổng 3001. Hai service dùng chung database SQLite. URL dùng slug tiếng Anh như `/services/`, `/login/`, `/customer/` và `/admin/`; đường dẫn tiếng Việt cũ tự chuyển sang URL mới.

Demo giao diện trên ChatGPT Sites: [Micahost](https://hosting-studio-20261109.finitecheetah2.chatgpt.site) (riêng tư, chỉ tài khoản chủ sở hữu).

## Chạy tại máy

Cần Bun và Node.js phiên bản Astro hỗ trợ.

```sh
bun install
bun run dev
```

Lệnh `bun run dev` khởi chạy Astro và Elysia song song. Trang review ở `http://127.0.0.1:4328/`, API nghe tại `http://127.0.0.1:3001`. Có thể chạy riêng `bun run dev:web` hoặc `bun run dev:api` khi cần.

`.env.example` liệt kê các biến môi trường Micahost đang đọc. Khi triển khai, sao chép file này thành `.env` rồi chỉ bật các cấu hình có giá trị thật; không để origin ví dụ hoặc mật khẩu mẫu trong môi trường chạy.

```sh
bun run build
bun run check:api
```

Tài khoản, phiên, đơn hàng, thanh toán và dịch vụ lưu trong `data/micahost.sqlite`. Đặt `MICAHOST_DB` để chọn file khác. SQLite chạy WAL khi server hoạt động; đừng copy riêng file `.sqlite` lúc đó vì giao dịch mới có thể còn trong WAL. Dùng lệnh backup bên dưới để tạo snapshot nhất quán.

Tạo backup nhất quán cho database đang chạy:

```powershell
$stamp = Get-Date -Format yyyyMMdd-HHmmss
bun run db:backup -- ".\backups\micahost-$stamp.sqlite"
```

Lệnh tạo thư mục đích nếu cần, không ghi đè file cũ và kiểm tra integrity của snapshot. Có thể đặt file đích ở ổ lưu trữ riêng; backup chứa dữ liệu tài khoản và ticket nên cần được bảo vệ như database gốc.

Tạo tài khoản admin mới:

```sh
MICAHOST_ADMIN_PASSWORD='mật-khẩu-dài' bun run admin:create admin@example.com
```

Trên PowerShell, đặt `$env:MICAHOST_ADMIN_PASSWORD` trước khi chạy lệnh. Dùng cùng `MICAHOST_DB` với server.

Sau khi build production, chạy `bun run start` trên máy chủ Bun luôn hoạt động. Lệnh này khởi chạy cả Astro và Elysia; Elysia chạy tác vụ gia hạn, đóng hóa đơn quá hạn, health check và API danh mục. API mặc định nghe tại `127.0.0.1:3001`; đặt `MICAHOST_API_HOST` và `MICAHOST_API_PORT` để đổi địa chỉ, ví dụ host `0.0.0.0` khi chạy trong container. Sau reverse proxy HTTPS, đặt `MICAHOST_ORIGIN` thành origin public chính xác để bật cookie Secure và kiểm tra Origin. Chỉ bật `MICAHOST_TRUST_CLOUDFLARE=1` khi máy chủ chỉ nhận lưu lượng public qua Cloudflare.

## Mở bán gói

Danh mục khởi đầu có sáu gói mẫu, nhưng giá và vị trí để trống nên không hiện như sản phẩm đang bán. Đăng nhập admin rồi vào **Gói dịch vụ**; nhập giá tháng, chọn vị trí khả dụng và bật mở bán. Trang `/services/` và các trang public chỉ hiện gói đã có giá và vị trí.

Khách có thể duyệt gói public, chọn gói, đăng ký hoặc đăng nhập rồi tiếp tục tại checkout với lựa chọn được giữ lại. Nút đặt hàng chỉ bật khi tài khoản nhận tiền đã cấu hình. Server vẫn kiểm tra lại giá, vị trí và cấu hình thanh toán lúc tạo đơn.

## Thanh toán và cấp phát

Trong **Cài đặt thanh toán**, nhập ngân hàng, số tài khoản và tên chủ tài khoản. Hóa đơn mới chụp thông tin nhận tiền nếu tài khoản đã cấu hình, nên đổi tài khoản sau đó không làm lệch hướng dẫn trên hóa đơn đã phát hành. Có mã BIN 6 chữ số thì trang hóa đơn tạo VietQR offline với đúng số tiền và nội dung chuyển khoản; không cần API key. Không nhập BIN thì khách vẫn thấy thông tin để chuyển khoản thủ công. Khách gửi mã tham chiếu sau khi chuyển, admin đối chiếu tài khoản ngân hàng rồi xác nhận hoặc từ chối giao dịch.

Khi admin xác nhận hóa đơn, shop tạo dịch vụ ở trạng thái chờ cấp. Kỳ thuê bắt đầu khi admin hoàn tất cấp phát; lúc đó hóa đơn và ngày hết hạn được cập nhật theo thời điểm máy sẵn sàng. Admin có thể chuyển sang **Đang cấp phát**, đánh dấu lỗi nếu cần, rồi ghi nhận IP, hostname và trang quản lý sau khi tạo máy tại nhà cung cấp. Với Proxmox VE, Micahost có adapter để kiểm tra kết nối, đọc trạng thái VM đã gắn và gửi lệnh start, reboot, shutdown hoặc stop. Tạo VM, console, snapshot và backup vẫn cần thao tác riêng.

Khách có thể in hoặc lưu hóa đơn thành PDF từ trình duyệt. Lịch sử cấp phát, thay đổi trạng thái và gia hạn được lưu trong shop, hiển thị ở chi tiết dịch vụ của khách và danh sách quản trị.

Dịch vụ đang chạy có thể tự tạo hóa đơn gia hạn trước ngày hết hạn 7 ngày. Chu kỳ 1, 3, 6 hoặc 12 tháng tính theo tháng lịch; gói bắt đầu vào ngày cuối tháng sẽ tiếp tục hết hạn vào ngày cuối các tháng sau. Tắt gia hạn sẽ hủy hóa đơn gia hạn chưa thanh toán; nếu mã chuyển khoản đang được đối soát thì cần liên hệ hỗ trợ trước. Hệ thống không tự trừ tiền hoặc tự tạm ngưng dịch vụ tại nhà cung cấp; hóa đơn quá hạn bị đóng sau 3 ngày nếu chưa có thanh toán chờ đối soát.

Khi có SMTP, Micahost gửi email tạo hóa đơn, xác nhận mã thanh toán, kết quả đối soát, hóa đơn gia hạn, hóa đơn quá hạn, ticket mới và thay đổi trạng thái dịch vụ. Email không cấu hình thì đơn hàng vẫn xử lý bình thường. Vào **Cài đặt thanh toán** để kiểm tra cấu hình và gửi email thử đến tài khoản admin.

Khách có thể yêu cầu đặt lại mật khẩu tại `/forgot-password/`. Liên kết đặt lại chỉ được gửi khi SMTP sẵn sàng, hết hạn sau 30 phút, dùng một lần và sẽ đăng xuất các phiên cũ sau khi đổi mật khẩu.

## Trước khi mở bán

Trong **Gói dịch vụ**, nhập giá tháng và những vị trí thực sự cấp được cho từng gói. Trong **Cài đặt thanh toán**, nhập ngân hàng, số tài khoản và tên chủ tài khoản. Đây là cấu hình cần có để khách tạo hóa đơn; shop đang nhận chuyển khoản thủ công và admin phải đối soát tiền về trước khi xác nhận.

Mã BIN ngân hàng 6 chữ số chỉ cần nếu muốn hiện QR VietQR. Micahost tự tạo QR offline, không gọi API và không cần API key.

### Cấu hình SePay (VietQR tự động)

1. Điền các biến `SEPAY_BANK_CODE=BANK_CODE`, `SEPAY_ACCOUNT_NUMBER=<so-tai-khoan>`, `SEPAY_ACCOUNT_NAME`, `SEPAY_WEBHOOK_TOKEN`, `SEPAY_MEMO_PREFIX=MH` trong `.env` (hoặc nhập trực tiếp trong trang quản trị **Cài đặt thanh toán**).
2. Trên trang quản trị SePay (`my.sepay.vn`), tạo Webhook trỏ tới URL `https://<domain>/api/payments/sepay/webhook` với header xác thực `Authorization: Apikey <SEPAY_WEBHOOK_TOKEN>` và sự kiện "Có tiền vào".
3. Khi khách quét VietQR hoặc chuyển khoản đúng số tiền + nội dung, hóa đơn tự động xác nhận sau vài giây mà không cần bấm nút thủ công.

## Tích hợp ngoài

| Tích hợp | Cần gì | Trạng thái trong Micahost |
| --- | --- | --- |
| Cấp VPS | HTTPS URL của Proxmox VE, API token ID và secret; cấu hình bằng `MICAHOST_PROXMOX_URL`, `MICAHOST_PROXMOX_TOKEN_ID`, `MICAHOST_PROXMOX_TOKEN_SECRET` | Admin có thể clone từ template, áp Cloud-Init, theo dõi task và chọn tự bật VM. Dịch vụ chỉ kích hoạt sau khi lưu IP thật. Panel đã nối trạng thái, power, RRD, cấu hình, snapshot, backup, lịch tác vụ, `onboot` và cầu nối WebSocket **noVNC** (`/ws/vnc`) |
| Game server | `MICAHOST_PTERODACTYL_URL`, Client API key của tài khoản Micahost, `MICAHOST_PTERODACTYL_OWNER_ID` khớp key đó và Application API key | Admin có thể tạo server từ Nest, Egg, allocation trong **Dịch vụ**. Máy thuộc tài khoản Micahost để backend điều khiển được; khách được tạo/tìm theo email rồi thêm làm subuser. Application key cần User/Server read-write và Nest read. Demo panel chỉ xem giao diện, không gọi provider |
| Cấp hosting tự động | HTTPS URL DirectAdmin, username và restricted Login Key qua `MICAHOST_DIRECTADMIN_URL`, `MICAHOST_DIRECTADMIN_USERNAME`, `MICAHOST_DIRECTADMIN_LOGIN_KEY`; admin nhập domain và package đúng tên trong DirectAdmin | Đã có backend tạo tài khoản, gửi email khởi tạo từ DirectAdmin và lưu thông tin panel vào dịch vụ. Chưa chạy live vì server chưa có cấu hình DirectAdmin |
| Đối soát thanh toán tự động | Bật SePay bằng token webhook; NOWPayments cần API key và IPN secret; PayPal cần client ID và secret; webhook ID dùng để xác minh webhook. Cấu hình trong **Cài đặt thanh toán** | Đã có webhook cho SePay, NOWPayments và PayPal; shop kiểm tra giao dịch, số tiền và đơn vị tiền trước khi ghi nhận. Chuyển khoản thủ công và ví Crypto trực tiếp vẫn cần admin đối chiếu trước khi xác nhận |
| Email giao dịch | Máy chủ SMTP và thông tin xác thực; đặt `MICAHOST_SMTP_URL` cùng `MICAHOST_EMAIL_FROM` trong môi trường server | Tùy chọn. Đơn hàng vẫn hoạt động nếu chưa cấu hình; có thể gửi email thử trong **Cài đặt** |

Khi chạy sau reverse proxy HTTPS, đặt `MICAHOST_ORIGIN` thành origin public để bật cookie Secure và kiểm tra Origin. Chỉ đặt `MICAHOST_TRUST_CLOUDFLARE=1` nếu mọi lưu lượng public đều đi qua Cloudflare. Không lưu mật khẩu root VPS trong Micahost.

Trang `/panel/game-servers/demo/` chỉ dựng UI với dữ liệu tĩnh; toàn bộ nút và form bị khóa, không gửi lệnh hay gọi API. Panel của dịch vụ thật gọi backend Micahost; backend kiểm tra tài khoản sở hữu dịch vụ và trạng thái thuê trước khi chuyển thao tác sang Pterodactyl. Client API key phải thuộc tài khoản có quyền trên từng server đã liên kết theo phân quyền của Pterodactyl.

## Giấy phép

Mã nguồn Micahost được phát hành theo giấy phép [MIT](LICENSE).
