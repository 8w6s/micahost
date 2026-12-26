// Legal/contact page copy (structured sections; parity checked in
// i18n.test.ts). {email} in contact bullets is filled by the page.
export const legalVi = {
  "terms": {
    "title": "Điều khoản dịch vụ — Micahost",
    "description": "Điều khoản sử dụng dịch vụ server game, code/bot, hosting và Cloud VPS tại Micahost.",
    "eyebrow": "Pháp lý",
    "heading": "Điều khoản dịch vụ",
    "updated": "Cập nhật gần nhất: Tháng 12/2026",
    "lead": "Quy định về thanh toán, buổi chơi, giờ chơi, giới hạn code/bot và vận hành dịch vụ tại Micahost.",
    "sections": [
      {
        "title": "1. Tài khoản và hiệu lực đơn hàng",
        "paragraphs": [
          "Khách hàng chịu trách nhiệm bảo mật thông tin đăng nhập và đảm bảo thông tin liên hệ chính xác. Dịch vụ được cấp sau khi thanh toán được xác nhận; nếu chưa có máy trống, Micahost báo thời gian chờ hoặc hoàn tiền theo chính sách hoàn tiền."
        ]
      },
      {
        "title": "2. Thanh toán và thời hạn hóa đơn",
        "paragraphs": [
          "Micahost hỗ trợ thanh toán VNĐ qua chuyển khoản ngân hàng VietQR (SePay), ví Micahost và các cổng thanh toán đang mở trên hệ thống."
        ],
        "bullets": [
          "Hóa đơn chưa thanh toán quá hạn hiển thị trên trang chi tiết sẽ tự động hết hiệu lực.",
          "Các gói đặt trước ghi rõ thời gian dự kiến giao máy chủ trước khi bạn xác nhận đặt mua."
        ]
      },
      {
        "title": "3. Quy định sử dụng hợp lệ",
        "paragraphs": [
          "Nghiêm cấm sử dụng hạ tầng Micahost cho các hành vi vi phạm pháp luật hoặc gây ảnh hưởng đến tài nguyên dùng chung."
        ],
        "bullets": [
          "Cấm tuyệt đối: tấn công DDoS/DoS, quét cổng trái phép, phát tán mã độc, lừa đảo (phishing), spam hoặc đào tiền ảo trái phép.",
          "Dịch vụ vi phạm có thể bị tạm ngưng hoặc chấm dứt mà không hoàn lại chi phí."
        ]
      },
      {
        "title": "4. Sao lưu, xuất dữ liệu và hết hạn thuê",
        "paragraphs": [
          "Khách hàng chủ động sao lưu dữ liệu quan trọng ra ngoài máy chủ định kỳ, đặc biệt với các gói VPS không sử dụng RAID.",
          "Với server game, chủ dịch vụ xuất được toàn bộ server thành một file .micasnap trong panel (world và cấu hình; plugin/mod cài qua panel được ghi lại để tải lại từ Modrinth khi nhập; tệp và khóa bí mật bị loại hoặc che; jar tự tải tay không nằm trong file và panel báo rõ trước khi xuất). File nhập lại được vào dịch vụ cùng game đã thanh toán của chính khách hàng."
        ],
        "bullets": [
          "Gói thuê server game hết hạn (không gồm buổi chơi, xem mục 5): dịch vụ tạm ngưng, dữ liệu giữ nguyên; khách hàng có 7 ngày kể từ ngày hết hạn để xuất file .micasnap hoặc gia hạn trước khi dịch vụ bị chấm dứt.",
          "Sau mốc 7 ngày trên, dịch vụ quá hạn bị chấm dứt và Micahost không cam kết khôi phục dữ liệu. Dịch vụ bị chấm dứt do vi phạm (mục 3) không thuộc cửa sổ xuất file này."
        ]
      },
      {
        "title": "5. Buổi chơi và gói buổi",
        "paragraphs": [
          "Buổi chơi là thuê server theo buổi (3 hoặc 5 giờ) với link chia tiền. Chủ buổi trả phần của mình thì server bật; bạn bè và khách mời trả thêm sẽ cộng giờ chơi cho cả nhóm. Nếu buổi bị hủy trước khi bắt đầu, khoản đã trả được hoàn về ví của từng người; khoản khách mời đã trả được Micahost giữ riêng trong khoản giữ hoàn (escrow), không vào ví chủ buổi, và được hoàn cho khách qua hỗ trợ; khoản trả thừa/trả trùng đã ghi nhận thì cộng thành giờ chơi thêm, không hoàn lại."
        ],
        "bullets": [
          "Hết buổi, server dừng nhưng world được giữ nguyên; gia hạn trong 24 giờ để đánh thức và chơi tiếp đúng world cũ.",
          "Gói buổi (5/10/20 buổi) có hạn dùng ghi rõ khi mua. Phần chưa dùng hoàn về ví được trước hạn; quá hạn, phần còn lại mất giá trị.",
          "Buổi đã chơi không hoàn tiền; gói buổi đã dùng một phần chỉ hoàn phần chưa dùng theo giá mỗi buổi đã trả."
        ]
      },
      {
        "title": "6. Trả theo giờ chơi và tự ngủ",
        "paragraphs": [
          "Gói trả theo giờ chơi chỉ tính tiền khi server thức, theo block 15 phút (hoặc block 1 phút nếu chủ server chọn, làm tròn lên từng phút), trừ vào ví Micahost. Mỗi lần thức tính tối thiểu một block. Tổng tiền giờ chơi và phí giữ world trong 30 ngày lăn không vượt trần ghi trên gói; chạm trần của gói thì ngừng tính tiền và chơi tiếp. Trần ngân sách do chủ server tự đặt thì khác: chạm trần tự đặt, server sẽ ngủ và không đánh thức được cho tới khi chủ server nâng trần hoặc chi tiêu trong cửa sổ 30 ngày giảm xuống dưới trần. Server tự ngủ khi trống người chơi theo cơ chế ghi trên thẻ game."
        ],
        "bullets": [
          "Khi server ngủ, phí giữ world tính theo mức tháng ghi trên gói nhưng trừ theo ngày: mỗi ngày ngủ trừ 1/30 mức tháng (làm tròn lên). Phí được miễn khi số giờ thức trong 30 ngày đạt mức ghi trên gói.",
          "Chủ server chịu trách nhiệm giữ số dư ví đủ cho giờ chơi; link đánh thức công khai tính tiền giờ chơi vào ví chủ server theo trần chủ server đã đặt."
        ]
      },
      {
        "title": "7. Gói code/bot",
        "paragraphs": [
          "Gói code/bot chạy trong container có trần CPU, RAM, đĩa, băng thông ra (egress) và số tiến trình theo gói; không có quyền root. Token và biến môi trường bí mật khai trong panel được che khi hiển thị, không ghi vào log hay bản sao lưu. Tệp bạn tự ghi trong workspace — kể cả tệp chứa token — là dữ liệu của bạn và được sao lưu như tệp thường. Vượt trần thì tiến trình bị giới hạn; hành vi lạm dụng (đào coin, spam, tấn công) bị xử lý theo mục 3."
        ]
      },
      {
        "title": "8. Ví Micahost",
        "paragraphs": [
          "Số dư ví dùng để trả dịch vụ tại Micahost (hóa đơn, buổi chơi, giờ chơi). Khuyến mãi nạp ví (nếu có) được cộng thành số dư và ghi rõ trước khi nạp. Số dư ví không rút thành tiền mặt, trừ các trường hợp hoàn tiền theo chính sách hoàn tiền."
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
          "Micahost thu thập thông tin cần để cấp phát dịch vụ, đối soát thanh toán và hỗ trợ kỹ thuật: email, tên hiển thị, lịch sử hóa đơn/đơn hàng, sổ cái ví, khóa SSH công khai bạn tự tải lên, lịch sử đăng nhập (địa chỉ IP, trình duyệt/thiết bị, thời gian), cùng tên hiển thị và khoản trả của khách mời buổi chơi qua link chia tiền."
        ]
      },
      {
        "title": "2. Bảo mật thông tin",
        "paragraphs": [
          "Mật khẩu được băm một chiều; phiên đăng nhập dùng cookie HTTP-only. Token/biến bí mật khai trong panel được che khi hiển thị và không ghi vào log hay bản sao lưu; tệp bạn tự ghi trong workspace được sao lưu như dữ liệu thường. Khóa kết nối hạ tầng được mã hóa khi lưu trữ, chỉ nằm phía máy chủ và không gửi về trình duyệt."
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
    "lead": "Đơn đầu: hoàn trong 72 giờ, không cần lý do. Lỗi thuộc về Micahost: hoàn trong 7 ngày.",
    "sections": [
      {
        "title": "1. Hoàn tiền 72 giờ đơn đầu + lỗi hệ thống (7 ngày)",
        "paragraphs": [
          "Đơn đầu tiên: hoàn 100% về ví Micahost trong vòng 72 giờ kể từ khi thanh toán, không cần lý do (buổi đã chơi không hoàn; gói buổi đã dùng một phần chỉ hoàn phần chưa dùng theo giá/buổi đã trả). Sau mốc đó, khách hàng được hoàn tiền 100% về ví Micahost hoặc tài khoản ngân hàng trong vòng 7 ngày kể từ khi thanh toán nếu lỗi thuộc về hệ thống:"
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
          "Ngoài đơn đầu trong 72 giờ ở mục 1, không áp dụng hoàn tiền khi khách hàng tự đổi ý sau khi dịch vụ đã được kích hoạt đúng cam kết, hoặc dịch vụ bị khóa do vi phạm Điều khoản sử dụng. Số dư ví đã nạp không rút lại thành tiền mặt; hoàn tiền đơn đầu ghi vào ví Micahost."
        ]
      },
      {
        "title": "3. Thời gian xử lý",
        "paragraphs": [
          "Cách yêu cầu: đăng nhập, mở ticket tại /customer/support/new/ và ghi số hóa đơn của đơn cần hoàn. Mốc 72 giờ tính từ thời điểm thanh toán của hóa đơn đó; ticket gửi trong mốc này vẫn được tính dù xử lý xong sau mốc. Hoàn về ví Micahost được xử lý sau khi ticket được xác nhận, và dịch vụ của đơn được hoàn sẽ dừng khi hoàn tiền hoàn tất — hãy tải dữ liệu/world cần giữ trước khi gửi ticket. Hoàn qua chuyển khoản ngân hàng (trường hợp lỗi hệ thống ở mục 1) trong 1–3 ngày làm việc."
        ]
      }
    ]
  },
  "sla": {
    "title": "Mục tiêu chất lượng dịch vụ (SLA) — Micahost",
    "description": "Mục tiêu uptime 99,5%/tháng và mức bồi thường bằng số dư ví khi gián đoạn dịch vụ tại Micahost.",
    "eyebrow": "SLA",
    "heading": "Mục tiêu chất lượng dịch vụ (SLA)",
    "updated": "Cập nhật gần nhất: Tháng 12/2026",
    "lead": "Mục tiêu uptime 99,5%/tháng, bồi thường bằng số dư ví khi không đạt. Micahost chưa có số liệu vận hành thật; chính sách bồi thường áp dụng từ khi dịch vụ mở bán chính thức.",
    "sections": [
      {
        "title": "1. Mục tiêu uptime 99,5% mỗi tháng",
        "paragraphs": [
          "Micahost đặt mục tiêu độ sẵn sàng hạ tầng mạng và máy chủ đạt 99,5%/tháng cho các dịch vụ đang hoạt động. Đây là mục tiêu vận hành, chưa phải số liệu đã đo: Micahost chưa kiểm tra uptime theo thời gian thực (xem trang trạng thái)."
        ]
      },
      {
        "title": "2. Bồi thường bằng số dư ví khi gián đoạn ngoài kế hoạch",
        "paragraphs": [
          "Nếu thời gian gián đoạn ngoài lịch bảo trì vượt ngưỡng mục tiêu, bạn có thể mở ticket để nhận bồi thường cộng vào số dư ví:"
        ],
        "bullets": [
          "Uptime 99,0% – 99,49%: cộng 10% giá trị gói tháng của dịch vụ bị ảnh hưởng.",
          "Uptime 98,0% – 98,99%: cộng 25% giá trị gói tháng của dịch vụ bị ảnh hưởng.",
          "Uptime dưới 98,0%: cộng 50% giá trị gói tháng của dịch vụ bị ảnh hưởng.",
          "Cơ sở tính: gói tháng theo giá trị gói tháng; gói trả theo giờ chơi theo tổng tiền giờ chơi + phí giữ world đã trừ trong 30 ngày gần nhất (tối đa bằng trần gói); buổi chơi theo số tiền buổi bị ảnh hưởng; gói Free không bồi thường bằng tiền."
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
    "updated": "Giờ hỗ trợ: 08:30–22:30 (GMT+7). Ticket được trả lời trong giờ hỗ trợ.",
    "lead": "Cần tư vấn chọn gói hoặc kiểm tra giao dịch? Liên hệ qua ticket hoặc email hỗ trợ bên dưới.",
    "sections": [
      {
        "title": "1. Gửi ticket hỗ trợ",
        "paragraphs": [
          "Khách hàng đã đăng nhập có thể tạo ticket trong khu vực khách hàng, đính kèm sẵn thông tin dịch vụ và hóa đơn cần kiểm tra."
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
          "Giờ hỗ trợ: 08:30–22:30 (GMT+7) hàng ngày."
        ]
      }
    ]
  }
} as const;
