import type { APIRoute } from 'astro';
import { calculateCustomPlanMonthlyPrice, calculateTermCharge, evaluateCoupon, isCatalogProductOrderable, listCatalogProducts } from '../../../../server/shop';
import { resolveLang } from '../../../lib/i18n';
import { RateLimiter } from '../../../../server/rate-limit';

const couponLimiter = new RateLimiter();

export const prerender = false;

const couponErrEn = (err: string): string => {
  if (err.includes('không tồn tại hoặc đang tắt')) return 'Coupon code does not exist or is disabled.';
  if (err.includes('hết hạn')) return 'This coupon code has expired.';
  if (err.includes('hết lượt')) return 'This coupon code has reached its usage limit.';
  if (err.includes('tối thiểu')) return 'Order amount does not meet the minimum required for this coupon.';
  if (err.includes('không áp dụng')) return 'This coupon code does not apply to this service type.';
  if (err.includes('chỉ dùng được một lần')) return 'This promo can be used once per account.';
  if (err.includes('đơn đầu tiên')) return 'This promo is for your first order only.';
  if (err.includes('Đăng nhập')) return 'Please sign in to use this coupon.';
  if (err.includes('Code Mini') || err.includes('máy game')) return 'This promo does not apply to this product.';
  // L9: never leak a raw Vietnamese server message to EN clients.
  return 'This coupon cannot be applied.';
};

export const GET: APIRoute = async (context) => {
  const lang = resolveLang(context.cookies, context.url);
  /* Coupon codes are guessable: throttle probing per IP/account. */
  const forwarded = process.env.MICAHOST_TRUST_CLOUDFLARE === '1'
    ? (context.request.headers.get('cf-connecting-ip') ?? '')
    : '';
  const ip = (forwarded.split(',')[0] || context.clientAddress || 'unknown').trim();
  const accountId = context.locals.account?.id;
  const key = accountId ? `coupon:account:${accountId}` : `coupon:ip:${ip}`;
  if (!couponLimiter.allow(key, 30, 60_000)) {
    return new Response(JSON.stringify({
      valid: false,
      error: lang === 'en' ? 'Too many attempts. Please wait a moment.' : 'Thử quá nhiều lần. Vui lòng chờ một chút.',
    }), {
      status: 429,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    });
  }
  const code = String(context.url.searchParams.get('code') ?? '');
  const productId = String(context.url.searchParams.get('product_id') ?? '');
  const term = Number(context.url.searchParams.get('term') ?? 1);
  if (![1, 3, 6, 12].includes(term)) {
    return new Response(JSON.stringify({ valid: false, error: lang === 'en' ? 'Invalid billing cycle.' : 'Chu kỳ thanh toán không hợp lệ.' }), {
      status: 400,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }
  const product = listCatalogProducts(true).filter(isCatalogProductOrderable).find((item) => item.id === productId);
  if (!product || !product.monthly_price) {
    return new Response(JSON.stringify({ valid: false, error: lang === 'en' ? 'Service plan is unavailable.' : 'Gói dịch vụ không khả dụng.' }), {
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
      return new Response(JSON.stringify({ valid: false, error: lang === 'en' ? 'Service plan is unavailable.' : 'Gói dịch vụ không khả dụng.' }), {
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
      return new Response(JSON.stringify({ valid: false, error: lang === 'en' ? 'Custom plans are unavailable.' : 'Cấu hình tự chọn hiện không khả dụng.' }), {
        status: 400,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }
    monthlyPrice = custom.monthlyPrice;
    panelType = expectedPanel;
  }
  const termCalc = calculateTermCharge(monthlyPrice, term);
  const result = evaluateCoupon(code, termCalc.finalSubtotal, panelType, { accountId: accountId ?? null, termMonths: term, productId: product.id });
  /* Unauthenticated callers get one generic invalid response so the
     endpoint is not an oracle for which codes exist/expired/exhausted.
     Signed-in customers keep the specific reason. */
  const shaped = !result.valid && !accountId
    ? { valid: false, error: 'Mã giảm giá không hợp lệ hoặc không áp dụng được cho đơn này.' }
    : result;
  const localizedResult = !shaped.valid && lang === 'en' && shaped.error
    ? { ...shaped, error: accountId ? couponErrEn(shaped.error) : 'This coupon code is invalid or does not apply to this order.' }
    : shaped;
  return new Response(JSON.stringify({ ...localizedResult, subtotal: termCalc.finalSubtotal, grossSubtotal: termCalc.grossSubtotal, termDiscount: termCalc.termDiscount }), {
    status: shaped.valid ? 200 : 400,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
};
