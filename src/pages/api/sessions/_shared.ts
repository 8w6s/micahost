import { createHash } from 'node:crypto';
import { RateLimiter } from '../../../../server/rate-limit';
import type { RentalSessionView, SessionBundle } from '../../../../server/session-rental';
import { apiError, type ApiErrorCode } from '../../../lib/api-error';
import { clientIpOf } from '../../../lib/client-ip';

const limiter = new RateLimiter();

/** Giới hạn theo tài khoản cho từng loại thao tác buổi chơi. */
export function sessionRateLimited(accountId: number, action: string): boolean {
  const limits: Record<string, [number, number]> = {
    create: [10, 60 * 60 * 1000],
    join: [30, 60 * 60 * 1000],
    preview: [30, 60 * 60 * 1000],
    action: [60, 60 * 60 * 1000],
    bundle: [20, 60 * 60 * 1000],
  };
  const [limit, windowMs] = (Object.hasOwn(limits, action) ? limits[action] : undefined) ?? limits.action;
  return !limiter.allow(`rental-session:${action}:${accountId}`, limit, windowMs);
}

const ERROR_MESSAGES: Record<string, [number, ApiErrorCode]> = {
  'session not found': [404, 'session not found'],
  'invite not found': [404, 'invite not found'],
  'host only': [403, 'host only'],
  'session not collecting': [409, 'session not collecting'],
  'session not active': [409, 'session not active'],
  'service suspended': [409, 'session not active'],
  'session full': [409, 'session full'],
  'already paid': [409, 'already paid'],
  'payment syncing': [409, 'payment syncing'],
  'member not payable': [409, 'member not payable'],
  'member not found': [404, 'member not found'],
  'host cannot leave': [409, 'host cannot leave'],
  'paid member cannot leave': [409, 'paid member cannot leave'],
  'insufficient balance': [402, 'insufficient balance'],
  'checkout unavailable': [503, 'checkout unavailable'],
  'product unavailable': [400, 'session product unavailable'],
  'game licensing hold': [400, 'session product unavailable'],
  'too many collecting sessions': [429, 'too many collecting sessions'],
  'too many active sessions': [429, 'too many active sessions'],
  'idempotency conflict': [409, 'idempotency conflict'],
  'idempotency in progress': [409, 'idempotency in progress'],
  'invalid idempotency key': [400, 'invalid idempotency key'],
  'invalid duration': [400, 'invalid duration'],
  'invalid split count': [400, 'invalid split count'],
  'invalid title': [400, 'invalid title'],
  'invalid bundle pack': [400, 'invalid bundle pack'],
  'bundle not found': [404, 'bundle not found'],
  'bundle not active': [409, 'bundle not active'],
  'bundle exhausted': [409, 'bundle exhausted'],
  'too many bundles': [429, 'too many bundles'],
  'bundle session covered': [409, 'bundle session covered'],
  'guest link invalid': [404, 'guest link invalid'],
  'invalid guest name': [400, 'invalid guest name'],
  'invalid guest key': [400, 'invalid guest key'],
  'guest payment limit': [429, 'guest payment limit'],
  'session fully paid': [409, 'session fully paid'],
  'invalid location': [400, 'invalid location'],
};

/**
 * IP khách cho rate-limit trang công khai. B1: dùng chung clientIpOf
 * (MICAHOST_TRUST_PROXY sau Caddy + MICAHOST_TRUST_CLOUDFLARE) — bản cũ
 * chỉ nhìn socket nên sau Caddy mọi khách chung một bucket toàn cục.
 */
export function guestClientIp(context: { clientAddress: string }, request: Request): string {
  return clientIpOf({ clientAddress: context.clientAddress, request });
}

/** B6: body JSON phải là plain object (null/mảng/số/chuỗi -> 400, không 500). */
export function sessionBodyObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** B6: số nguyên thật từ JSON — boolean/chuỗi không bị ép thành số giờ/tiền. */
export function sessionBodyInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : null;
}

/**
 * Rate-limit khách mời theo IP (không có tài khoản để khoá theo user):
 * xem trang/poll thoải mái hơn, tạo QR chặt hơn. Khoá riêng từng IP nên
 * một người spam không khoá được khách khác.
 */
export function guestRateLimited(ip: string, action: 'view' | 'pay' | 'status', token = ''): boolean {
  // hunt16: payment-status polling (every 5s for a 30-min QR = 360 hits)
  // must not burn the 240/h page-view bucket, or the poll starts 429ing
  // ~20 minutes in and a paid guest is told "not yet". Status gets its
  // own bucket keyed by IP + token hash, sized for the poll cadence.
  // Bughunt43: status is keyed by IP+token, so guests behind one NAT IP
  // share the bucket — 3 guests polling every 5s burned 900/h in
  // ~25 minutes, before their 30-minute QRs expired. 3600/h fits a
  // group of five pollers on one IP.
  const limits = { view: [240, 60 * 60 * 1000], pay: [15, 60 * 60 * 1000], status: [3600, 60 * 60 * 1000] } as const;
  const [limit, windowMs] = limits[action];
  /* B2: bucket IP thuần trần cao chạy song song với bucket IP+token —
     xoay token liên tục không thoát được giới hạn theo IP. Trần đủ cho
     ~25 khách cùng NAT poll 5 giây/lần trong một giờ. */
  if (action === 'status' && !limiter.allow(`rental-guest:status-ip:${ip}`, 20_000, windowMs)) {
    return true;
  }
  const suffix = action === 'status'
    ? `:${createHash('sha256').update(token).digest('hex').slice(0, 16)}`
    : '';
  return !limiter.allow(`rental-guest:${action}:${ip}${suffix}`, limit, windowMs);
}

export function serializeBundle(bundle: SessionBundle) {
  return {
    id: bundle.id,
    product_id: bundle.product_id,
    product_name: bundle.product_name,
    version_label: bundle.version_label,
    cpu: bundle.cpu,
    ram: bundle.ram,
    disk: bundle.disk,
    location: bundle.location,
    session_hours: bundle.session_hours,
    sessions_total: bundle.sessions_total,
    sessions_used: bundle.sessions_used,
    sessions_remaining: Math.max(0, bundle.sessions_total - bundle.sessions_used),
    list_per_session: bundle.list_per_session,
    price_per_session: bundle.price_per_session,
    price_paid: bundle.price_paid,
    status: bundle.status,
    expires_at: bundle.expires_at,
    created_at: bundle.created_at,
  };
}

export function sessionErrorResponse(error: unknown): Response {
  const message = error instanceof Error ? error.message : '';
  const mapped = Object.hasOwn(ERROR_MESSAGES, message) ? ERROR_MESSAGES[message] : undefined;
  if (mapped) return apiError(mapped[1], mapped[0]);
  // Bughunt45: stock refusal carries the region in the message.
  if (message.startsWith('location out of stock')) {
    return apiError('location out of stock', 409);
  }
  console.error('rental-session api error', error);
  return apiError('generic', 500);
}

export function serializeSessionView(view: RentalSessionView) {
  const { session, members } = view;
  return {
    id: session.id,
    title: session.title,
    product_name: session.product_name,
    version_label: view.version_label,
    cpu: session.cpu,
    ram: session.ram,
    disk: session.disk,
    location: session.location,
    duration_hours: session.duration_hours,
    split_count: session.split_count,
    total_amount: session.total_amount,
    status: session.status,
    // Bughunt42: invite code is the host's to share/rotate; members
    // already joined and do not need it re-served.
    invite_code: view.is_host ? session.invite_code : null,
    service_id: session.service_id,
    service_status: view.service_status,
    collect_deadline_at: session.collect_deadline_at,
    starts_at: session.starts_at,
    ends_at: session.ends_at,
    created_at: session.created_at,
    paid_total: view.paid_total,
    guest_paid_total: view.guest_paid_total,
    guest_payments: view.guest_payments
      .filter((payment) => payment.status === 'credited')
      .map((payment) => ({
        display_name: payment.display_name || 'Khách mời',
        amount: payment.amount,
        credited_at: payment.credited_at,
      })),
    bundle_id: session.bundle_id,
    has_guest_link: view.has_guest_link,
    service_address: view.service_address,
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
