// Legal/contact page copy (structured sections; parity checked in
// i18n.test.ts). {email} in contact bullets is filled by the page.
export const legalVi = {
  "links": {
    "/customer/support/new/": "trang tạo ticket",
    "/refund/": "trang hoàn tiền",
    "/customer/support/": "trang hỗ trợ",
    "/customer/sessions/": "trang buổi chơi",
    "/status/": "trang trạng thái",
    "/faq/": "trang câu hỏi thường gặp",
    "/services/#guide": "hướng dẫn chọn gói",
    "/privacy/#cookies": "bảng cookie trong Chính sách bảo mật",
    "/privacy/#retention": "mục lưu giữ trong Chính sách bảo mật",
    "/privacy/#sharing": "mục chia sẻ với bên thứ ba trong Chính sách bảo mật",
    "/faq/#faq-q27": "câu hỏi báo lỗ hổng bảo mật ở trang hỏi đáp",
    "/faq/#faq-q28": "câu hỏi trợ năng ở trang hỏi đáp",
    "/faq/#faq-q29": "câu hỏi bên thứ ba và DPA ở trang hỏi đáp",
    "/faq/#faq-q30": "câu hỏi biểu đồ và lịch sử tài nguyên ở trang hỏi đáp",
    "/faq/#faq-q31": "câu hỏi nhân bản server và template ở trang hỏi đáp",
    "/faq/#faq-q32": "câu hỏi tên miền riêng và HTTPS ở trang hỏi đáp",
    "/faq/#faq-q33": "câu hỏi tranh chấp thanh toán (chargeback) ở trang hỏi đáp",
    "/faq/#faq-q34": "câu hỏi độ tuổi và phụ huynh ở trang hỏi đáp",
    "/faq/#faq-q35": "câu hỏi báo cáo bản quyền và DMCA ở trang hỏi đáp",
    "/customer/support/new/?department=Technical&subject=%5BNh%C3%A2n%20b%E1%BA%A3n%5D%20": "trang tạo ticket [Nhân bản]",
    "/customer/support/new/?department=Technical&subject=%5BClone%5D%20": "trang tạo ticket [Clone]",
    "/customer/support/new/?department=Technical&subject=%5BB%E1%BA%A3o%20m%E1%BA%ADt%5D%20": "trang tạo ticket [Bảo mật]",
    "/customer/support/new/?department=Technical&subject=%5BTr%E1%BB%A3%20n%C4%83ng%5D%20": "trang tạo ticket [Trợ năng]",
    "/customer/support/new/?department=Technical&subject=%5BD%E1%BB%AF%20li%E1%BB%87u%5D%20": "trang tạo ticket [Dữ liệu]",
    "/customer/support/new/?department=Technical&subject=%5BHi%E1%BB%87u%20n%C4%83ng%5D%20": "trang tạo ticket [Hiệu năng]",
    "/customer/support/new/?department=Technical&subject=%5BSecurity%5D%20": "trang tạo ticket [Bảo mật]",
    "/customer/support/new/?department=Technical&subject=%5BAccessibility%5D%20": "trang tạo ticket [Trợ năng]",
    "/customer/support/new/?department=Technical&subject=%5BData%5D%20": "trang tạo ticket [Dữ liệu]",
    "/customer/support/new/?department=Billing&subject=%5BTranh%20ch%E1%BA%A5p%5D%20": "trang tạo ticket [Tranh chấp]",
    "/customer/support/new/?department=Billing&subject=%5BDispute%5D%20": "trang tạo ticket [Dispute]",
    "/customer/support/new/?department=Billing&subject=%5BTu%E1%BB%95i%5D%20": "trang tạo ticket [Tuổi]",
    "/customer/support/new/?department=Billing&subject=%5BAge%5D%20": "trang tạo ticket [Age]",
    "/customer/support/new/?department=Other&subject=%5BB%E1%BA%A3n%20quy%E1%BB%81n%5D%20": "trang tạo ticket [Bản quyền]",
    "/customer/support/new/?department=Other&subject=%5BCopyright%5D%20": "trang tạo ticket [Copyright]",
    "/customer/support/new/?department=Technical&subject=%5BPerformance%5D%20": "trang tạo ticket [Hiệu năng]"
  },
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
        ],
        "bullets": [
          "Bảo mật tài khoản: Micahost chưa có xác thực hai lớp bằng ứng dụng xác thực (TOTP) hay mã khôi phục để khách hàng tự bật cho từng tài khoản, và chưa gửi email cảnh báo đăng nhập mới. Mật khẩu mới dài 8–128 ký tự, được băm một chiều bằng Argon2id; đăng nhập, đăng ký và quên mật khẩu có giới hạn số lần thử, kèm kiểm tra chống bot khi hệ thống đã bật. Phiên đăng nhập kéo dài tối đa 7 ngày; khách hàng xem phiên đang hoạt động và lịch sử đăng nhập trong trang tài khoản, đăng xuất được từng thiết bị khác hoặc mọi thiết bị khác, và đổi mật khẩu sẽ đăng xuất các phiên khác. Micahost có thể bật mã OTP 6 chữ số qua email cho mọi tài khoản khi đăng nhập (hết hạn theo cấu hình, mặc định 10 phút) — cài đặt toàn hệ thống, không phải tùy chọn riêng từng tài khoản; khi đang bật, đăng ký mới cũng phải nhập mã OTP gửi tới email đó. Riêng tài khoản quản trị/nhân sự của Micahost luôn phải qua OTP qua email trước khi vào khu vực quản trị, bất kể công tắc toàn hệ thống, và lần đầu phải hoàn tất đăng ký xác thực email bằng mã đó. Đăng ký bằng email/mật khẩu chưa bắt xác minh email trước khi dùng; liên kết đặt lại mật khẩu chỉ gửi tới email tài khoản, hiệu lực 30 phút, dùng một lần và đặt lại xong mọi phiên cũ bị đăng xuất. Mất quyền vào hộp thư tài khoản thì Micahost chưa công bố quy trình khôi phục thay thế, và panel chưa có nút tự xóa tài khoản hay xuất toàn bộ dữ liệu tài khoản. Khách hàng không chia sẻ mật khẩu, mã OTP hay liên kết đặt lại với bất kỳ ai, kể cả người tự xưng là hỗ trợ.",
          "Độ tuổi và phụ huynh: Micahost hiện chưa công bố độ tuổi tối thiểu để đăng ký hay mua dịch vụ, không hỏi ngày sinh, không kiểm tra tuổi và không xin xác nhận đồng ý của cha mẹ hay người giám hộ khi đăng ký, đặt hàng hay thanh toán; Micahost cũng chưa có nhãn phân loại độ tuổi cho từng game hay kiểm soát của phụ huynh. Chủ tài khoản chịu trách nhiệm về mọi thao tác bằng tài khoản của mình, gồm ví và hóa đơn, kể cả khi người trả tiền là người khác.",
          "Phụ huynh hoặc người giám hộ muốn yêu cầu dừng dịch vụ, khóa tài khoản của con hoặc xét hoàn tiền thì gửi ticket phòng Thanh toán tại /customer/support/new/?department=Billing&subject=%5BTu%E1%BB%95i%5D%20 (cần đăng nhập bằng tài khoản đó) hoặc email hỗ trợ nếu trang liên hệ đang hiện địa chỉ. Micahost chưa công bố quy trình đóng/xóa tài khoản theo yêu cầu phụ huynh hay danh sách giấy tờ cố định, phải xác minh trước khi khóa tài khoản hay hoàn tiền cho người không phải chủ tài khoản, và hoàn tiền vẫn theo chính sách hoàn tiền. Đừng gửi mật khẩu, mã OTP, mã PIN hay giấy tờ tùy thân khi chưa được yêu cầu. Chi tiết ở /faq/#faq-q34.",
        ]
      },
      {
        "title": "2. Thanh toán và thời hạn hóa đơn",
        "paragraphs": [
          "Micahost hỗ trợ thanh toán VNĐ qua chuyển khoản ngân hàng VietQR (SePay), ví Micahost và các phương thức đang mở trên hệ thống (thẻ cào, PayPal hoặc crypto khi được bật; phương thức khả dụng hiện rõ trước khi thanh toán)."
        ],
        "bullets": [
          "Hóa đơn chưa thanh toán quá hạn hiển thị trên trang chi tiết sẽ tự động hết hiệu lực.",
          "Chuyển khoản VietQR đúng nội dung được đối soát tự động khi ngân hàng báo về, rồi dịch vụ vào hàng chờ cấp phát. Chuyển thiếu: khoản đã nhận được cộng dồn cho hóa đơn, trả bù phần còn thiếu bằng cùng nội dung trước hạn hiển thị trên hóa đơn; nếu hóa đơn hết hiệu lực trước khi trả bù, khoản đã nhận được cộng vào ví Micahost. Chuyển thừa, hoặc tiền về cho hóa đơn đã thanh toán/đã hủy/hết hiệu lực: phần tiền đó được cộng vào ví Micahost. Sai nội dung chuyển khoản: khoản tiền vào hàng đối soát của Micahost thay vì mất im lặng; mở ticket tại /customer/support/new/ ghi số hóa đơn, mã giao dịch, số tiền và thời gian chuyển để được đối soát tay.",
          "Nâng cấp gói tháng: dịch vụ tháng đang hoạt động và còn hạn nâng lên gói cao hơn cùng game/runtime và cùng khu vực ngay trong khu vực khách hàng (nâng cấp không đổi game/runtime, không cài lại). Gói code Free đã hết hạn hoặc tạm ngưng do quá hạn vẫn nâng tại chỗ lên gói trả tiền để giữ workspace, tính đủ kỳ trả tiền đầu tiên và ngày hết hạn tính lại từ khi thanh toán; tạm ngưng vì lý do khác thì không nâng được. Số tiền bù là chênh lệch giá giữa hai gói tính theo số ngày còn lại của kỳ hiện tại (đã gồm giảm giá theo kỳ nếu có), làm tròn nghìn, tối thiểu 1.000đ; panel hiện số tiền trước khi tạo hóa đơn. World, dữ liệu, địa chỉ server và ngày hết hạn giữ nguyên; từ kỳ gia hạn tiếp theo tính giá gói mới. Chỉ nâng lên, chưa hỗ trợ hạ cấp giữa kỳ; gói trả theo giờ chơi và buổi chơi không dùng đường nâng cấp này (đổi gói bằng cách chọn gói khác khi đặt buổi/thuê mới). Nếu dịch vụ hết hạn hoặc bị tạm ngưng trước khi hóa đơn nâng cấp được thanh toán, hoặc quota gói tháng đầy khi thanh toán, hoặc dịch vụ đã gia hạn thêm hoặc đổi gói trước khi hóa đơn nâng cấp được thanh toán (số tiền bù không còn khớp số ngày còn lại), khoản đã trả được cộng vào ví Micahost thay vì áp nâng cấp — tạo hóa đơn nâng cấp mới theo số ngày còn lại.",
          "Các gói đặt trước ghi rõ thời gian dự kiến giao máy chủ trước khi bạn xác nhận đặt mua.",
          "Giá, thuế, phí và chứng từ: giá niêm yết và tổng trên hóa đơn là số tiền khách hàng trả; Micahost không cộng thêm thuế GTGT (VAT) hay phí thanh toán vào tổng khi thanh toán bằng VietQR hoặc số dư ví. Phí cài đặt (nếu gói có) hiện riêng trong tóm tắt đặt hàng, tính một lần ở đơn đầu và không tính lại khi gia hạn; mã giảm giá áp dụng trên giá gói, không áp dụng trên phí cài đặt; mỗi đơn nhập tối đa một mã, mã ưu đãi tháng đầu chỉ giảm phần tháng đầu theo điều kiện hiện ở trang đặt hàng và không áp dụng cho gia hạn, nâng cấp, buổi chơi, gói buổi, gói trả theo giờ chơi hay gói miễn phí. Micahost hiện chưa có chương trình giới thiệu bạn bè, affiliate/hoa hồng hay tích điểm thành viên; link mời chia tiền buổi, link đánh thức và mã chia sẻ recipe không tạo thưởng cho người gửi. Nạp ví bằng thẻ cào (khi mở) ghi nhận một phần mệnh giá theo % hiện trong trang ví trước khi gửi thẻ; thanh toán PayPal (khi mở) có thể gồm phí cổng theo % hiện trên hóa đơn trước khi xác nhận; thanh toán crypto (khi mở) có thể gồm phí quy đổi theo % hiện trên hóa đơn, đã tính vào số coin phải gửi. Chứng từ trong khu vực khách hàng là biên nhận thanh toán nội bộ của Micahost, không phải hóa đơn GTGT; Micahost hiện chưa xuất hóa đơn GTGT/hóa đơn điện tử thuế, kể cả qua ticket yêu cầu."
        ]
      },
      {
        "title": "3. Quy định sử dụng hợp lệ",
        "paragraphs": [
          "Nghiêm cấm sử dụng hạ tầng Micahost cho các hành vi vi phạm pháp luật hoặc gây ảnh hưởng đến tài nguyên dùng chung."
        ],
        "bullets": [
          "Cấm tuyệt đối: tấn công DDoS/DoS, quét cổng trái phép, dò mật khẩu (brute-force/credential stuffing), spam, lừa đảo (phishing), phát tán mã độc/botnet, đào tiền ảo, chạy proxy mở/Tor relay hay phát tán tệp, nội dung vi phạm pháp luật hoặc bản quyền, và lạm dụng tài nguyên (CPU, đĩa, băng thông) làm ảnh hưởng node dùng chung hay khách hàng khác. Khách hàng chịu trách nhiệm về nội dung và lưu lượng phát sinh từ dịch vụ của mình, kể cả khi do người được cấp quyền trong game, plugin/mod hay mã nguồn khách hàng tự cài gây ra.",
          "Báo lỗ hổng bảo mật: gửi ticket phòng Kỹ thuật với tiêu đề bắt đầu bằng [Bảo mật] hoặc email hỗ trợ nếu trang liên hệ đang hiện địa chỉ (cách báo đầy đủ ở /faq/#faq-q27). Micahost chưa có ngoại lệ nghiên cứu thiện chí (safe harbor), phạm vi kiểm thử được phép, chương trình thưởng lỗ hổng hay hộp thư security@ riêng, nên các mục cấm ở trên vẫn áp dụng nguyên vẹn: không quét cổng trái phép, dò mật khẩu hay tấn công DDoS/DoS, không truy cập dữ liệu của người khác, chỉ mô tả bước tái hiện trên tài khoản hay server của chính bạn, không dán mật khẩu/token/dữ liệu của khách hàng khác vào báo cáo và đừng công bố chi tiết lỗ hổng trước khi Micahost xác nhận đã sửa. Việc gửi một báo cáo thiện chí qua các kênh trên không tự nó bị coi là vi phạm mục này; báo cáo hiện không có thưởng tiền.",
          "Báo cáo bản quyền: nội dung vi phạm bản quyền trên dịch vụ của khách hàng bị cấm ở mục này và khách hàng chịu trách nhiệm về nội dung đó. Chủ quyền hoặc người được ủy quyền báo cáo qua ticket phòng Khác tại /customer/support/new/?department=Other&subject=%5BB%E1%BA%A3n%20quy%E1%BB%81n%5D%20 (cần tài khoản Micahost) hoặc email hỗ trợ nếu trang liên hệ đang hiện địa chỉ, ghi tác phẩm, bằng chứng quyền, địa chỉ chính xác của nội dung bị báo và thông tin liên hệ.",
          "Micahost chưa đăng ký đại diện DMCA (designated agent) với Văn phòng Bản quyền Hoa Kỳ, chưa có hộp thư bản quyền riêng, form gỡ nội dung, form phản đối (counter-notice), cam kết thời gian gỡ hay chính sách tài khoản tái phạm với số lần cố định. Báo cáo được xem xét thủ công và xử lý theo mức độ, tái phạm như đoạn xử lý vi phạm ở mục này; chi tiết ở /faq/#faq-q35.",
          "Xử lý vi phạm và kháng cáo: tùy mức độ và tái phạm, Micahost ghi nhận báo cáo/cảnh báo, tạm ngưng dịch vụ, chấm dứt dịch vụ hoặc khóa tài khoản; hành vi đang gây hại hoặc vi phạm nặng có thể bị tạm ngưng ngay mà không cần cảnh báo trước, và Micahost không cam kết một thang cảnh báo cố định cho mọi trường hợp. Gói code/bot có giám sát tự động: CPU ghim ở trần gói liên tục (nghi đào coin) chỉ tạo báo cáo chờ người xem xét, không tự khóa tài khoản; vượt trần egress hoặc crash-loop thì container bị bóp tốc độ hoặc dừng và lý do được ghi trong panel. Khi dịch vụ bị tạm ngưng vì vi phạm, lý do hiện ở trang dịch vụ và Micahost gửi email tới email tài khoản; dữ liệu giữ nguyên trong lúc tạm ngưng. Khách hàng kháng cáo bằng ticket trong khu vực khách hàng (chọn dịch vụ liên quan, ghi thời gian và giải trình/phần đã khắc phục); tài khoản đã bị khóa không đăng nhập hay tạo ticket được thì gửi email hỗ trợ từ chính email tài khoản, chỉ khi trang liên hệ đang hiện địa chỉ email — chưa hiện nghĩa là chưa mở email hỗ trợ. Micahost chưa có form kháng cáo riêng hay cam kết thời gian trả lời riêng cho kháng cáo; ticket được xử lý trong giờ hỗ trợ ghi ở trang liên hệ. Nếu Micahost xác nhận việc tạm ngưng chưa đúng hoặc nguyên nhân đã được khắc phục, dịch vụ được mở lại nếu chưa hết hạn và không còn lý do giữ khác.",
          "Dịch vụ bị chấm dứt do vi phạm không được hoàn chi phí kỳ đã dùng (kể cả cửa sổ hoàn 72 giờ của đơn đầu, xem chính sách hoàn tiền), không thuộc cửa sổ xuất file .micasnap ở mục 4 và Micahost không cam kết khôi phục dữ liệu sau khi chấm dứt; hãy tự sao lưu dữ liệu quan trọng ra ngoài trước. Dịch vụ game/code đang tạm ngưng (kể cả tạm ngưng vì vi phạm) vẫn xuất file .micasnap được nếu panel/node hỗ trợ và còn trong cửa sổ tải ở mục 4.",
          "Tài khoản và quyền quản lý: panel chỉ dành cho chủ tài khoản — Micahost chưa có người dùng phụ hay phân quyền panel cho người khác. Khách hàng không chia sẻ mật khẩu; mọi thao tác thực hiện bằng tài khoản được coi là của chủ tài khoản, gồm cả thao tác trên ví và hóa đơn. Quyền trong game (ví dụ OP) do chủ server cấp trong game và không phải quyền panel. Link đánh thức cho bạn bè (server bật tự ngủ) chỉ đánh thức server, không cấp quyền panel, và hết hạn sau 30 ngày; giờ chơi phát sinh từ link trừ vào ví chủ server theo cài đặt trần trong panel (trần mặc định, trần chủ tự đặt, hoặc không trần nếu chủ đã bỏ trần), và chủ server đổi hoặc thu hồi link trong panel bất cứ lúc nào. Chuyển nhượng và chủ sở hữu: Micahost chưa có nút hay quy trình công bố để chuyển dịch vụ/kỳ hạn còn lại sang tài khoản khác, tặng/bán lại dịch vụ, gộp hai tài khoản hay chuyển số dư ví sang tài khoản khác, và không cam kết thực hiện chuyển nhượng qua ticket; khách hàng không dựa vào chuyển nhượng khi mua kỳ dài, nạp ví hay thỏa thuận bán lại. Trang tài khoản chỉ tự đổi tên hiển thị và mật khẩu, chưa có form tự đổi email đăng nhập; yêu cầu đổi email qua ticket từ chính tài khoản đang đăng nhập phải chờ Micahost xác minh danh tính/chủ sở hữu và không được cam kết trước, đổi xong các phiên đăng nhập cũ bị đăng xuất và email mới chưa coi là đã xác minh. Đổi email là đổi chủ toàn bộ tài khoản (mọi dịch vụ, ví, hóa đơn), không phải chuyển riêng một dịch vụ.",
          "Mạng, ping và tấn công từ bên thứ ba: gói ghi khu vực Singapore thì máy đặt ở Singapore, ping từ Việt Nam ước tính khoảng 30–50ms (chưa đo trên node thật, tùy nhà mạng/tuyến từng người chơi); Micahost không cam kết ping trong nước hay mức ping cụ thể. Khu vực ghi trên gói khi đặt là khu vực cấp phát; gói ghi khu vực khác Singapore thì ping theo khu vực đó. Micahost chưa công bố hay cam kết lớp chống DDoS riêng gồm sẵn cho mọi gói/game/cổng — mức lọc tấn công (nếu có) phụ thuộc node, nhà cung cấp hạ tầng và cấu hình theo game/cổng khi vận hành thật. Tấn công từ bên thứ ba có thể gây chậm hoặc gián đoạn dịch vụ; khách hàng báo qua ticket kèm thời gian, game và địa chỉ server để Micahost kiểm tra, và bồi thường gián đoạn (nếu có) xét theo trang SLA hiện hành."
        ]
      },
      {
        "title": "4. Sao lưu, xuất dữ liệu và hết hạn thuê",
        "paragraphs": [
          "Khách hàng chủ động sao lưu dữ liệu quan trọng ra ngoài máy chủ định kỳ, đặc biệt với các gói VPS không sử dụng RAID.",
          "Với server game, chủ dịch vụ xuất được toàn bộ server thành một file .micasnap trong panel (world và cấu hình; plugin/mod cài qua panel được ghi lại để tải lại từ Modrinth khi nhập; tệp và khóa bí mật bị loại hoặc che; jar tự tải tay không nằm trong file và panel báo rõ trước khi xuất). File nhập lại được vào dịch vụ cùng egg đã thanh toán thuộc tài khoản nhập file (Minecraft còn phải khớp phiên bản/loader), nên chủ server có thể đưa file cho người khác tự mua dịch vụ trong tài khoản của họ để nhập dữ liệu; file chỉ mang dữ liệu/cấu hình trong bản chụp, không mang kỳ hạn còn lại, số dư ví, hóa đơn, địa chỉ, subdomain, link đánh thức hay quyền panel."
        ],
        "bullets": [
          "Server game và code/bot đang hoạt động trên node hỗ trợ sao lưu tệp (panel báo rõ nếu dịch vụ chưa hỗ trợ) được sao lưu tự động mỗi 24 giờ theo thư mục save của egg (code/bot: thư mục data/), giữ 3 bản gần nhất; khách hàng tạo thêm bản thủ công theo số slot của gói, tải xuống hoặc khôi phục trong panel (khôi phục dừng server, tạo bản an toàn trước khi ghi đè và để server ở trạng thái dừng). Sao lưu là tiện ích vận hành, không phải cam kết không mất dữ liệu: bản tự động có thể chậm khi server ngủ dài (tối đa khoảng 3 ngày), và dịch vụ đang tạm ngưng/hết hạn không tạo bản tự động mới — hãy tự giữ bản .micasnap hoặc bản tải xuống của world quan trọng.",
          "Chuyển đến Micahost: chủ dịch vụ Minecraft Java đang hoạt động trên node Mica Agent nhập được world .zip từ host cũ trong panel (file chứa thư mục world có level.dat; chỉ dữ liệu world được nhập; plugin/mod/jar/script nằm ngoài thư mục world bị bỏ qua, còn jar/script/thực thi nằm trong thư mục world khiến toàn bộ file bị từ chối; datapack trong world là dữ liệu world nên được giữ và function của datapack sẽ chạy khi world nạp, vì vậy chỉ nhập world từ nguồn tin cậy; Micahost hiện tóm tắt để xác nhận, tạo bản sao lưu an toàn trước khi thay và để server dừng sau khi nhập). Địa chỉ subdomain miễn phí: khi hệ thống bật tên miền game và DNS, mỗi server game dài hạn (không gồm buổi chơi theo giờ) đang hoạt động còn hạn trên 7 ngày nhận một địa chỉ dễ nhớ trong panel (Minecraft Java vào không cần cổng nhờ bản ghi SRV; đánh thức server đang ngủ khi vào game chỉ khi hệ thống bật đánh thức tự động, chưa bật thì cần đánh thức trước); đổi tên chờ 24 giờ, tên cũ/tên đã giải phóng được giữ chỗ 14 ngày, dịch vụ chấm dứt thì địa chỉ bị giải phóng. Panel hiện rõ khi tính năng chưa bật — chưa bật thì chưa hứa địa chỉ.",
          "Gia hạn gói tháng (game/code, không gồm buổi chơi và gói trả theo giờ chơi): với dịch vụ đang hoạt động, hóa đơn gia hạn được tự tạo trước ngày hết hạn (mặc định 7 ngày, trừ khi khách hàng tắt tự tạo hóa đơn trong trang dịch vụ) và Micahost gửi email báo; khách hàng cũng tạo hóa đơn gia hạn chủ động bất kỳ lúc nào khi dịch vụ còn đủ điều kiện gia hạn, kỳ mới cộng dồn vào ngày hết hạn hiện tại nên không mất ngày đã trả. Micahost không tự trừ ví hay ngân hàng cho hóa đơn gia hạn — hóa đơn chỉ được thanh toán khi khách hàng tự trả bằng số dư ví hoặc VietQR (gói trả theo giờ chơi trừ ví theo mục 6). Gia hạn dịch vụ đã hết hạn tính kỳ mới từ thời điểm thanh toán và khôi phục dịch vụ tạm ngưng do quá hạn, không khôi phục dịch vụ tạm ngưng vì lý do khác (nếu quota gói tháng game đã đầy khi thanh toán, khoản đã trả được cộng vào ví và khách hàng vào danh sách chờ). Gói tháng Web/VPS cùng mốc hóa đơn/ân hạn trên nhưng không có cửa sổ .micasnap/chấm dứt 7 ngày dưới đây; gia hạn khi tạm ngưng do quá hạn khôi phục dịch vụ, dữ liệu giữ nguyên trong lúc tạm ngưng.",
          "Email và thông báo: việc tài khoản/dịch vụ (tạo hóa đơn, thanh toán, cấp phát xong, gia hạn/tạm ngưng/chấm dứt, vi phạm, ticket, buổi sắp hết giờ, waitlist/đăng ký quan tâm) báo qua email giao dịch song ngữ Việt–Anh tới đúng email tài khoản; Micahost chưa có trang tùy chọn thông báo để tắt từng loại, chọn ngôn ngữ email hay thêm người nhận phụ, chưa gửi cảnh báo qua Discord/Telegram/SMS/push và chưa gửi email marketing/newsletter. Cấp phát thất bại, crash, sao lưu, đầy đĩa, đăng nhập mới và sự cố/bảo trì toàn hệ thống không có email riêng; trạng thái/lý do hiện trong tài khoản/panel. Việc gửi phụ thuộc SMTP đã cấu hình — chưa cấu hình hoặc SMTP lỗi thì email không được gửi và không tự gửi lại (riêng báo waitlist/đăng ký quan tâm ghi mock/pending thử lại ở lượt sau khi còn giữ slot/quan tâm), và Micahost chưa cam kết SPF/DKIM/DMARC hay vào hộp thư chính; khách hàng tự kiểm tra trạng thái trong tài khoản/panel thay vì chỉ chờ email.",
          "Chưa thanh toán sau ngày hết hạn (ân hạn mặc định 24 giờ): dịch vụ game/code tạm ngưng, dữ liệu giữ nguyên và Micahost gửi email báo tạm ngưng. Khách hàng có mặc định 7 ngày kể từ ngày hết hạn để xuất file .micasnap (nếu panel/node hỗ trợ .micasnap; panel báo rõ nếu chưa hỗ trợ) hoặc gia hạn khôi phục trước khi dịch vụ bị chấm dứt; nếu ân hạn tạm ngưng dài hơn cửa sổ này, cửa sổ tính từ lúc tạm ngưng. Sau mốc đó Micahost không cam kết khôi phục dữ liệu. Dịch vụ bị chấm dứt do vi phạm (mục 3) không thuộc cửa sổ xuất file này.",
          "Lưu giữ và xóa dữ liệu sau chấm dứt: khi dịch vụ game/code bị chấm dứt (hết cửa sổ 7 ngày ở trên hoặc chấm dứt do vi phạm ở mục 3), container bị dừng, địa chỉ IP/subdomain được giải phóng, bản sao lưu quản lý không tải xuống được nữa và bị xóa ở lượt dọn định kỳ, container và tệp trên node cũng bị xóa ở lượt dọn định kỳ sau chấm dứt (node không liên lạc được thì thử lại ở các lượt sau) và Micahost không cam kết khôi phục dữ liệu sau chấm dứt — hãy xuất file .micasnap hoặc tải bản sao lưu/world ra ngoài trước. Buổi chơi theo giờ: hết buổi, world được giữ 24 giờ để đánh thức cộng thêm 7 ngày lưu giữ, sau đó container và world bị xóa. Panel chưa có nút tự xóa tài khoản hay xuất toàn bộ dữ liệu tài khoản, và Micahost chưa công bố quy trình hay thời hạn xóa tài khoản qua ticket (chi tiết lưu giữ nhật ký ở Chính sách bảo mật mục 3).",
          "Truy cập tệp, cơ sở dữ liệu và cổng phụ (server game): tệp quản lý qua trình quản lý tệp trong panel (xem, sửa, tải lên, đổi tên, xóa tệp và thư mục), mỗi tệp tải lên tối đa 64 MB (tối đa 30 tệp và 256 MB/10 phút), trình sửa tệp mở được tệp tối đa 1 MB; trên một số node, quản lý tệp cần server đang chạy (server đang ngủ/dừng thì đánh thức/bật trước, panel báo rõ); Micahost chưa cấp đăng nhập FTP/SFTP cho server game (mục SFTP trong panel dành cho VPS/hosting có SSH). Gói game không kèm cơ sở dữ liệu MySQL; dữ liệu plugin dạng tệp/SQLite trong thư mục server là tệp của khách hàng như các tệp khác. Cổng chính và cổng phụ công khai theo egg được mở sẵn và ghi trong panel; cổng quản trị của egg (RCON/telnet/txAdmin…) không mở public; cổng ngoài egg không tự mở được trong panel — khách hàng gửi yêu cầu hỗ trợ và chỉ dựa vào cổng phụ ngoài egg khi Micahost đã xác nhận.",
          "Phiên bản, loại server và đổi game (server game): phiên bản và loại server/loader được đặt theo cấu hình gói, egg hoặc công thức cộng đồng khi cấp phát. Panel chưa có chức năng tự đổi phiên bản, đổi loại server/loader, cài lại sạch hay đổi dịch vụ đang chạy sang game khác; Micahost không cam kết thực hiện các thay đổi đó cho dịch vụ đang chạy, và khách hàng chỉ dựa vào một thay đổi như vậy khi Micahost đã xác nhận trước. Plugin, mod và modpack trong panel lọc theo phiên bản/loader đang cấp; khách hàng tự kiểm tra tương thích của plugin/mod/world cần dùng trước khi mua. Hạ phiên bản Minecraft cho world đã mở ở phiên bản mới hơn có thể khiến world không mở được hoặc hỏng dữ liệu.",
          "Slot người chơi, vCPU và RAM (server game): Micahost không bán slot người chơi riêng và không đặt trần slot theo gói; số người tối đa do cấu hình game/server quyết định, một số game có giới hạn riêng của game, mặc định từng game ghi ở trang game và panel chưa có chỗ sửa biến khởi động. Không có trần slot theo gói không phải cam kết về số người chơi chạy mượt hay TPS: hiệu năng phụ thuộc CPU, RAM, đĩa của gói, plugin/mod, cấu hình khoảng cách hiển thị/mô phỏng và hoạt động trong world. vCPU trên gói là trần quota CPU của container, không phải core vật lý riêng hay core ghim riêng, và Micahost không công bố model/xung nhịp CPU theo gói trừ khi trang gói ghi rõ. RAM trên gói là giới hạn tổng của container, không gồm swap cộng thêm và không phải riêng heap của Java; vượt giới hạn RAM có thể khiến server bị hệ thống dừng. Tên preset/gợi ý quy mô người chơi chỉ là hướng dẫn chọn gói.",
          "Dung lượng đĩa (server game và code/tool): đĩa ghi trên gói là trần dung lượng cố định theo gói, không phải không giới hạn; world, tệp server, plugin/mod và log trong thư mục server cùng tính vào trần đó. Bản sao lưu quản lý có hạn mức riêng, không tính vào đĩa của server. Đầy đĩa, server có thể không lưu được world hay tệp mới và ghi/tải tệp qua trình quản lý tệp của panel bị từ chối khi vượt trần. Micahost không công bố loại ổ (NVMe/SSD) hay tốc độ đọc/ghi theo gói trừ khi trang gói ghi rõ, và không cam kết một mức tốc độ đĩa cụ thể.",
          "Băng thông và lưu lượng (server game và code/tool): gói game không bán trần lưu lượng theo gói và Micahost không tính phí vượt lưu lượng theo GB, nhưng băng thông không phải không giới hạn — các server dùng chung đường truyền của node, nhà cung cấp hạ tầng có thể đặt quota lưu lượng ra cho cả node và bóp băng thông của node khi vượt quota, khi đó mọi server trên node có thể chậm hơn. Micahost không công bố tốc độ cổng theo gói trừ khi trang gói ghi rõ và không cam kết một mức tốc độ mạng cụ thể. Dùng dịch vụ để phát tán tệp, làm proxy/VPN, quét cổng, spam hay tấn công bị xử lý theo mục 3. Gói code/bot có trần egress theo gói (Free 2 Mbps và 10 GB/tháng; gói trả tiền 5–50 Mbps và 50–600 GB/tháng): panel hiện mức đã dùng, từ 80% trần có cảnh báo, vượt 100% tốc độ egress bị bóp xuống 1 Mbps tới kỳ sau nếu node đã bật giới hạn tốc độ, chưa bật thì container có thể bị dừng để bảo vệ node.",
          "Địa chỉ IP và cổng (server game): server dùng địa chỉ IP/host dùng chung của node kèm cổng chính được hệ thống cấp, hiển thị dạng host:cổng trong panel; đây không phải IP riêng và không phải cổng mặc định của game (ví dụ Minecraft Java không mặc định là 25565, Bedrock không mặc định là 19132). Micahost hiện không bán addon IP riêng hay cổng mặc định cho server game và khách hàng không chọn được số cổng. Địa chỉ giữ nguyên khi khởi động lại, khi server ngủ/thức và khi nâng gói tại chỗ; nếu container phải tạo lại hoặc server chuyển node, host/cổng có thể thay đổi và panel hiển thị địa chỉ mới — khách hàng tự cập nhật địa chỉ đã chia sẻ cho người chơi, trừ khi dùng subdomain miễn phí ở trên (khi hệ thống bật tên miền game và DNS, bản ghi được đồng bộ theo địa chỉ mới; Minecraft Java vào không cần cổng nhờ SRV, game khác kể cả Bedrock vẫn nhập tên kèm cổng). Micahost không cam kết địa chỉ IPv6 riêng cho server game. Buổi chơi theo giờ dùng địa chỉ cấp cho buổi đó.",
          "Cập nhật game và bảo trì (server game): server được cài một lần khi cấp phát theo phiên bản của gói, egg hoặc công thức; Micahost không tự cập nhật phiên bản game và khởi động lại không cài lại hay nâng phiên bản. Khi nhà phát hành ra bản mới (ví dụ Rust force wipe hằng tháng, hoặc client tự cập nhật lên bản mới hơn server), server cũ có thể không vào được nữa cho tới khi được cập nhật; panel chưa có chức năng tự cập nhật game, khách hàng sao lưu trước rồi gửi yêu cầu hỗ trợ và chỉ dựa vào việc cập nhật khi Micahost đã xác nhận. Plugin, mod và modpack cài qua panel có kiểm tra bản mới và cập nhật một chạm trong panel (khởi động lại server để áp dụng); tương thích của plugin/mod/world sau cập nhật do khách hàng kiểm tra. Micahost chưa có khung giờ bảo trì cố định hay cam kết báo trước một số giờ cụ thể cho panel/node và không có lịch khởi động lại định kỳ cho server game; bảo trì có thông báo trước không tính vào downtime theo trang SLA. Server đang chạy bị crash hoặc node khởi động lại thì server tự bật lại; server đang ngủ, đang dừng, hết buổi, tạm ngưng hay hết hạn không tự thức vì việc này, và crash lặp liên tục có thể bị giữ dừng."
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
          "Gói trả theo giờ chơi chỉ tính tiền khi server thức, theo block 15 phút (hoặc block 1 phút nếu chủ server chọn, làm tròn lên từng phút), trừ vào ví Micahost. Mỗi lần thức tính tối thiểu 15 phút (một block 15 phút, hoặc 15 block 1 phút). Tổng tiền giờ chơi và phí giữ world trong 30 ngày lăn không vượt trần ghi trên gói; chạm trần của gói thì ngừng tính tiền và chơi tiếp. Trần ngân sách do chủ server tự đặt thì khác: chạm trần tự đặt, server sẽ ngủ và không đánh thức được cho tới khi chủ server nâng trần hoặc chi tiêu trong cửa sổ 30 ngày giảm xuống dưới trần. Server tự ngủ khi trống người chơi theo cơ chế ghi trên thẻ game."
        ],
        "bullets": [
          "Khi server ngủ, phí giữ world tính theo mức tháng ghi trên gói nhưng trừ theo ngày: mỗi ngày ngủ đã bắt đầu trừ 1/30 mức tháng (làm tròn lên), riêng phần ngày lẻ cuối không quá 1 giờ khi đánh thức thì không tính nên ngủ ngắn không mất phí này. Phí được miễn cho các ngày tính sau khi số giờ thức trong 30 ngày lăn đạt mức ghi trên gói; ngày đã trừ trước khi đạt mức miễn không hoàn lại.",
          "Chủ server chịu trách nhiệm giữ số dư ví đủ cho giờ chơi; link đánh thức công khai tính tiền giờ chơi vào ví chủ server theo cài đặt trần trong panel của chủ server."
        ]
      },
      {
        "title": "7. Gói code/bot",
        "paragraphs": [
          "Gói code/bot chạy trong container có trần CPU, RAM, đĩa, băng thông ra (egress) và số tiến trình theo gói; không có quyền root. Panel chưa có form để khách tự khai token/biến môi trường bí mật; giá trị bí mật đã lưu phía hệ thống được che khi hiển thị, không ghi vào log hay bản sao lưu, và khách hàng không gửi token qua chat, email hay ticket. Chỉ thư mục data/ trong workspace được sao lưu; tệp bạn tự ghi ngoài data/ — kể cả tệp chứa token — không nằm trong bản sao lưu, hãy tự giữ bản riêng. Vượt trần thì tiến trình bị giới hạn; hành vi lạm dụng (đào coin, spam, tấn công) bị xử lý theo mục 3.",
          "Tệp code/bot chỉ quản lý trong trình quản lý tệp của panel (chưa có đăng nhập FTP/SFTP, mỗi tệp tải lên tối đa 64 MB, tối đa 30 tệp và 256 MB/10 phút; trình sửa tệp mở được tệp tối đa 1 MB); trên một số node, quản lý tệp cần server đang chạy. Gói code không kèm MySQL. Bot/cron không mở cổng vào, app/worker mở đúng 1 cổng HTTP; cổng thêm không tự mở được trong panel — khách hàng gửi yêu cầu hỗ trợ và chỉ dựa vào cổng thêm khi Micahost đã xác nhận."
        ]
      },
      {
        "title": "8. Ví Micahost",
        "paragraphs": [
          "Số dư ví dùng để trả dịch vụ tại Micahost (hóa đơn, buổi chơi, giờ chơi). Khuyến mãi nạp ví (nếu có) được cộng thành số dư và ghi rõ trước khi nạp; tặng thêm khi nạp chỉ áp dụng theo kênh và mốc hiện ở trang ví (hiện tại: nạp VietQR đạt mốc), nạp thẻ cào ghi nhận một phần mệnh giá và không kèm tặng thêm nạp VietQR, khoản bạn bè trả phần chia buổi cũng không được tặng thêm nạp ví. Số dư ví không rút thành tiền mặt, trừ các trường hợp hoàn tiền theo chính sách hoàn tiền, và không chuyển hay tặng sang tài khoản khác được; số dư chỉ dùng trả dịch vụ của chính tài khoản đó."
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
    "lead": "Micahost thu thập tối thiểu dữ liệu cần thiết và bảo vệ thông tin tài khoản theo mặc định. Không cookie phân tích hay quảng cáo nên không có banner xin phép cookie — bảng cookie ở mục 5.",
    "sections": [
      {
        "title": "1. Dữ liệu thu thập",
        "paragraphs": [
          "Micahost thu thập thông tin cần để cấp phát dịch vụ, đối soát thanh toán và hỗ trợ kỹ thuật: email, tên hiển thị, lịch sử hóa đơn/đơn hàng, sổ cái ví, khóa SSH công khai bạn tự tải lên, lịch sử đăng nhập (địa chỉ IP, trình duyệt/thiết bị, thời gian), nội dung ticket hỗ trợ bạn gửi, thông tin tài khoản ngân hàng bạn cung cấp trong ticket khi yêu cầu hoàn qua ngân hàng, cùng tên hiển thị và khoản trả của khách mời buổi chơi qua link chia tiền, dữ liệu giao dịch cổng thanh toán báo về (nội dung/mô tả chuyển khoản, số tài khoản nhận, mã tham chiếu; với PayPal gồm thông tin người trả trong dữ liệu xác nhận thanh toán), và dữ liệu đo thiết bị/trình duyệt trong khu vực khách hàng/quản trị sau khi đăng nhập (kích thước màn hình/khung nhìn, đường dẫn trang, địa chỉ IP, trình duyệt, gắn với tài khoản của bạn) để kiểm tra giao diện trên thiết bị thật — chi tiết ở mục 5.",
          "Dữ liệu trẻ em và độ tuổi: đăng ký không hỏi ngày sinh hay tuổi, nên Micahost không biết tài khoản nào thuộc về người chưa thành niên.",
          "Micahost chưa có quy trình riêng cho dữ liệu trẻ em, đồng ý của cha mẹ/người giám hộ hay yêu cầu của phụ huynh về dữ liệu của con ngoài đường ticket/email ở /faq/#faq-q34. Đừng gửi giấy tờ tùy thân của trẻ, mật khẩu hay mã OTP vào ticket khi chưa được yêu cầu."
        ]
      },
      {
        "title": "2. Bảo mật thông tin",
        "paragraphs": [
          "Mật khẩu được băm một chiều bằng Argon2id (Micahost không lưu mật khẩu gốc); phiên đăng nhập dùng cookie HTTP-only, kéo dài tối đa 7 ngày, và lịch sử đăng nhập (IP, trình duyệt/thiết bị, thời gian) được lưu để khách hàng xem trong trang tài khoản — Micahost chưa gửi email cảnh báo đăng nhập mới và chưa có xác thực hai lớp bằng ứng dụng xác thực (TOTP) cho từng tài khoản. Panel chưa có form tự khai token/biến bí mật; giá trị bí mật đã lưu phía hệ thống được che khi hiển thị và không ghi vào log hay bản sao lưu; chỉ thư mục data/ trong workspace được sao lưu, tệp ngoài data/ thì không. Khóa kết nối hạ tầng được mã hóa khi lưu trữ, chỉ nằm phía máy chủ và không gửi về trình duyệt."
        ]
      },
      {
        "id": "retention",
        "navLabel": "Lưu giữ & xóa",
        "title": "3. Lưu giữ, xóa và xuất dữ liệu",
        "paragraphs": [
          "Dữ liệu server game/code gói tháng: tạm ngưng do quá hạn thì dữ liệu giữ nguyên; mặc định 7 ngày kể từ ngày hết hạn để gia hạn khôi phục hoặc xuất file .micasnap (nếu panel/node hỗ trợ), sau mốc đó dịch vụ bị chấm dứt — container bị dừng, địa chỉ IP/subdomain được giải phóng, bản sao lưu quản lý không tải xuống được nữa và bị xóa ở lượt dọn định kỳ, container và tệp trên node cũng bị xóa ở lượt dọn định kỳ sau chấm dứt (node không liên lạc được thì thử lại ở các lượt sau), và Micahost không cam kết khôi phục dữ liệu.",
          "Chấm dứt do vi phạm hoặc theo yêu cầu hủy đã xác nhận không có cửa sổ xuất này và container/tệp cũng bị xóa ở lượt dọn sau chấm dứt.",
          "Buổi chơi theo giờ: hết buổi, world được giữ 24 giờ để đánh thức cộng thêm 7 ngày lưu giữ, sau đó container và world bị xóa.",
          "Web/VPS không có cửa sổ chấm dứt 7 ngày; dữ liệu giữ nguyên trong lúc tạm ngưng do quá hạn và Micahost chưa công bố mốc tự động xóa dữ liệu Web/VPS.",
          "Xuất dữ liệu hiện có gồm xuất file .micasnap, tải bản sao lưu xuống và tải tệp qua trình quản lý tệp trong panel khi dịch vụ còn đủ điều kiện truy cập; panel chưa có nút xuất toàn bộ dữ liệu tài khoản hay nút tự xóa tài khoản, và Micahost chưa công bố quy trình hay thời hạn xóa tài khoản qua ticket.",
          "Nhật ký vận hành tự dọn theo mốc: lịch sử đăng nhập và nhật ký email sau 180 ngày, nhật ký kiểm toán quản trị sau 730 ngày, dữ liệu đo thiết bị/trình duyệt sau 90 ngày. Dữ liệu webhook gốc của cổng thanh toán (gồm thông tin người chuyển/người trả mà cổng báo về) được xóa sau 180 ngày, chỉ giữ dòng sổ cái giao dịch; hóa đơn, sổ cái ví và nội dung ticket chưa có mốc tự động xóa được công bố."
        ]
      },
      {
        "id": "sharing",
        "navLabel": "Bên thứ ba & DPA",
        "title": "4. Chia sẻ với bên thứ ba",
        "paragraphs": [
          "Micahost không bán dữ liệu khách hàng. Micahost chưa công bố danh sách subprocessor nêu tên từng nhà cung cấp kèm mục đích, loại dữ liệu và nơi xử lý, chưa có DPA mẫu để ký và chưa cam kết báo trước khi thêm hoặc thay nhà cung cấp — xem /faq/#faq-q29. Muốn hỏi bên nào áp dụng cho dịch vụ của mình, gửi ticket tại /customer/support/new/?department=Technical&subject=%5BD%E1%BB%AF%20li%E1%BB%87u%5D%20 (link đã điền sẵn phòng Kỹ thuật và thẻ [Dữ liệu]; ghi dịch vụ liên quan, đừng dán mật khẩu hay token).",
          "Nhóm bên có thể nhận dữ liệu, tùy cấu hình đang bật và lựa chọn của bạn — không phải bên nào cũng áp dụng cho mọi tài khoản:"
        ],
        "bullets": [
          "Hạ tầng node: nhà cung cấp hạ tầng của node theo khu vực ghi trên gói — server, world, file và cấu hình của bạn chạy và lưu trên máy đó; khi tạo VPS, khóa SSH công khai và hostname được gửi tới panel hạ tầng.",
          "Thanh toán: cổng thanh toán đã cấu hình khi bạn chọn phương thức đó — cổng gạch thẻ cào nhận số serial và mã PIN của thẻ cùng nhà mạng và mệnh giá để gạch thẻ (Micahost chỉ lưu bản băm và 4 ký tự cuối), PayPal và cổng crypto NOWPayments nhận số tiền, mã hóa đơn và tên sản phẩm/dịch vụ ghi trên hóa đơn, còn VietQR/SePay thì ngân hàng và SePay báo giao dịch về Micahost kèm nội dung chuyển khoản bạn ghi (Micahost không gửi dữ liệu tài khoản của bạn cho SePay).",
          "Email: nhà cung cấp SMTP nhận địa chỉ email nhận thư cùng tiêu đề và nội dung email Micahost gửi cho bạn (gồm số hóa đơn, tên dịch vụ và link đặt lại mật khẩu/xác thực khi có).",
          "Chống bot: Cloudflare Turnstile khi chống bot đang bật — trình duyệt của bạn kết nối thẳng tới Cloudflare nên họ thấy địa chỉ IP và thông tin trình duyệt của bạn, và Micahost gửi token kiểm tra kèm địa chỉ IP để xác minh.",
          "Tên miền phụ: khi bạn dùng subdomain của Micahost, bản ghi DNS được tạo qua Cloudflare DNS (bản ghi trỏ tới địa chỉ và cổng server, kèm mã dịch vụ trong ghi chú bản ghi).",
          "Đăng nhập ngoài: Discord hoặc Google khi bạn tự chọn đăng nhập bằng tài khoản của họ (Micahost chỉ xin email đã xác thực và tên hiển thị, họ xử lý việc đăng nhập theo chính sách của họ).",
          "Plugin/mod và công thức: Modrinth khi bạn tìm, cài hoặc kiểm tra cập nhật plugin/mod qua panel (từ khóa tìm kiếm, phiên bản game/loader và mã dự án được gửi từ máy chủ Micahost — trình duyệt của bạn không gọi thẳng CDN của Modrinth), Hangar của PaperMC khi kiểm tra cập nhật plugin cài từ nguồn cũ hoặc cài công thức đã đăng còn ghim nguồn Hangar, và máy chủ chứa file của URL HTTPS công khai nếu công thức dùng nguồn URL.",
          "Tải phần mềm server: máy chủ của nhà phát hành game, CDN và registry container khi node tải phần mềm server (ví dụ Paper, Purpur, Fabric/Forge, Factorio, Steam) hoặc image container (họ thấy địa chỉ IP của node và phần mềm, phiên bản hay image được tải).",
          "Hosting web: panel DirectAdmin khi bạn dùng hosting web (email của bạn, tên miền và mật khẩu khởi tạo của tài khoản hosting).",
          "Thông báo đánh thức: Discord khi Micahost bật thông báo đánh thức server tự ngủ qua webhook (tên server và nguồn đánh thức được gửi vào kênh Discord do Micahost cấu hình — đây là webhook vận hành của Micahost, khách không tự cấu hình được webhook).",
          "Proxy website: nếu Micahost đặt website sau proxy của Cloudflare, lưu lượng truy cập website cũng đi qua Cloudflare.",
          "Sao lưu ngoài: bản sao lưu (file nén thư mục data/) chỉ được copy tới đích ngoài đĩa panel khi Micahost cấu hình sao lưu offsite; đích đó hiện chưa được nêu tên công khai."
        ]
      },
      {
        "id": "cookies",
        "navLabel": "Cookie & đo lường",
        "title": "5. Cookie, bộ nhớ trình duyệt và đo lường",
        "paragraphs": [
          "Micahost không chạy cookie phân tích hay quảng cáo, không gắn Google Analytics, pixel quảng cáo hay script theo dõi của bên thứ ba, nên không hiện banner xin phép cookie. Cookie hiện có chỉ để giữ đăng nhập, nhớ ngôn ngữ và kiểu giao diện bạn tự chọn, và bảo vệ đăng nhập qua nhà cung cấp ngoài. Nếu sau này thêm phân tích hay quảng cáo, Micahost sẽ xin phép trước khi bật."
        ],
        "table": {
          "head": ["Tên cookie", "Dùng để", "Thời hạn"],
          "rows": [
            ["__Host-micahost_session", "Giữ đăng nhập (HttpOnly, SameSite=Lax, Secure trên https; bản chạy http nội bộ tên micahost_session)", "Tối đa 7 ngày"],
            ["micahost_lang", "Ngôn ngữ bạn chọn: tiếng Việt hoặc English (SameSite=Lax)", "1 năm"],
            ["micahost_ui_mode", "Kiểu giao diện panel bạn chọn (SameSite=Lax)", "1 năm"],
            ["__Host-micahost_oauth_state, __Host-micahost_oauth_next", "Chống giả mạo và nhớ trang quay lại khi đăng nhập bằng nhà cung cấp ngoài (HttpOnly, SameSite=Lax, Secure trên https; bản chạy http nội bộ tên micahost_oauth_state/micahost_oauth_next)", "10 phút"]
          ]
        },
        "bullets": [
          "Bộ nhớ trên máy bạn (localStorage): lựa chọn đặt hàng, số tiền nạp ví, công thức egg và lựa chọn buổi chơi được nhớ 30 ngày, tách theo tài khoản; tùy chọn giao diện (che email, thu gọn thanh bên, huy hiệu đã xem, nhóm menu) và khóa khách mời chia tiền giữ tới khi bạn xóa dữ liệu trang. Các giá trị này nằm trên máy bạn và không dùng để theo dõi quảng cáo.",
          "Bộ nhớ theo tab (sessionStorage): tên đăng nhập/email vừa nhập ở form đăng nhập (không bao giờ lưu mật khẩu), vị trí cuộn và mốc kiểm tra cập nhật plugin/mod; đóng tab là mất.",
          "Font chữ tự lưu trên máy chủ Micahost; ảnh plugin/mod từ Modrinth đi qua máy chủ Micahost, trình duyệt của bạn không gọi thẳng CDN của Modrinth; mã QR thanh toán tạo phía máy chủ.",
          "Ngoại lệ bên ngoài: khi bật chống bot, trang đăng nhập/đăng ký/quên mật khẩu tải script Cloudflare Turnstile; khi bạn chọn đăng nhập qua nhà cung cấp ngoài (như Discord/Google) hoặc trả qua PayPal, bạn được chuyển sang trang của họ và họ đặt cookie riêng theo chính sách của họ.",
          "Đo thiết bị: chỉ trong khu vực khách hàng/quản trị sau khi đăng nhập, Micahost ghi kích thước màn hình/khung nhìn, mật độ điểm ảnh, cảm ứng, hướng màn hình, đường dẫn trang đã bỏ số id và đoạn giống token, địa chỉ IP, trình duyệt và tài khoản của bạn, giữ 90 ngày để kiểm tra giao diện trên thiết bị thật. Dữ liệu này không gửi cho bên thứ ba và không dùng cho quảng cáo; chưa có nút tắt riêng — chặn bằng trình duyệt hay tiện ích chặn theo dõi thì panel vẫn dùng bình thường.",
          "Xóa cookie: đăng xuất sẽ xóa cookie đăng nhập và xóa tên đăng nhập đã nhớ trong tab đó; chặn cookie đăng nhập thì không đăng nhập được. Xóa micahost_lang hay micahost_ui_mode thì giao diện về mặc định tiếng Việt và kiểu giao diện mặc định."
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
    "lead": "Đơn đầu: yêu cầu hoàn trong 72 giờ, không cần lý do. Lỗi thuộc về Micahost: yêu cầu trong 7 ngày.",
    "sections": [
      {
        "title": "1. Hoàn tiền 72 giờ đơn đầu + lỗi hệ thống (7 ngày)",
        "paragraphs": [
          "Đơn đầu tiên: yêu cầu trong vòng 72 giờ kể từ khi thanh toán, không cần lý do, được hoàn về ví Micahost toàn bộ số đã trả trừ phần đã dùng (buổi đã chơi không hoàn; gói buổi đã dùng một phần chỉ hoàn phần chưa dùng theo giá/buổi đã trả). Riêng lỗi thuộc về hệ thống, khách hàng được yêu cầu trong vòng 7 ngày kể từ khi thanh toán, hoàn về ví Micahost hoặc tài khoản ngân hàng:"
        ],
        "bullets": [
          "Không thể khởi tạo hoặc bàn giao máy chủ đúng thời gian cam kết.",
          "Cấu hình bàn giao sai lệch so với gói đã đặt và không khắc phục được.",
          "Chuyển khoản dư hoặc trùng lặp hóa đơn (chỉ hoàn lại phần tiền chênh lệch sau khi đối soát, không hoàn toàn bộ hóa đơn)."
        ]
      },
      {
        "title": "2. Trường hợp không hỗ trợ hoàn tiền",
        "paragraphs": [
          "Ngoài các trường hợp ở mục 1 và mục 5 Điều khoản (phần gói buổi chưa dùng hoàn trước hạn gói; buổi hủy trước khi bắt đầu hoàn khoản đã trả), không áp dụng hoàn tiền khi khách hàng tự đổi ý sau khi dịch vụ đã được kích hoạt đúng cam kết, hoặc dịch vụ bị tạm ngưng, chấm dứt hay tài khoản bị khóa do vi phạm Điều khoản sử dụng — trường hợp vi phạm không được hoàn kể cả trong cửa sổ 72 giờ của đơn đầu (kháng cáo theo Điều khoản mục 3). Số dư ví đã nạp không rút lại thành tiền mặt; hoàn tiền đơn đầu ghi vào ví Micahost."
        ]
      },
      {
        "title": "3. Thời gian xử lý",
        "paragraphs": [
          "Cách yêu cầu: đăng nhập, mở ticket tại /customer/support/new/ và ghi số hóa đơn của đơn cần hoàn. Mốc 72 giờ và mốc 7 ngày tính từ thời điểm thanh toán của hóa đơn đó; ticket gửi trong mốc này vẫn được tính dù xử lý xong sau mốc. Gói buổi không có hóa đơn: hoàn phần chưa dùng ngay tại /customer/sessions/ trước hạn gói, không cần ticket. Hoàn về ví Micahost được xử lý sau khi ticket được xác nhận; kỳ dịch vụ của hóa đơn được hoàn bị thu hồi và dịch vụ của đơn được hoàn sẽ dừng nếu không còn thời gian đã thanh toán — hãy tải dữ liệu/world cần giữ trước khi gửi ticket. Hoàn qua chuyển khoản ngân hàng (trường hợp lỗi hệ thống ở mục 1): ghi thông tin tài khoản nhận trong ticket, Micahost chuyển trong 1–3 ngày làm việc kể từ khi ticket được xác nhận."
        ]
      },
      {
        "title": "4. Tranh chấp qua ngân hàng hoặc PayPal (chargeback)",
        "paragraphs": [
          "Tranh chấp (chargeback) là khi bạn nhờ ngân hàng hoặc PayPal xem lại một giao dịch và lấy tiền về. Trước khi mở tranh chấp, hãy mở ticket phòng Thanh toán tại /customer/support/new/?department=Billing&subject=%5BTranh%20ch%E1%BA%A5p%5D%20 để Micahost đối soát trước; trường hợp thuộc mục 1 được xử lý hoàn tiền theo chính sách này, không phải chờ ngân hàng/PayPal quyết định case.",
          "Đã mở tranh chấp rồi vẫn gửi ticket như trên, kèm mã case, ngày mở và hạn phản hồi mà ngân hàng/PayPal ghi (nếu có).",
          "Micahost chưa có chính sách chargeback riêng: chưa công bố phí tranh chấp, thời gian xử lý hay hậu quả cố định. Hệ thống chưa tự khóa tài khoản, dừng dịch vụ hay trừ số dư ví chỉ vì có tranh chấp — sự kiện tranh chấp/hoàn tiền/đảo tiền từ PayPal chỉ được ghi vào hàng đối soát để admin xem thủ công. Chi tiết theo kênh thanh toán ở /faq/#faq-q33."
        ],
        "bullets": [
          "Ghi trong ticket: số hóa đơn, số tiền, ngày thanh toán, kênh thanh toán và lý do bạn cho là sai.",
          "Đừng dán mật khẩu, mã OTP, mã PIN thẻ cào hay số thẻ đầy đủ vào ticket."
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
          "Micahost đặt mục tiêu độ sẵn sàng hạ tầng mạng và máy chủ đạt 99,5%/tháng cho các dịch vụ đang hoạt động. Đây là mục tiêu vận hành, chưa phải số liệu đã đo: Micahost chưa kiểm tra uptime theo thời gian thực (xem trang trạng thái).",
          "Trang trạng thái hiện cấu hình hiện tại (gói mở bán, node bật/tạm dừng trong cấu hình) kèm cảnh báo agent không phản hồi ở lần kiểm tra nội bộ gần nhất, không hiện phần trăm uptime đã đo, lịch sử sự cố hay đăng ký nhận thông báo sự cố/bảo trì; Micahost chưa có đo uptime tự động công bố cho từng dịch vụ/khu vực và chưa cam kết báo bảo trì trước một số giờ cố định. Việc xét bồi thường ở mục 2 là thủ công qua ticket, đối chiếu nhật ký vận hành của Micahost, không tự động theo số đo uptime công khai."
        ]
      },
      {
        "title": "2. Bồi thường bằng số dư ví khi gián đoạn ngoài kế hoạch",
        "paragraphs": [
          "Nếu thời gian gián đoạn ngoài kế hoạch vượt ngưỡng mục tiêu, bạn có thể mở ticket tại /customer/support/new/ trong vòng 30 ngày sau tháng bị ảnh hưởng, ghi dịch vụ và tháng cần xét, để nhận bồi thường cộng vào số dư ví. Micahost đối chiếu nhật ký vận hành của mình; bồi thường ghi vào ví sau khi ticket được xác nhận:"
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
          "Không tính vào thời gian downtime đối với bảo trì có thông báo trước, lỗi do ứng dụng/hệ điều hành khách tự cài đặt, hoặc sự cố bất khả kháng từ nhà mạng tuyến quốc tế. Tấn công từ bên thứ ba không tự động bị loại trừ: thời gian gián đoạn do tấn công (kể cả khi nhà cung cấp hạ tầng lọc/chặn lưu lượng để giảm thiểu) vẫn tính vào downtime, trừ phần thuộc sự cố bất khả kháng từ nhà mạng tuyến quốc tế nêu trên."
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
          "Micahost chưa có kho kiến thức, bài hướng dẫn từng bước theo game, video hướng dẫn hay cộng đồng Discord/forum công khai để hỏi đáp; tự tra cứu hiện có mục /faq/ và /services/#guide. Khách hàng đã đăng nhập có thể tạo ticket trong khu vực khách hàng và chọn dịch vụ liên quan; nếu cần kiểm tra hóa đơn, hãy ghi số hóa đơn trong nội dung ticket.",
          "Báo lỗ hổng bảo mật: Micahost chưa có hộp thư security@ riêng, file /.well-known/security.txt hay chương trình thưởng lỗ hổng (bug bounty). Hãy gửi ticket tại /customer/support/new/?department=Technical&subject=%5BB%E1%BA%A3o%20m%E1%BA%ADt%5D%20 (link đã điền sẵn phòng Kỹ thuật và thẻ [Bảo mật]; thêm khu vực ngắn gọn sau thẻ), chi tiết để trong nội dung ticket (hoặc email hỗ trợ ở mục dưới nếu đang hiện), ghi đường dẫn bị ảnh hưởng, bước tái hiện trên tài khoản của chính bạn và ảnh hưởng bạn thấy; đừng dán mật khẩu, token hay dữ liệu của khách hàng khác, và đừng công bố chi tiết trước khi Micahost xác nhận đã sửa. Chưa có phòng hay đội bảo mật riêng nên nhân viên hỗ trợ có quyền xử lý ticket đều xem được báo cáo; tài khoản bị khóa không tạo ticket được. Cách báo đầy đủ ở /faq/#faq-q27.",
          "Rào cản trợ năng: Micahost chưa có tuyên bố trợ năng riêng, chưa khẳng định đạt WCAG và chưa có hộp thư trợ năng riêng. Nếu bàn phím, trình đọc màn hình hay công nghệ hỗ trợ khác không dùng được ở trang nào, hãy gửi ticket tại /customer/support/new/?department=Technical&subject=%5BTr%E1%BB%A3%20n%C4%83ng%5D%20 (link đã điền sẵn phòng Kỹ thuật và thẻ [Trợ năng]; thêm trang bị chặn sau thẻ) hoặc email hỗ trợ ở mục dưới nếu đang hiện, ghi trang bị chặn, thiết bị/trình duyệt, công nghệ hỗ trợ bạn dùng, bước đã thử và việc bạn không làm được; đừng dán mật khẩu hay token; chi tiết ở /faq/#faq-q28.",
          "Bên thứ ba, subprocessor và DPA: Micahost chưa có danh sách subprocessor công khai nêu tên từng nhà cung cấp, chưa có DPA mẫu để ký và chưa có hộp thư hay đội pháp lý riêng. Muốn biết bên nào áp dụng cho dịch vụ của mình, hãy gửi ticket tại /customer/support/new/?department=Technical&subject=%5BD%E1%BB%AF%20li%E1%BB%87u%5D%20 (link đã điền sẵn phòng Kỹ thuật và thẻ [Dữ liệu]; thêm dịch vụ hoặc câu hỏi ngắn sau thẻ) hoặc email hỗ trợ ở mục dưới nếu đang hiện, ghi dịch vụ/gói và khu vực, bạn cần gì (bên nào áp dụng, danh sách nêu tên hay DPA) và loại dữ liệu bạn định đưa lên; đừng dán mật khẩu, token hay dữ liệu của khách hàng khác; chi tiết ở /faq/#faq-q29.",
          "Tranh chấp thanh toán (chargeback): trước khi mở tranh chấp qua ngân hàng hoặc PayPal, hãy gửi ticket phòng Thanh toán tại /customer/support/new/?department=Billing&subject=%5BTranh%20ch%E1%BA%A5p%5D%20 (link đã điền sẵn thẻ [Tranh chấp]; ghi số hóa đơn, số tiền, ngày và kênh thanh toán). Đã mở tranh chấp rồi vẫn gửi ticket kèm mã case. Micahost chưa tự khóa tài khoản hay trừ số dư ví chỉ vì có tranh chấp; chi tiết ở /faq/#faq-q33.",
          "Độ tuổi và phụ huynh: Micahost chưa công bố độ tuổi tối thiểu, không kiểm tra tuổi và không xin đồng ý của cha mẹ/người giám hộ khi đăng ký hay thanh toán. Chủ tài khoản chịu trách nhiệm về mọi thao tác bằng tài khoản của mình.",
          "Phụ huynh hoặc người giám hộ muốn yêu cầu dừng dịch vụ, khóa tài khoản của con hoặc xét hoàn tiền, hãy gửi ticket phòng Thanh toán tại /customer/support/new/?department=Billing&subject=%5BTu%E1%BB%95i%5D%20 (link đã điền sẵn thẻ [Tuổi]; cần đăng nhập bằng tài khoản đó, ghi email/tên đăng nhập, số hóa đơn, số tiền, ngày, kênh thanh toán và yêu cầu cụ thể). Không đăng nhập được thì chỉ dùng email hỗ trợ ở mục dưới nếu đang hiện địa chỉ. Đừng gửi mật khẩu, mã OTP, mã PIN hay giấy tờ tùy thân khi chưa được yêu cầu. Micahost chưa công bố quy trình đóng/xóa tài khoản theo yêu cầu phụ huynh; chi tiết ở /faq/#faq-q34.",
          "Bản quyền và DMCA: Micahost chưa đăng ký đại diện DMCA (designated agent) với Văn phòng Bản quyền Hoa Kỳ, chưa có hộp thư bản quyền riêng, form gỡ nội dung, form phản đối (counter-notice) hay cam kết thời gian gỡ.",
          "Nội dung trên server của khách vi phạm quyền của bạn thì báo qua ticket phòng Khác tại /customer/support/new/?department=Other&subject=%5BB%E1%BA%A3n%20quy%E1%BB%81n%5D%20 (link đã điền sẵn thẻ [Bản quyền]; cần tài khoản Micahost) hoặc email hỗ trợ ở mục dưới nếu đang hiện địa chỉ.",
          "Trong ticket [Bản quyền] ghi tác phẩm, bằng chứng quyền, địa chỉ chính xác của nội dung bị báo (link, host:cổng/subdomain, tên world/plugin/modpack/file), thời gian bạn thấy nội dung và thông tin liên hệ; đừng gửi mật khẩu hay token. Báo cáo được xem xét thủ công trong giờ hỗ trợ, chưa có thời gian trả lời riêng; chi tiết ở /faq/#faq-q35."
        ],
        "bullets": [
          "/customer/support/new/",
          "/status/"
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
