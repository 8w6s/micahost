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
export function resolveOrderDefaults(input: OrderDefaultsInput): { planId: string | null; term: string; location: string } {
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
export const NAV_SHORTCUTS: Record<'customer' | 'admin' | 'panel', Record<string, string>> = {
  customer: {
    d: '/customer/',
    s: '/customer/services/',
    o: '/customer/order/',
    w: '/customer/wallet/',
    i: '/customer/invoices/',
    p: '/customer/sessions/',
  },
  panel: {
    d: '/panel/',
    s: '/customer/services/',
    o: '/customer/order/',
    w: '/customer/wallet/',
    i: '/customer/invoices/',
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
  area: 'customer' | 'admin' | 'panel',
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

/**
 * L6: shortcuts must never fire over an open modal (micaConfirm /
 * publish-confirm), during IME composition, on key-repeat, or while
 * focus sits on an interactive element (button/checkbox/link — a
 * stray `g`+key or panel `w` wake must not discard form edits or
 * start paid play time behind a dialog).
 */
export function shouldIgnoreShortcut(input: {
  tagName: string;
  isContentEditable: boolean;
  isComposing?: boolean;
  repeat?: boolean;
  modalOpen?: boolean;
}): boolean {
  if (input.isComposing || input.repeat || input.modalOpen) return true;
  if (isTypingTarget(input.tagName, input.isContentEditable)) return true;
  return ['BUTTON', 'A', 'SUMMARY', 'LABEL'].includes(input.tagName.toUpperCase());
}

/* ------------------------------------------------------------------ */
/* bughunt7 M5/M6/L7: checkout honesty guards (pure, unit-tested)       */
/* ------------------------------------------------------------------ */

/**
 * Sequence guard for async coupon validation (M6): each request takes
 * a ticket; only the latest ticket may apply its response, so an
 * out-of-order reply for a previous plan/term/code can never make the
 * displayed total (or wallet-first tick) understate the real charge.
 */
export interface SequenceGuard {
  next(): number;
  isCurrent(ticket: number): boolean;
  invalidate(): void;
}
export function createSequenceGuard(): SequenceGuard {
  let current = 0;
  return {
    next: () => ++current,
    isCurrent: (ticket) => ticket === current,
    invalidate: () => { current += 1; },
  };
}

/**
 * One-shot submit guard (M5/L8): first submit wins; double-tap /
 * re-submit while the POST is in flight is refused. The idempotency
 * key stays stable for the whole page intent, so even a resubmit that
 * slips through replays the same order instead of double-debiting.
 */
export interface SubmitGuard {
  tryAcquire(): boolean;
  release(): void;
  readonly locked: boolean;
}
export function createSubmitGuard(): SubmitGuard {
  let locked = false;
  return {
    tryAcquire: () => {
      if (locked) return false;
      locked = true;
      return true;
    },
    release: () => { locked = false; },
    get locked() { return locked; },
  };
}

/**
 * M6 (bughunt8): checkout idempotency key vs changed intent.
 * The key is stable while intent is unchanged (resubmit/bfcache-back
 * replays the same order), but once a submit was attempted, changing
 * intent (plan/term/coupon/location/OS/SSH/wallet) must mint a fresh
 * key — otherwise the server answers "idempotency conflict" or
 * silently replays the first order. Keys are remembered per intent
 * fingerprint, so reverting to the attempted intent restores its
 * original key (still a replay, never a duplicate debit).
 */
export interface CheckoutIntentTracker {
  /** Record a submit attempt for this intent fingerprint + key. */
  noteAttempt(fingerprint: string, key: string): void;
  /**
   * Key to use for the current intent: the attempted key when the
   * fingerprint matches an attempt (or nothing was attempted yet),
   * a freshly minted key when intent changed after an attempt.
   */
  keyFor(fingerprint: string, currentKey: string, mint: () => string): string;
  readonly attempted: boolean;
}
export function createCheckoutIntentTracker(): CheckoutIntentTracker {
  const keysByFingerprint = new Map<string, string>();
  return {
    noteAttempt: (fingerprint, key) => {
      if (fingerprint && key) keysByFingerprint.set(fingerprint, key);
    },
    keyFor: (fingerprint, currentKey, mint) => {
      const known = keysByFingerprint.get(fingerprint);
      if (known) return known;
      if (keysByFingerprint.size === 0) return currentKey;
      const fresh = mint();
      keysByFingerprint.set(fingerprint, fresh);
      return fresh;
    },
    get attempted() { return keysByFingerprint.size > 0; },
  };
}

/** Stable fingerprint of checkout intent fields (key excluded). */
export function checkoutFingerprint(fields: Record<string, string>): string {
  /* L8 (bughunt9): JSON encoding is unambiguous — joining raw values
     with &/= let a crafted coupon value collide with a different
     intent's fingerprint. */
  return JSON.stringify(Object.keys(fields).sort()
    .map((key) => [key, fields[key] ?? '']));
}

/** L7: remembered choices are scoped per account (shared-browser leak)
 *  and expire, so a stale 12-month term cannot re-arm months later. */
export const REMEMBERED_TTL_MS = 30 * 86_400_000;
export function rememberedKey(base: string, accountId: number | null | undefined): string {
  return accountId && Number.isSafeInteger(accountId) && accountId > 0
    ? `${base}_a${accountId}`
    : `${base}_anon`;
}
export function wrapRemembered(value: string, now = Date.now()): string {
  return JSON.stringify({ v: value, at: now });
}
/** Unwrap a remembered value; legacy unscoped/plain or expired -> null. */
export function unwrapRemembered(
  raw: string | null | undefined,
  now = Date.now(),
  ttlMs = REMEMBERED_TTL_MS,
): string | null {
  if (!raw) return null;
  try {
    const data = JSON.parse(raw) as unknown;
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
    const { v, at } = data as { v?: unknown; at?: unknown };
    if (typeof v !== 'string' || typeof at !== 'number') return null;
    if (!Number.isFinite(at) || at > now + 60_000 || now - at > ttlMs) return null;
    return v;
  } catch {
    return null;
  }
}
