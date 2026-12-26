/**
 * Logic "ít bước thừa" cho shop/dashboard (docs/flow-minimal-steps.md).
 * Thuần, không DOM/storage: component tự đọc/ghi localStorage rồi gọi
 * các hàm này để quyết định mặc định. Nguyên tắc:
 * - Deep link (URL) luôn thắng lựa chọn đã nhớ; lựa chọn đã nhớ thắng
 *   mặc định cứng. Giá trị nhớ không còn hợp lệ thì bỏ qua lặng lẽ.
 * - Ví đủ tiền thì chọn sẵn thanh toán bằng ví (wallet-first), trừ khi
 *   người dùng đã tự bỏ chọn trong phiên hiện tại.
 * - Không hàm nào ở đây tự thực hiện giao dịch: mọi hành động tiền vẫn
 *   đi qua form/API cũ với idempotency key + guard phía server.
 */

export interface SavedOrderChoices {
  planId?: string;
  term?: string;
  location?: string;
  os?: string;
}

export const ORDER_TERMS = ['1', '3', '6', '12'] as const;

/** Parse JSON lựa chọn đã nhớ; dữ liệu hỏng/kiểu lạ -> {} (không throw). */
export function parseSavedChoices(raw: string | null | undefined): SavedOrderChoices {
  if (!raw) return {};
  try {
    const data = JSON.parse(raw) as unknown;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
    const out: SavedOrderChoices = {};
    for (const key of ['planId', 'term', 'location', 'os'] as const) {
      const value = (data as Record<string, unknown>)[key];
      if (typeof value === 'string' && value.trim()) out[key] = value.trim().slice(0, 120);
    }
    return out;
  } catch {
    return {};
  }
}

export interface OrderDefaultsInput {
  /** Tham số deep link hiện tại (rỗng = không có). */
  url: SavedOrderChoices;
  /** Lựa chọn lần trước đã nhớ trên máy. */
  saved: SavedOrderChoices;
  /** Gói đang bán trong tab hiện tại. */
  planIds: string[];
  /** Location của từng gói (để validate location đã nhớ). */
  locationsByPlan: Record<string, string[]>;
}

/**
 * Chọn sẵn gói/kỳ hạn/location: URL > đã nhớ > mặc định (gói đầu, 1 tháng,
 * location đầu của gói). Trả về null cho planId khi không có gói nào.
 */
export function resolveOrderDefaults(input: OrderDefaultsInput): Required<Omit<SavedOrderChoices, 'os'>> & { planId: string | null } {
  const planId = [input.url.planId, input.saved.planId].find(
    (id) => id && input.planIds.includes(id),
  ) ?? input.planIds[0] ?? null;
  const term = [input.url.term, input.saved.term].find(
    (t) => t && (ORDER_TERMS as readonly string[]).includes(t),
  ) ?? '1';
  const locations = planId ? (input.locationsByPlan[planId] ?? []) : [];
  const location = [input.url.location, input.saved.location].find(
    (loc) => loc && locations.includes(loc),
  ) ?? locations[0] ?? '';
  return { planId, term, location };
}

/**
 * Wallet-first: chọn sẵn trả bằng ví khi số dư đủ tổng tiền. Người dùng
 * đã tự bỏ chọn (touched) thì tôn trọng, không tự bật lại khi đổi gói.
 */
export function walletFirstChecked(input: {
  balance: number;
  total: number;
  userUnticked: boolean;
}): boolean {
  if (input.userUnticked) return false;
  return input.total > 0 && input.balance >= input.total;
}

/** Số tiền nạp ví nhớ lần trước: chỉ nhận trong biên server cho phép. */
export function rememberedTopupAmount(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const amount = Number(raw.replace(/\D/g, ''));
  if (!Number.isSafeInteger(amount) || amount < 10_000 || amount > 100_000_000) return null;
  return amount;
}

/** Deep link "sẵn sàng xác nhận": mở đúng mục + neo tới khối thao tác. */
export function serviceActionHref(serviceId: string, action: 'renew' | 'upgrade'): string {
  const anchor = action === 'renew' ? 'gia-han' : 'nang-cap';
  return `/customer/services/${encodeURIComponent(serviceId)}/#${anchor}`;
}

/** Gia hạn 1 chạm dùng đúng kỳ hạn lần trước của dịch vụ (1/3/6/12). */
export function quickRenewMonths(serviceTermMonths: number | null | undefined): number {
  return serviceTermMonths && (ORDER_TERMS as readonly string[]).includes(String(serviceTermMonths))
    ? Number(serviceTermMonths)
    : 1;
}

export type ShortcutAction =
  | { kind: 'help' }
  | { kind: 'search' }
  | { kind: 'nav'; path: string }
  | null;

/** Phím tắt điều hướng sau phím "g" (giống Gmail/GitHub), theo khu vực. */
export const NAV_SHORTCUTS: Record<'customer' | 'admin', Record<string, string>> = {
  customer: {
    d: '/customer/',
    s: '/customer/services/',
    o: '/customer/order/',
    w: '/customer/wallet/',
    i: '/customer/invoices/',
    p: '/customer/sessions/',
  },
  admin: {
    d: '/admin/',
    a: '/admin/action-required/',
    p: '/admin/publish/',
    i: '/admin/invoices/',
    c: '/admin/customers/',
    s: '/admin/services/',
  },
};

/**
 * Giải mã một phím tắt. `pendingG` = phím trước là "g" (chờ phím đích).
 * Trả null khi không phải phím tắt (gõ trong ô nhập do caller lọc trước).
 */
export function shortcutForKey(
  key: string,
  area: 'customer' | 'admin',
  pendingG: boolean,
): ShortcutAction {
  if (pendingG) {
    const path = NAV_SHORTCUTS[area][key.toLowerCase()];
    return path ? { kind: 'nav', path } : null;
  }
  if (key === '?') return { kind: 'help' };
  if (key === '/') return { kind: 'search' };
  return null;
}

/** Có nên bỏ qua phím tắt vì đang gõ trong ô nhập/textarea/select/editor. */
export function isTypingTarget(tagName: string, isContentEditable: boolean): boolean {
  return isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(tagName.toUpperCase());
}
