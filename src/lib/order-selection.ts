/**
 * Chọn gói từ deep link /order/?type=&plan= (UX audit M4).
 *
 * Trước đây plan chỉ được tìm trong tab `type` yêu cầu: link thiếu `type`
 * hoặc trỏ tới gói nháp/chưa mở bán đều âm thầm rơi về gói đầu tiên của
 * tab mặc định, giá/cấu hình nhảy khác hẳn trang nguồn mà không giải thích.
 * Hàm này giữ đúng gói trong link khi còn đặt được (suy ra tab từ gói),
 * và báo rõ khi gói không còn khả dụng để UI hiện thông báo thay vì
 * thay gói lặng lẽ.
 */
export type OrderPlanType = 'hosting' | 'vps' | 'game' | 'code';

export type OrderSelectionNotice =
  | 'none'
  | 'type-inferred'
  | 'type-switched'
  | 'plan-unavailable';

export interface OrderSelection {
  planType: OrderPlanType;
  /** Gói được chọn; null khi tab không có gói nào. */
  planId: string | null;
  notice: OrderSelectionNotice;
}

const ORDER_PLAN_TYPES: OrderPlanType[] = ['hosting', 'vps', 'game', 'code'];

export function resolveOrderSelection(input: {
  requestedType: string;
  requestedPlanId: string;
  groups: Record<OrderPlanType, string[]>;
  defaultType: OrderPlanType;
  vpsEnabled: boolean;
}): OrderSelection {
  const { requestedType, requestedPlanId, groups, defaultType, vpsEnabled } = input;
  const validType = ORDER_PLAN_TYPES.includes(requestedType as OrderPlanType)
    && (vpsEnabled || requestedType !== 'vps')
    ? (requestedType as OrderPlanType)
    : null;

  if (requestedPlanId) {
    const foundType = ORDER_PLAN_TYPES.find(
      (type) => (vpsEnabled || type !== 'vps') && groups[type].includes(requestedPlanId),
    );
    if (foundType) {
      const notice: OrderSelectionNotice = !validType
        ? 'type-inferred'
        : foundType !== validType
          ? 'type-switched'
          : 'none';
      return { planType: foundType, planId: requestedPlanId, notice };
    }
    const planType = validType ?? defaultType;
    return { planType, planId: groups[planType][0] ?? null, notice: 'plan-unavailable' };
  }

  const planType = validType ?? defaultType;
  return { planType, planId: groups[planType][0] ?? null, notice: 'none' };
}

/**
 * Trạng thái nút thanh toán trên trang order (UX audit M1): quota gói
 * tháng đầy thì chặn đặt mua (kể cả trả ví — guard quota ở server áp
 * dụng mọi phương thức) và UI phải nói rõ lý do + mời vào waitlist,
 * thay vì để nút bấm được nhưng không phản hồi.
 */
export function quotaCheckoutState(input: {
  quotaFull: boolean;
  checkoutAvailable: boolean;
  canPayWallet: boolean;
}): { blocked: boolean; reason: 'quota-full' | 'checkout-paused' | null } {
  if (input.quotaFull) return { blocked: true, reason: 'quota-full' };
  if (!input.checkoutAvailable && !input.canPayWallet) {
    return { blocked: true, reason: 'checkout-paused' };
  }
  return { blocked: false, reason: null };
}
