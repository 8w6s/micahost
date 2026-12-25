// Legal/contact page copy (structured sections; parity checked in
// i18n.test.ts). {email} in contact bullets is filled by the page.
export const legalVi = {
  "terms": {
    "title": "Điều khoản dịch vụ — Micahost",
    "description": "Điều khoản sử dụng dịch vụ Hosting, Cloud VPS và Game Server tại Micahost.",
    "eyebrow": "Pháp lý",
    "heading": "Điều khoản dịch vụ",
    "updated": "Cập nhật gần nhất: Tháng 12/2026",
    "lead": "Quy định rõ ràng về thanh toán, sử dụng tài nguyên và vận hành dịch vụ tại Micahost.",
    "sections": [
      {
        "title": "1. Tài khoản và hiệu lực đơn hàng",
        "paragraphs": [
          "Khách hàng chịu trách nhiệm bảo mật thông tin đăng nhập và đảm bảo thông tin liên hệ chính xác. Dịch vụ được kích hoạt ngay sau khi hệ thống xác nhận thanh toán thành công."
        ]
      },
      {
        "title": "2. Thanh toán và thời hạn hóa đơn",
        "paragraphs": [
          "Micahost hỗ trợ thanh toán VNĐ qua chuyển khoản ngân hàng VietQR (SePay), Ví Số Dư tài khoản và các cổng thanh toán đang kích hoạt trên hệ thống."
        ],
        "bullets": [
          "Hóa đơn chưa thanh toán quá hạn hiển thị trên trang chi tiết sẽ tự động hết hiệu lực.",
          "Các gói đặt trước (Pre-order) sẽ ghi rõ thời gian dự kiến giao máy chủ trước khi bạn xác nhận đặt mua."
        ]
      },
      {
        "title": "3. Quy định sử dụng hợp lệ",
        "paragraphs": [
          "Nghiêm cấm sử dụng hạ tầng Micahost cho các hành vi vi phạm pháp luật hoặc gây ảnh hưởng đến tài nguyên dùng chung."
        ],
        "bullets": [
          "Cấm tuyệt đối: tấn công DDoS/DoS, quét cổng trái phép, phát tán mã độc, lừa đảo (phishing), spam hoặc đào tiền ảo trái phép.",
          "Dịch vụ vi phạm có thể bị tạm ngưng hoặc chấm dứt ngay lập tức mà không hoàn lại chi phí."
        ]
      },
      {
        "title": "4. Trách nhiệm sao lưu dữ liệu",
        "paragraphs": [
          "Khách hàng chủ động sao lưu dữ liệu quan trọng ra ngoài máy chủ định kỳ, đặc biệt với các gói VPS không sử dụng RAID."
        ]
      }
    ]
  },
  "privacy": {
    "title": "Chính sách bảo mật — Micahost",
    "description": "Cách Micahost thu thập, lưu trữ và bảo vệ dữ liệu khách hàng.",
    "eyebrow": "Quyền riêng tư",
    "heading": "Chính sách bảo mật",
    "updated": "Cập nhật gần nhất: Tháng 12/2026",
    "lead": "Micahost thu thập tối thiểu dữ liệu cần thiết và bảo vệ thông tin tài khoản theo mặc định.",
    "sections": [
      {
        "title": "1. Dữ liệu thu thập",
        "paragraphs": [
          "Micahost chỉ thu thập thông tin tối thiểu để cấp phát dịch vụ, đối soát thanh toán và hỗ trợ kỹ thuật: email, tên hiển thị, lịch sử hóa đơn/đơn hàng và khóa SSH công khai bạn tự tải lên."
        ]
      },
      {
        "title": "2. Bảo mật thông tin",
        "paragraphs": [
          "Mật khẩu được băm bảo mật một chiều, phiên đăng nhập sử dụng cookie HTTP-only và toàn bộ khóa kết nối hạ tầng được giữ kín trên máy chủ."
        ]
      },
      {
        "title": "3. Chia sẻ với bên thứ ba",
        "paragraphs": [
          "Micahost không bán dữ liệu khách hàng. Dữ liệu giao dịch chỉ được đối soát với cổng thanh toán đã cấu hình (như SePay) và node máy chủ nhằm hoàn tất đơn hàng của bạn."
        ]
      }
    ]
  },
  "refund": {
    "title": "Chính sách hoàn tiền — Micahost",
    "description": "Hoàn tiền 72 giờ cho đơn đầu và 7 ngày đối với lỗi hệ thống tại Micahost.",
    "eyebrow": "Thanh toán & Hoàn tiền",
    "heading": "Chính sách hoàn tiền",
    "updated": "Cập nhật gần nhất: Tháng 12/2026",
    "lead": "Đơn đầu hoàn tiền trong 72 giờ không cần lý do, cộng bảo vệ 7 ngày khi phát sinh lỗi cấp phát hoặc sai cấu hình.",
    "sections": [
      {
        "title": "1. Hoàn tiền 72 giờ đơn đầu + lỗi hệ thống (7 ngày)",
        "paragraphs": [
          "Đơn đầu tiên: hoàn 100% về Ví Micahost trong vòng 72 giờ kể từ khi thanh toán, không cần lý do (buổi đã chơi không hoàn; gói buổi đã dùng một phần chỉ hoàn phần chưa dùng theo giá/buổi đã trả). Sau mốc đó, khách hàng được hoàn tiền 100% về Ví Micahost hoặc tài khoản ngân hàng trong vòng 7 ngày kể từ khi thanh toán nếu lỗi thuộc về hệ thống:"
        ],
        "bullets": [
          "Không thể khởi tạo hoặc bàn giao máy chủ đúng thời gian cam kết.",
          "Cấu hình bàn giao sai lệch so với gói đã đặt và không khắc phục được.",
          "Chuyển khoản dư hoặc trùng lặp hóa đơn (hoàn lại phần tiền chênh lệch sau khi đối soát)."
        ]
      },
      {
        "title": "2. Trường hợp không hỗ trợ hoàn tiền",
        "paragraphs": [
          "Không áp dụng hoàn tiền khi khách hàng tự đổi ý sau khi dịch vụ đã được kích hoạt đúng cam kết, hoặc dịch vụ bị khóa do vi phạm Điều khoản sử dụng."
        ]
      },
      {
        "title": "3. Thời gian xử lý",
        "paragraphs": [
          "Hoàn về Ví Micahost được xử lý ngay sau khi xác nhận ticket; hoàn qua chuyển khoản ngân hàng trong 1–3 ngày làm việc."
        ]
      }
    ]
  },
  "sla": {
    "title": "Cam kết chất lượng dịch vụ (SLA) — Micahost",
    "description": "Cam kết Uptime 99.5% và mức bồi thường credit khi gián đoạn dịch vụ tại Micahost.",
    "eyebrow": "SLA",
    "heading": "Cam kết chất lượng dịch vụ (SLA)",
    "updated": "Cập nhật gần nhất: Tháng 12/2026",
    "lead": "Cam kết uptime 99.5%/tháng kèm chính sách bồi thường credit rõ ràng.",
    "sections": [
      {
        "title": "1. Cam kết Uptime 99.5% mỗi tháng",
        "paragraphs": [
          "Micahost cam kết độ sẵn sàng hạ tầng mạng và máy chủ vật lý đạt tối thiểu 99.5%/tháng cho các dịch vụ đang hoạt động."
        ]
      },
      {
        "title": "2. Bồi thường Credit khi gián đoạn ngoài kế hoạch",
        "paragraphs": [
          "Nếu thời gian gián đoạn ngoài lịch bảo trì vượt ngưỡng cam kết, bạn có thể mở ticket để nhận credit cộng trực tiếp vào Ví:"
        ],
        "bullets": [
          "Uptime 99.0% – 99.49%: cộng 10% giá trị gói tháng của dịch vụ bị ảnh hưởng.",
          "Uptime 98.0% – 98.99%: cộng 25% giá trị gói tháng của dịch vụ bị ảnh hưởng.",
          "Uptime dưới 98.0%: cộng 50% giá trị gói tháng của dịch vụ bị ảnh hưởng."
        ]
      },
      {
        "title": "3. Trường hợp loại trừ",
        "paragraphs": [
          "Không tính vào thời gian downtime đối với bảo trì có thông báo trước, lỗi do ứng dụng/hệ điều hành khách tự cài đặt, hoặc sự cố bất khả kháng từ nhà mạng tuyến quốc tế."
        ]
      }
    ]
  },
  "contact": {
    "title": "Liên hệ & Hỗ trợ — Micahost",
    "description": "Thông tin liên hệ hỗ trợ kỹ thuật và đối soát thanh toán tại Micahost.",
    "eyebrow": "Hỗ trợ",
    "heading": "Liên hệ Micahost",
    "updated": "Thời gian phản hồi mục tiêu: dưới 30 phút trong giờ hỗ trợ",
    "lead": "Cần tư vấn chọn gói hoặc kiểm tra giao dịch? Liên hệ qua ticket hoặc email hỗ trợ bên dưới.",
    "sections": [
      {
        "title": "1. Gửi Ticket hỗ trợ (Nhanh nhất)",
        "paragraphs": [
          "Khách hàng đã đăng nhập có thể tạo ticket ngay trong Khu vực khách hàng để đính kèm sẵn thông tin dịch vụ và hóa đơn cần kiểm tra."
        ],
        "bullets": [
          "Tạo ticket: /customer/support/new/",
          "Theo dõi trạng thái hệ thống: /status/"
        ]
      },
      {
        "title": "2. Kênh liên hệ trực tiếp",
        "paragraphs": [
          "Hỗ trợ tư vấn gói dịch vụ, đối soát thanh toán và xử lý sự cố:"
        ],
        "bullets": [
          "Email hỗ trợ: {email}",
          "Giờ phản hồi trực tiếp: 08:30 – 22:30 (GMT+7) hàng ngày."
        ]
      }
    ]
  }
} as const;
