# Hosting Shop

Nền tảng ban đầu cho shop hosting và VPS. Tên Orbit, cấu hình và nội dung hiện là dữ liệu minh họa, chưa dùng để bán hàng.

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
```

## Trạng thái

- Giao diện giới thiệu, chuyển giữa hosting/VPS, cấu hình minh họa, FAQ và hộp thoại thông tin.
- API mới chỉ có health check và danh mục mẫu.
- Chưa có tài khoản, database, thanh toán, quản trị, cấp phát hoặc vận hành server. Cần chọn nhà cung cấp và kết nối API của họ trước khi bán.
- Thay thương hiệu, thông số, giá, liên hệ và chính sách bằng thông tin thật trước khi xuất bản công khai.
