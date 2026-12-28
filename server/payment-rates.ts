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

/* Hunt67: separator-typo guard. A VI admin typing 25.500 (thousands dot)
   into an en-GB/en-US number field submits 25.5; with no sanity range
   that priced PayPal/crypto 1000x off. Bounds are deliberately wide
   (JPY is the only listed fiat under 1,000 VND) so real rates never hit
   them, but a dropped/added thousands group always does. */
const FX_VND_RANGES: Record<string, [number, number]> = {
  JPY: [10, 2_000],
};
const FX_VND_DEFAULT_RANGE: [number, number] = [1_000, 200_000];

export function isConfiguredFxRate(currency: string, value: unknown) {
  if (!isConfiguredRate(value)) return false;
  const [min, max] = FX_VND_RANGES[currency.toUpperCase()] ?? FX_VND_DEFAULT_RANGE;
  const rate = Number(value);
  return rate >= min && rate <= max;
}

/* Stablecoins peg ~1 USD: 0.5-2 catches a thousands-separator slip
   without policing the peg. Other coins keep the wide positive range. */
export function isConfiguredCoinUsdRate(symbol: string, value: unknown) {
  if (!isConfiguredRate(value)) return false;
  const sym = symbol.toUpperCase();
  if (sym === 'USDT' || sym === 'USDC') {
    const rate = Number(value);
    return rate >= 0.5 && rate <= 2;
  }
  return true;
}
