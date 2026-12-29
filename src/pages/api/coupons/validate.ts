import type { APIRoute } from 'astro';
import { calculateCustomPlanMonthlyPrice, calculateTermCharge, evaluateCoupon, isCatalogProductOrderable, listCatalogProducts, normalizeCouponCode, notifyReleasedCouponHolds, PROMO_COUPON_CODES, releaseExpiredCouponHolds } from '../../../../server/shop';
import { resolveLang } from '../../../lib/i18n';
import { SqliteRateLimiter } from '../../../../server/rate-limit';
import { database } from '../../../../server/accounts';
import { apiErrorMessage, type ApiErrorCode } from '../../../lib/api-error';
import { clientIpOf } from '../../../lib/client-ip';

const couponLimiter = new SqliteRateLimiter(() => database());

export const prerender = false;

const couponErrEn = (err: string): string => {
  if (err.includes('không tồn tại hoặc đang tắt')) return 'Coupon code does not exist or is disabled.';
  if (err.includes('hết hạn')) return 'This coupon code has expired.';
  if (err.includes('hết lượt')) return 'This coupon code has reached its usage limit.';
  if (err.includes('tối thiểu')) {
    const amount = err.match(/[\d.]+/)?.[0];
    return amount
      ? `This coupon needs an order of at least ${amount} ₫.`
      : 'Order amount does not meet the minimum required for this coupon.';
  }
  if (err.includes('đang được giữ')) return 'This code is held for your own unpaid order (up to 2 hours). Pay or cancel that order, or wait for the code to be released and use it again.';
  if (err.includes('Chưa nhập')) return 'Please enter a coupon code.';
  if (err.includes('không áp dụng')) return 'This coupon code does not apply to this service type.';
  if (err.includes('chỉ dùng một lần')) return 'This promo can be used once per account.';
  if (err.includes('đơn game/code đầu tiên')) return 'This promo is for your first game/code order only.';
  if (err.includes('Đăng nhập')) return 'Please sign in to use this coupon.';
  if (err.includes('giờ chơi')) return 'Coupons do not apply to pay-by-play plans.';
  if (err.includes('gói Free')) return 'Coupons do not apply to the Free plan. Your first-month code is still there for your first paid order.';
  if (err.includes('chỉ áp dụng cho gói')) return 'This promo does not apply to this product.';
  // L9: never leak a raw Vietnamese server message to EN clients.
  return 'This coupon cannot be applied.';
};

const couponError = (code: ApiErrorCode, lang: 'vi' | 'en') => ({
  valid: false,
  error: apiErrorMessage(code, lang),
  message: apiErrorMessage(code, 'vi'),
  code,
});

export const GET: APIRoute = async (context) => {
  const lang = resolveLang(context.cookies, context.url);
  /* Coupon codes are guessable: throttle probing per IP/account. */
  const ip = clientIpOf(context);
  const accountId = context.locals.account?.id;
  /* AND, not OR (api-authz M1): keying on account alone let N free
     accounts mint N x 30 probes/min from one IP against guessable
     codes. Both buckets must pass. */
  const ipAllowed = couponLimiter.allow(`coupon:ip:${ip}`, 30, 60_000);
  const accountAllowed = !accountId || couponLimiter.allow(`coupon:account:${accountId}`, 30, 60_000);
  if (!ipAllowed || !accountAllowed) {
    return new Response(JSON.stringify(couponError('coupon rate limited', lang)), {
      status: 429,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  const code = String(context.url.searchParams.get('code') ?? '');
  const productId = String(context.url.searchParams.get('product_id') ?? '');
  const term = Number(context.url.searchParams.get('term') ?? 1);
  if (![1, 3, 6, 12].includes(term)) {
    return new Response(JSON.stringify(couponError('coupon invalid term', lang)), {
      status: 400,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }
  const product = listCatalogProducts(true).filter(isCatalogProductOrderable).find((item) => item.id === productId);
  // Ux28: a 0 ₫ Free plan is a real plan that takes no coupon —
  // saying "plan unavailable" sent buyers hunting for another plan.
  // listCatalogProducts(true) excludes 0 ₫ rows, so look the Free
  // plan up in the full catalog (enabled, non-template, orderable).
  const freePlan = !product && context.url.searchParams.get('custom') !== '1'
    ? listCatalogProducts(false).filter(isCatalogProductOrderable)
        .find((item) => item.id === productId && item.enabled === 1 && item.is_template === 0 && !item.monthly_price)
    : undefined;
  if (freePlan) {
    return new Response(JSON.stringify(couponError('coupon free plan', lang)), {
      status: 400,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  if (!product || !product.monthly_price) {
    return new Response(JSON.stringify(couponError('coupon plan unavailable', lang)), {
      status: 404,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }
  let monthlyPrice = product.monthly_price;
  let panelType = product.panel_type;
  if (context.url.searchParams.get('custom') === '1') {
    const kind = String(context.url.searchParams.get('custom_kind') ?? '');
    const expectedPanel = kind === 'hosting' ? 'web' : kind;
    if (!['hosting', 'vps', 'game'].includes(kind) || product.panel_type !== expectedPanel) {
      return new Response(JSON.stringify(couponError('coupon plan unavailable', lang)), {
        status: 404,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }
    const custom = calculateCustomPlanMonthlyPrice(
      kind as 'hosting' | 'vps' | 'game',
      Number(context.url.searchParams.get('custom_cpu') ?? 1),
      Number(context.url.searchParams.get('custom_ram') ?? 1),
      Number(context.url.searchParams.get('custom_disk') ?? 20)
    );
    if (!custom.cfg.enabled) {
      return new Response(JSON.stringify(couponError('coupon custom unavailable', lang)), {
        status: 400,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }
    monthlyPrice = custom.monthlyPrice;
    panelType = expectedPanel;
  }
  const termCalc = calculateTermCharge(monthlyPrice, term);
  // Hunt62: preview must match checkout — no coupon on a pay-by-play
  // deposit, and expired 2h holds release before evaluating.
  const isPayByPlay = product.provision_config?.billingType === 'pay_by_play'
    && context.url.searchParams.get('custom') !== '1';
  if (!isPayByPlay) {
    notifyReleasedCouponHolds(releaseExpiredCouponHolds(normalizeCouponCode(code)));
  }
  const result = isPayByPlay
    ? { valid: false as const, error: apiErrorMessage('coupon pay by play', 'vi') }
    : evaluateCoupon(code, termCalc.finalSubtotal, panelType, { accountId: accountId ?? null, termMonths: term, productId: product.id, monthlyPriceVnd: monthlyPrice });
  /* Unauthenticated callers get one generic invalid response so the
     endpoint is not an oracle for which codes exist/expired/exhausted.
     Signed-in customers keep the specific reason. Ux28 exceptions
     that leak nothing unpublished: the two first-month codes are
     printed in the FAQ/pricing, so a guest applying one hears the
     real reason (sign in / wrong plan / switched off) instead of
     "invalid" for a code Micahost itself advertises; pay-by-play
     and Free are facts about the public plan, not about the code. */
  const normalizedCode = normalizeCouponCode(code);
  const guestSpecific = (PROMO_COUPON_CODES as readonly string[]).includes(normalizedCode)
    || isPayByPlay;
  const shaped = !result.valid && !accountId && !guestSpecific
    ? { valid: false, error: 'Mã giảm giá không hợp lệ hoặc không áp dụng được cho đơn này.', message: 'Mã giảm giá không hợp lệ hoặc không áp dụng được cho đơn này.', code: 'coupon invalid' }
    : result;
  const localizedResult = !shaped.valid && shaped.error
    ? {
        ...shaped,
        message: shaped.error,
        code: 'code' in shaped && shaped.code ? shaped.code : 'coupon invalid',
        error: lang === 'en'
          ? (accountId || guestSpecific ? couponErrEn(shaped.error) : 'This coupon code is invalid or does not apply to this order.')
          : shaped.error,
      }
    : shaped;
  return new Response(JSON.stringify({ ...localizedResult, subtotal: termCalc.finalSubtotal, grossSubtotal: termCalc.grossSubtotal, termDiscount: termCalc.termDiscount }), {
    status: shaped.valid ? 200 : 400,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
};
