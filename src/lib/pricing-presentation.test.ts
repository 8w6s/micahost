import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { readFileSync } from 'node:fs';
import {
  DEFAULT_PRICING_CONFIG,
  diskFeeMonthlyForRamVnd,
  monthlyCapVnd,
  payByPlayHourlyVnd,
  sessionPriceForRamVnd,
  suggestedMonthlyPriceVnd,
} from '../../server/pricing';

/**
 * Pricing presentation: the giờ-có-trần/buổi/tháng comparison must show
 * real pricing-config values (not ad copy), and admin presets must be
 * fill-only (never auto-apply/save).
 */
test('4GB comparison example matches pricing config defaults', () => {
  const cfg = DEFAULT_PRICING_CONFIG;
  expect(sessionPriceForRamVnd(4, 3, cfg)).toBe(8_000);
  expect(sessionPriceForRamVnd(4, 5, cfg)).toBe(12_000);
  expect(payByPlayHourlyVnd(4, cfg)).toBe(360);
  expect(monthlyCapVnd(4, cfg)).toBe(95_000);
  expect(diskFeeMonthlyForRamVnd(4, cfg)).toBe(5_000);
  expect(suggestedMonthlyPriceVnd(4, cfg)).toBe(95_000);
  // Split-bill math shown on the page: 4 people, first session promo.
  expect(Math.ceil(8_000 / 4)).toBe(2_000);
  expect(Math.ceil(cfg.promo.firstSessionVnd / 4)).toBe(1_000);
});

test('PricingCompare reads config helpers, no hardcoded prices', () => {
  const src = readFileSync('src/components/PricingCompare.astro', 'utf8');
  expect(src).toContain('getPricingConfig()');
  expect(src).toContain('sessionPriceForRamVnd');
  expect(src).toContain('payByPlayHourlyVnd');
  expect(src).toContain('monthlyCapVnd');
  expect(src).toContain('suggestedMonthlyPriceVnd');
  expect(src).not.toMatch(/20_000|149_000|20\.000|149\.000/);
});

test('admin pricing presets fill the form only, never submit', () => {
  const src = readFileSync('src/components/AdminCoupons.astro', 'utf8');
  for (const preset of ['current', 'code', 'session']) {
    expect(src).toContain(`data-preset="${preset}"`);
  }
  // Preset buttons are type=button (outside the save form) and the
  // handler only sets input values — no submit/fetch/save call.
  expect(src).toContain('type="button" data-preset=');
  const handler = src.slice(src.indexOf('data-pricing-presets'));
  expect(handler).not.toContain('.submit(');
  expect(handler).not.toContain('fetch(');
  expect(handler).toContain('input.value = String(value)');
});

test('code page positioning uses real tier prices', () => {
  const src = readFileSync('src/pages/code/index.astro', 'utf8');
  expect(src).toContain('positionBody');
  expect(src).toContain('CODE_TIERS[0].monthlyPriceVnd');
});

test('estimator + refund surface read config and link the refund policy', () => {
  const src = readFileSync('src/components/PricingCompare.astro', 'utf8');
  expect(src).toContain('estimateSessionCost');
  expect(src).toContain('data-estimator-range');
  expect(src).toContain('href="/refund/"');
  // Order surface carries the same refund wording + Singapore estimate.
  const order = readFileSync('src/pages/order/index.astro', 'utf8');
  expect(order).toContain('pc.refundBody');
  expect(order).toContain('pc.pingShort');
  expect(order).toContain('href="/refund/"');
});

test('code scratch-card copy is gated on a real provider, not mock', () => {
  const src = readFileSync('src/pages/code/index.astro', 'utf8');
  expect(src).toContain('cardTopupAvailability()');
  expect(src).toContain("cardTopup.kind === 'http'");
  expect(src).toContain('t.cardClosedNote');
  expect(src).toContain('FREE_CODE_TIER.ramMb');
});
