# Micahost

Nền tảng ban đầu cho Micahost. Cấu hình và nội dung hiện là dữ liệu minh họa, chưa dùng để bán hàng.

## Chạy tại máy

Cần Bun và Node.js phiên bản được Astro hỗ trợ.

```sh
bun install
bun run dev
bun run dev:api
```

Astro phục vụ giao diện tại địa chỉ được in trên terminal. API Elysia chạy tại `http://127.0.0.1:3001`, có `/health` và `/api/catalog` để kiểm tra. Hai phần hiện chưa kết nối với nhau.

```sh
bun run build
bun run check:api
bun test server/auth.test.ts
```

## Tài khoản và dashboard

- Đăng ký tại `/dang-ky/` để tạo tài khoản khách hàng. Cả khách hàng và admin đăng nhập tại `/dang-nhap/`.
- Tài khoản và phiên được lưu trong `data/micahost.sqlite`. Đặt `MICAHOST_DB` để chọn đường dẫn khác. Sao lưu file này cùng dữ liệu ứng dụng.
- Tạo admin bằng `bun run admin:create admin@example.com` sau khi đặt biến môi trường `MICAHOST_ADMIN_PASSWORD` trong phiên terminal. Dùng chung giá trị `MICAHOST_DB` với máy chủ. Lệnh chỉ tạo tài khoản mới.
- Bản build cần máy chủ Bun. Chạy `bun run preview` và đặt `HOST` cùng `PORT` theo môi trường. Sau reverse proxy HTTPS, đặt `MICAHOST_ORIGIN` thành origin công khai chính xác để bật cookie Secure và kiểm tra Origin. Chỉ bật `MICAHOST_TRUST_CLOUDFLARE=1` khi máy chủ chỉ nhận lưu lượng công khai từ Cloudflare.

## Trạng thái

- Giao diện giới thiệu dịch vụ, bảng cấu hình hosting/VPS, FAQ và hộp thoại cấu hình minh họa.
- API mới chỉ có health check và danh mục mẫu.
- Tài khoản và phân quyền đã hoạt động. Dashboard hiển thị trạng thái trống cho dịch vụ và đơn hàng. Thanh toán và cấp phát máy chủ chờ kết nối nhà cung cấp.
- Cập nhật thông số, giá, liên hệ và chính sách bằng thông tin thật trước khi xuất bản công khai.
