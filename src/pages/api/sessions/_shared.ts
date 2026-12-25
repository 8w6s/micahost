import { RateLimiter } from '../../../../server/rate-limit';
import type { RentalSessionView } from '../../../../server/session-rental';

const limiter = new RateLimiter();

/** Giới hạn theo tài khoản cho từng loại thao tác buổi chơi. */
export function sessionRateLimited(accountId: number, action: string): boolean {
  const limits: Record<string, [number, number]> = {
    create: [10, 60 * 60 * 1000],
    join: [30, 60 * 60 * 1000],
    action: [60, 60 * 60 * 1000],
  };
  const [limit, windowMs] = limits[action] ?? limits.action;
  return !limiter.allow(`rental-session:${action}:${accountId}`, limit, windowMs);
}

const ERROR_MESSAGES: Record<string, [number, string]> = {
  'session not found': [404, 'Không tìm thấy buổi chơi.'],
  'invite not found': [404, 'Mã mời không tồn tại.'],
  'host only': [403, 'Chỉ chủ buổi mới làm được việc này.'],
  'session not collecting': [409, 'Buổi chơi không còn trong giai đoạn gom tiền.'],
  'session not active': [409, 'Buổi chơi chưa bắt đầu hoặc đã kết thúc.'],
  'session full': [409, 'Buổi chơi đã đủ người.'],
  'already paid': [409, 'Bạn đã trả phần của mình rồi.'],
  'payment syncing': [409, 'Khoản chuyển khoản đang được xác nhận, chờ một chút rồi tải lại trang.'],
  'member not payable': [409, 'Phần chia này không còn thanh toán được.'],
  'member not found': [404, 'Không tìm thấy thành viên.'],
  'host cannot leave': [409, 'Chủ buổi không rời buổi được, hãy huỷ buổi thay thế.'],
  'paid member cannot leave': [409, 'Đã trả tiền thì không rời buổi được.'],
  'insufficient balance': [402, 'Số dư ví không đủ. Nạp thêm vào ví hoặc quét VietQR phần của bạn.'],
  'checkout unavailable': [503, 'Thanh toán VietQR chưa sẵn sàng, hãy trả bằng số dư ví.'],
  'product unavailable': [400, 'Gói game này chưa mở thuê theo buổi.'],
  'too many collecting sessions': [429, 'Bạn đang có quá nhiều buổi chờ gom tiền. Huỷ bớt rồi tạo lại.'],
  'invalid duration': [400, 'Số giờ chơi phải từ 1 đến 12.'],
  'invalid split count': [400, 'Số người chia phải từ 1 đến 10.'],
  'invalid title': [400, 'Tên buổi chơi không hợp lệ.'],
};

export function sessionErrorResponse(error: unknown): Response {
  const message = error instanceof Error ? error.message : '';
  const mapped = ERROR_MESSAGES[message];
  if (mapped) return Response.json({ error: mapped[1] }, { status: mapped[0] });
  console.error('rental-session api error', error);
  return Response.json({ error: 'Có lỗi xảy ra, thử lại sau.' }, { status: 500 });
}

export function serializeSessionView(view: RentalSessionView) {
  const { session, members } = view;
  return {
    id: session.id,
    title: session.title,
    product_name: session.product_name,
    cpu: session.cpu,
    ram: session.ram,
    disk: session.disk,
    location: session.location,
    duration_hours: session.duration_hours,
    split_count: session.split_count,
    total_amount: session.total_amount,
    status: session.status,
    invite_code: session.invite_code,
    service_id: session.service_id,
    service_status: view.service_status,
    collect_deadline_at: session.collect_deadline_at,
    starts_at: session.starts_at,
    ends_at: session.ends_at,
    created_at: session.created_at,
    paid_total: view.paid_total,
    remaining_amount: view.remaining_amount,
    is_host: view.is_host,
    my_share: view.my_member
      ? {
          amount: view.my_member.share_amount,
          paid_amount: view.my_member.paid_amount,
          status: view.my_member.status,
          invoice_id: view.my_member.invoice_id,
        }
      : null,
    members: members.map((member) => ({
      id: member.id,
      display_name: member.display_name,
      is_host: member.is_host === 1,
      share_amount: member.share_amount,
      paid_amount: member.paid_amount,
      status: member.status,
      is_me: view.my_member?.id === member.id,
    })),
  };
}
