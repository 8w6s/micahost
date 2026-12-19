/*
 * DB mới không còn seed tỷ giá mặc định; mọi giá trị dương hợp lệ (kể cả
 * 1 USD cho stablecoin USDT/USDC hay các mốc phổ biến như 25400/168) đều
 * do quản trị viên chủ động lưu nên phải được chấp nhận nguyên vẹn.
 */
function isConfiguredRate(value: unknown) {
  if (typeof value !== 'number' && typeof value !== 'string') return false;
  if (typeof value === 'string' && value.trim() === '') return false;
  const rate = Number(value);
  return Number.isFinite(rate) && rate > 0 && rate <= 10_000_000;
}

export function isConfiguredFxRate(_currency: string, value: unknown) {
  return isConfiguredRate(value);
}

export function isConfiguredCoinUsdRate(_symbol: string, value: unknown) {
  return isConfiguredRate(value);
}
