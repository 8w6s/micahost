# Quyết định: chưa bán sandbox VPS

Ngày ghi nhận: 2026-12-29.

## Quyết định

Micahost **không cung cấp sandbox VPS** ở giai đoạn hiện tại vì mức cách ly và
kiểm soát lạm dụng chưa đủ an toàn để bán cho khách.

Sandbox VPS ở đây nghĩa là máy/container khách có shell gần như toàn quyền,
tự cài gói hệ thống, mở cổng tùy ý và chạy tiến trình tùy ý như một VPS nhỏ.
Console hiện tại chỉ là console của container game/code theo egg, không phải
root shell Linux và không được quảng cáo như sandbox VPS.

## Trạng thái hiện tại

- Sản phẩm bán ra: server game, bot/worker/cron và web/API theo egg/gói có
  giới hạn CPU, RAM, đĩa, mạng, tiến trình và quy tắc chống lạm dụng.
- Code VPS/Proxmox và hạ tầng nội bộ vẫn tồn tại nhưng mặc định ẩn sau
  `MICAHOST_ENABLE_VPS` và `MICAHOST_ENABLE_INFRA`. Không đặt hai cờ này ở
  production khi chưa có quyết định mở bán riêng.
- Copy công khai không hứa sandbox VPS, root shell hay máy ảo toàn quyền.
  Các bề mặt Cloud VPS chỉ xuất hiện khi cờ VPS được bật có chủ đích.

## Điều kiện an toàn trước khi cân nhắc lại

Chỉ xem xét sandbox VPS sau khi chứng minh được trên node thật, không chỉ
bằng test cục bộ:

1. Cách ly mạng thật: namespace riêng, egress mặc định chặn, chặn IP nội bộ,
   metadata endpoint, SMTP và cổng lạm dụng; giới hạn băng thông/kết nối.
2. Giới hạn tài nguyên cưỡng chế được: CPU, RAM, đĩa, inode, PID, I/O và
   thời gian chạy, kèm kill switch tự động khi vượt ngưỡng.
3. Cách ly tiến trình/hệ thống tệp: không privileged, cap tối thiểu,
   seccomp/AppArmor hoặc tương đương, không truy cập Docker socket/host.
4. Chống lạm dụng vận hành được: phát hiện đào coin, spam, DDoS, proxy mở,
   quét cổng; khóa nhanh, lưu bằng chứng và quy trình xử lý khiếu nại.
5. Cập nhật và vá lỗi: image nền được vá định kỳ, quét lỗ hổng, xoay secret,
   sao lưu/khôi phục và kiểm thử thoát container (container escape).
6. Điều khoản, giới hạn sử dụng, chính sách hoàn tiền và hỗ trợ rõ ràng cho
   trường hợp khách tự làm hỏng hệ thống trong sandbox.

Thiếu bất kỳ điều kiện nào ở trên thì giữ quyết định: không bán sandbox VPS.
