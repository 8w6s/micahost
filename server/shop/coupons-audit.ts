import { database } from '../accounts';
import { clampLimit } from '../pagination';
import { ensureSearchFoldFunction, foldedLikeContains } from '../search-fold';
import { PROMO_COUPON_CODE_MINI, PROMO_COUPON_FIRST_MONTH } from '../pricing';

export interface ShopCoupon {
  code: string;
  description: string;
  discount_type: 'percent' | 'fixed';
  discount_value: number;
  max_discount: number;
  min_amount: number;
  applies_to: 'all' | 'hosting' | 'vps' | 'game' | 'code';
  max_uses: number;
  used_count: number;
  expires_at: number | null;
  enabled: number;
  created_at: number;
}

export interface AdminAuditLog {
  id: number;
  actor_id: number | null;
  actor_email: string;
  action: string;
  target_type: string;
  target_id: string;
  detail: string;
  created_at: number;
}

export function normalizeCouponCode(value: string) {
  return value.trim().toUpperCase();
}

export function recordAdminAudit(
  actorId: number | null,
  action: string,
  targetType = '',
  targetId = '',
  detail = '',
  actorEmailInput = ''
) {
  const db = database();
  let actorEmail = actorEmailInput.trim();
  if (!actorEmail && actorId !== null) {
    actorEmail = db.query<{ email: string }, [number]>('SELECT email FROM accounts WHERE id = ?').get(actorId)?.email ?? 'admin';
  }
  db.query(`
    INSERT INTO admin_audit_logs (actor_id, actor_email, action, target_type, target_id, detail, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(actorId, actorEmail || 'system', action.slice(0, 80), targetType.slice(0, 40), targetId.slice(0, 80), detail.slice(0, 500), Date.now());
}

export function listAdminAuditLogs(limit = 120, query = ''): AdminAuditLog[] {
  const safeLimit = clampLimit(limit, 120, 300);
  const db = database();
  if (!query.trim()) {
    return db.query<AdminAuditLog, [number]>(
      'SELECT * FROM admin_audit_logs ORDER BY created_at DESC, id DESC LIMIT ?'
    ).all(safeLimit);
  }
  // Round7: SQLite lower()/LIKE fold ASCII only — Vietnamese audit
  // detail ("Xuất Đơn Hàng") was unfindable by "xuat don" or "ĐƠN".
  ensureSearchFoldFunction(db);
  const like = foldedLikeContains(query);
  return db.query<AdminAuditLog, [string, string, string, string, number]>(
    `SELECT * FROM admin_audit_logs
     WHERE mica_fold(actor_email) LIKE ? ESCAPE '\\' OR mica_fold(action) LIKE ? ESCAPE '\\' OR mica_fold(target_id) LIKE ? ESCAPE '\\' OR mica_fold(detail) LIKE ? ESCAPE '\\'
     ORDER BY created_at DESC, id DESC LIMIT ?`
  ).all(like, like, like, like, safeLimit);
}

export function listAdminCoupons(limit = 500): ShopCoupon[] {
  const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(2000, Math.trunc(limit))) : 500;
  return database().query<ShopCoupon, [number]>(
    'SELECT * FROM coupons ORDER BY created_at DESC, code ASC LIMIT ?',
  ).all(safeLimit);
}

export function saveAdminCoupon(input: {
  code: string;
  description?: string;
  discountType: 'percent' | 'fixed';
  discountValue: number;
  maxDiscount?: number;
  minAmount?: number;
  appliesTo?: 'all' | 'hosting' | 'vps' | 'game' | 'code';
  maxUses?: number;
  expiresAt?: number | null;
  enabled?: boolean;
}) {
  const code = normalizeCouponCode(input.code);
  if (!/^[A-Z0-9_-]{3,32}$/.test(code)) throw new Error('Mã giảm giá chỉ gồm A-Z, 0-9, _ hoặc - (3-32 ký tự).');
  const type = input.discountType === 'fixed' ? 'fixed' : 'percent';
  const value = Math.trunc(input.discountValue);
  if (!Number.isFinite(value) || value < 1 || (type === 'percent' && value > 100) || (type === 'fixed' && value > 100_000_000)) {
    throw new Error(type === 'percent' ? 'Phần trăm giảm phải từ 1% đến 100%.' : 'Số tiền giảm không hợp lệ.');
  }
  const maxDiscount = Math.max(0, Math.trunc(input.maxDiscount ?? 0));
  const minAmount = Math.max(0, Math.trunc(input.minAmount ?? 0));
  const maxUses = Math.max(0, Math.trunc(input.maxUses ?? 0));
  if (![maxDiscount, minAmount, maxUses].every(Number.isSafeInteger)) {
    throw new Error('Giới hạn mã giảm giá phải là số nguyên hợp lệ.');
  }
  const validTargets = ['all', 'hosting', 'vps', 'game', 'code'] as const;
  if (input.appliesTo !== undefined && !validTargets.includes(input.appliesTo)) {
    throw new Error(`Phạm vi áp dụng phải là một trong: ${validTargets.join(', ')}.`);
  }
  const appliesTo = input.appliesTo ?? 'all';
  const expiresAt = typeof input.expiresAt === 'number' && Number.isFinite(input.expiresAt) ? Math.trunc(input.expiresAt) : null;
  if (expiresAt !== null) {
    const now = Date.now();
    if (expiresAt < now - 365*24*60*60*1000 || expiresAt > now + 10*365*24*60*60*1000) {
      throw new Error('Ngày hết hạn phải là timestamp milliseconds trong khoảng hợp lệ.');
    }
  }
  const enabled = input.enabled === false ? 0 : 1;
  const description = (input.description ?? '').trim().slice(0, 160);
  database().query(`
    INSERT INTO coupons (code, description, discount_type, discount_value, max_discount, min_amount, applies_to, max_uses, used_count, expires_at, enabled, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
    ON CONFLICT(code) DO UPDATE SET
      description = excluded.description,
      discount_type = excluded.discount_type,
      discount_value = excluded.discount_value,
      max_discount = excluded.max_discount,
      min_amount = excluded.min_amount,
      applies_to = excluded.applies_to,
      max_uses = excluded.max_uses,
      expires_at = excluded.expires_at,
      enabled = excluded.enabled
  `).run(code, description, type, value, maxDiscount, minAmount, appliesTo, maxUses, expiresAt, enabled, Date.now());
  return code;
}

export function toggleAdminCoupon(codeInput: string, enabled: boolean) {
  const code = normalizeCouponCode(codeInput);
  return database().query('UPDATE coupons SET enabled = ? WHERE code = ?').run(enabled ? 1 : 0, code).changes > 0;
}

export function deleteAdminCoupon(codeInput: string) {
  const code = normalizeCouponCode(codeInput);
  return database().query('DELETE FROM coupons WHERE code = ?').run(code).changes > 0;
}

export function evaluateCoupon(
  codeInput: string,
  subtotal: number,
  panelType: 'web' | 'game' | 'vps' | 'code',
  options: { accountId?: number | null; termMonths?: number; productId?: string; monthlyPriceVnd?: number } = {},
): { valid: true; code: string; discountAmount: number; finalAmount: number; description: string; firstMonthPromo: boolean } | { valid: false; error: string } {
  const code = normalizeCouponCode(codeInput);
  if (!code) return { valid: false, error: 'Chưa nhập mã giảm giá.' };
  // Round7: VND is integer money — a fractional/unsafe subtotal or
  // planted fractional coupon value must not mint fractional VND.
  if (!Number.isSafeInteger(subtotal) || subtotal < 0) return { valid: false, error: 'Số tiền đơn hàng không hợp lệ.' };
  const row = database().query<ShopCoupon, [string]>('SELECT * FROM coupons WHERE code = ?').get(code);
  if (!row || row.enabled !== 1) return { valid: false, error: 'Mã giảm giá không tồn tại hoặc đang tắt.' };
  if (!Number.isSafeInteger(row.discount_value) || row.discount_value < 1 || (row.discount_type === 'percent' && row.discount_value > 100) || (row.discount_type === 'fixed' && row.discount_value > 100_000_000)) {
    return { valid: false, error: 'Mã giảm giá bị lỗi cấu hình.' };
  }
  if (row.expires_at !== null && row.expires_at <= Date.now()) return { valid: false, error: 'Mã giảm giá đã hết hạn.' };
  if (row.max_uses > 0 && row.used_count >= row.max_uses) return { valid: false, error: 'Mã giảm giá đã hết lượt sử dụng.' };
  if (subtotal < row.min_amount) {
    return { valid: false, error: `Đơn tối thiểu ${new Intl.NumberFormat('vi-VN').format(row.min_amount)} ₫ mới áp dụng được mã này.` };
  }
  const normalizedTarget = panelType === 'web' ? 'hosting' : panelType;
  if (row.applies_to !== 'all' && row.applies_to !== normalizedTarget) {
    return { valid: false, error: 'Mã giảm giá này không áp dụng cho dòng dịch vụ đang chọn.' };
  }
  /* Promo nghiên cứu giá (mục 5): một lần/tài khoản, chỉ giảm tháng đầu.
     Coupon thường không có guard này nên promo phải kiểm tra riêng:
     đã dùng mã này, hoặc đã có đơn dịch vụ trả tiền trước đó -> từ chối. */
  const promoFirst = normalizeCouponCode(PROMO_COUPON_FIRST_MONTH);
  const promoMini = normalizeCouponCode(PROMO_COUPON_CODE_MINI);
  const isPromo = code === promoFirst || code === promoMini;
  if (isPromo) {
    if (code === promoFirst && panelType !== 'game') {
      return { valid: false, error: 'Mã này chỉ áp dụng cho gói game tháng đầu.' };
    }
    if (code === promoMini && panelType !== 'code') {
      return { valid: false, error: 'Mã này chỉ áp dụng cho gói Code Mini tháng đầu.' };
    }
    if (code === promoMini && options.productId) {
      // L3 (bughunt13): eligibility keys on the product's codeTier, not
      // the id suffix (renaming the Mini product must not kill the promo).
      const prod = database().query<{ code_tier: string | null }, [string]>(
        "SELECT json_extract(provision_config, '$.codeTier') AS code_tier FROM catalog_products WHERE id = ?",
      ).get(options.productId);
      const isMini = prod ? prod.code_tier === 'mini' : options.productId.endsWith('-mini');
      if (!isMini) {
        return { valid: false, error: 'Mã này chỉ áp dụng cho gói Code Mini tháng đầu.' };
      }
    }
    if (!options.accountId) {
      return { valid: false, error: 'Đăng nhập để dùng mã ưu đãi tháng đầu.' };
    }
    const db = database();
    // Hunt62: an order whose paid invoices were ALL refunded (and with
    // no open service invoice left) never consumed the promo — same
    // truth as the priorPaid guard below. Without this, refunding the
    // first promo order burned the code forever.
    const usedBefore = db.query<{ n: number }, [number, string]>(
      `SELECT COUNT(*) AS n FROM orders o
       WHERE o.account_id = ? AND o.coupon_code = ?
         AND (o.status <> 'cancelled' OR EXISTS (
           SELECT 1 FROM invoices i WHERE i.order_id = o.id AND i.status = 'paid'
             AND i.refunded_at IS NULL
             AND COALESCE(i.invoice_type, 'service') IN ('service', 'upgrade')))
         AND NOT (
           EXISTS (SELECT 1 FROM invoices i WHERE i.order_id = o.id AND i.status = 'paid')
           AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.order_id = o.id
             AND i.status = 'paid' AND i.refunded_at IS NULL
             AND COALESCE(i.invoice_type, 'service') IN ('service', 'upgrade'))
           AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.order_id = o.id
             AND i.status = 'unpaid'
             AND COALESCE(i.invoice_type, 'service') IN ('service', 'upgrade'))
         )`,
    ).get(options.accountId, code)?.n ?? 0;
    if (usedBefore > 0) {
      // Ux28: an unpaid order of the buyer's own holds the code for
      // up to 2 hours — saying only "once per account" reads as
      // burned forever. Name the hold and the way out.
      const heldByOwnUnpaid = db.query<{ n: number }, [number, string]>(
        `SELECT COUNT(*) AS n FROM orders o
         WHERE o.account_id = ? AND o.coupon_code = ? AND o.status <> 'cancelled'
           AND EXISTS (SELECT 1 FROM invoices i WHERE i.order_id = o.id
             AND i.status = 'unpaid'
             AND COALESCE(i.invoice_type, 'service') IN ('service', 'upgrade'))
           AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.order_id = o.id
             AND i.status = 'paid' AND i.refunded_at IS NULL
             AND COALESCE(i.invoice_type, 'service') IN ('service', 'upgrade'))`,
      ).get(options.accountId, code)?.n ?? 0;
      if (heldByOwnUnpaid > 0) {
        return { valid: false, error: 'Mã này đang được giữ cho đơn chưa thanh toán của bạn (tối đa 2 giờ). Thanh toán hoặc hủy đơn đó, hoặc đợi mã được nhả rồi dùng lại.' };
      }
      return { valid: false, error: 'Mã ưu đãi tháng đầu chỉ dùng một lần cho mỗi tài khoản. Tài khoản này đã dùng mã đó rồi.' };
    }
    // M3 (bughunt13): only a prior paid MONTHLY game/code order consumes
    // the first-month promo. Session rentals, the 0 ₫ free code tier,
    // pay-by-play deposits and fully-refunded orders do not — the funnel
    // (session/free first, then monthly) keeps its promo.
    const hasSessions = db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rental_sessions'",
    ).get();
    const priorPaid = db.query<{ n: number }, [number]>(
      `SELECT COUNT(*) AS n FROM orders o
       LEFT JOIN catalog_products cp ON cp.id = o.product_id
       WHERE o.account_id = ? AND o.panel_type IN ('game', 'code')
         AND (o.status IN ('paid', 'provisioning', 'active')
           OR (o.status = 'cancelled' AND EXISTS (
             SELECT 1 FROM invoices i WHERE i.order_id = o.id AND i.status = 'paid'
               AND i.refunded_at IS NULL
               AND COALESCE(i.invoice_type, 'service') IN ('service', 'upgrade'))))
         AND o.amount > 0 AND o.monthly_price > 0
         AND COALESCE(json_extract(cp.provision_config, '$.billingType'), '') <> 'pay_by_play'
         ${hasSessions ? 'AND NOT EXISTS (SELECT 1 FROM rental_sessions rs WHERE rs.order_id = o.id)' : ''}
         AND NOT (
           EXISTS (SELECT 1 FROM invoices i WHERE i.order_id = o.id AND i.status = 'paid')
           AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i.order_id = o.id
             AND i.status = 'paid' AND i.refunded_at IS NULL
             AND COALESCE(i.invoice_type, 'service') IN ('service', 'upgrade'))
         )`,
    ).get(options.accountId)?.n ?? 0;
    if (priorPaid > 0) {
      return { valid: false, error: 'Mã ưu đãi chỉ dành cho đơn game/code đầu tiên của tài khoản.' };
    }
  }
  const termMonths = Number.isFinite(options.termMonths) ? Math.max(1, Math.trunc(options.termMonths!)) : 1;
  /* L3 (bughunt13): promo % giảm tháng đầu theo GIÁ NIÊM YẾT tháng
     (monthlyPriceVnd), không theo giá tháng đã trừ chiết khấu kỳ hạn.
     Thiếu monthlyPriceVnd (caller cũ) thì chia subtotal như trước. */
  const discountBase = isPromo && row.discount_type === 'percent'
    ? Math.min(subtotal, options.monthlyPriceVnd && options.monthlyPriceVnd > 0
        ? Math.trunc(options.monthlyPriceVnd)
        : Math.floor(subtotal / termMonths))
    : subtotal;
  let discount = row.discount_type === 'percent' ? Math.floor((discountBase * row.discount_value) / 100) : row.discount_value;
  if (row.max_discount > 0) discount = Math.min(discount, Math.trunc(row.max_discount));
  /* Mã 100% do admin tạo là comp có chủ đích: đơn 0 ₫ cấp phát ngay
     (createOrder), không qua cổng thanh toán nên không cần mức tối
     thiểu VietQR. Promo tháng đầu không bao giờ đạt 100%. */
  const maxAllowedDiscount = Math.max(0, subtotal);
  discount = Math.min(discount, maxAllowedDiscount);
  const finalAmount = subtotal - discount;
  if (!Number.isSafeInteger(discount) || !Number.isSafeInteger(finalAmount) || finalAmount < 0) {
    return { valid: false, error: 'Mã giảm giá bị lỗi cấu hình.' };
  }
  return {
    valid: true,
    code: row.code,
    discountAmount: discount,
    finalAmount,
    description: row.description || (row.discount_type === 'percent' ? `Giảm ${row.discount_value}%` : `Giảm ${new Intl.NumberFormat('vi-VN').format(row.discount_value)} ₫`),
    firstMonthPromo: isPromo,
  };
}
