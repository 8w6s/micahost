import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { estimateSessionCost, type SessionEstimateInput } from './session-estimator';
import {
  DEFAULT_PRICING_CONFIG,
  diskFeeMonthlyForRamVnd,
  monthlyCapVnd,
  payByPlayHourlyVnd,
  sessionPriceForRamVnd,
  suggestedMonthlyPriceVnd,
} from '../../server/pricing';

/** 4GB example exactly as PricingCompare builds it from pricing config. */
const cfg = DEFAULT_PRICING_CONFIG;
const base: SessionEstimateInput = {
  sessionsPerWeek: 2,
  sessionHours: 3,
  sessionPriceVnd: sessionPriceForRamVnd(4, 3, cfg),
  hourlyVnd: payByPlayHourlyVnd(4, cfg),
  capVnd: monthlyCapVnd(4, cfg),
  monthlyVnd: suggestedMonthlyPriceVnd(4, cfg) ?? 0,
  diskFeeVnd: diskFeeMonthlyForRamVnd(4, cfg),
  diskWaiverAwakeHours: cfg.diskWaiverAwakeHoursMonthly,
};

test('2 sessions/week: hourly estimate vs session bundle vs monthly anchor', () => {
  const est = estimateSessionCost(base);
  // 2 × 30/7 ≈ 8,57 sessions ≈ 25,7 play hours in a rolling 30 days.
  expect(est.sessionsPer30Days).toBeCloseTo(8.571, 3);
  expect(est.playHoursPer30Days).toBeCloseTo(25.714, 3);
  // Sessions: 8,571 × 8.000 ₫ averaged (billed per whole session).
  expect(est.sessionCostVnd).toBe(68_571);
  // Hourly: 25,714h × 360 ₫ = 9.257 ₫ + 5.000 ₫ world fee (under the
  // 30 awake-hour waiver) = 14.257 ₫, far under the 95.000 ₫ cap/monthly.
  expect(est.diskWaived).toBe(false);
  expect(est.diskFeeChargedVnd).toBe(5_000);
  expect(est.hourlyCostVnd).toBe(14_257);
  expect(est.capReached).toBe(false);
  expect(est.monthlyVnd).toBe(95_000);
  expect(est.monthlyMinusHourlyVnd).toBe(80_743);
  expect(est.cheapest).toBe('hourly');
});

test('disk fee waiver kicks in at 30 awake hours (3 sessions/week)', () => {
  const est = estimateSessionCost({ ...base, sessionsPerWeek: 3 });
  expect(est.playHoursPer30Days).toBeCloseTo(38.571, 3);
  expect(est.diskWaived).toBe(true);
  expect(est.diskFeeChargedVnd).toBe(0);
  // 38,571h × 360 ₫ = 13.886 ₫ — less than 2/week because the world fee
  // drops out; the UI must explain that instead of hiding it.
  expect(est.hourlyCostVnd).toBe(13_886);
  expect(est.sessionCostVnd).toBe(102_857);
});

test('daily sessions still stay under the cap at 4GB prices', () => {
  const est = estimateSessionCost({ ...base, sessionsPerWeek: 7 });
  expect(est.sessionsPer30Days).toBe(30);
  expect(est.playHoursPer30Days).toBe(90);
  expect(est.sessionCostVnd).toBe(240_000);
  expect(est.hourlyCostVnd).toBe(32_400);
  expect(est.capReached).toBe(false);
});

test('cap binds when hourly price is high: never above cap or monthly', () => {
  const est = estimateSessionCost({
    ...base, sessionsPerWeek: 7, hourlyVnd: 5_000,
  });
  expect(est.hourlyRawVnd).toBe(450_000);
  expect(est.hourlyCostVnd).toBe(95_000);
  expect(est.capReached).toBe(true);
  expect(est.monthlyMinusHourlyVnd).toBe(0);
});

test('sessions per week is clamped to the slider range', () => {
  expect(estimateSessionCost({ ...base, sessionsPerWeek: 0 }).sessionsPerWeek).toBe(1);
  expect(estimateSessionCost({ ...base, sessionsPerWeek: 99 }).sessionsPerWeek).toBe(7);
  expect(estimateSessionCost({ ...base, sessionsPerWeek: Number.NaN }).sessionsPerWeek).toBe(2);
  expect(estimateSessionCost({ ...base, sessionsPerWeek: 2.6 }).sessionsPerWeek).toBe(3);
});

test('broken price inputs degrade to zero instead of NaN', () => {
  const est = estimateSessionCost({
    ...base,
    sessionPriceVnd: Number.NaN,
    hourlyVnd: -1,
    monthlyVnd: Number.POSITIVE_INFINITY,
  });
  expect(est.sessionCostVnd).toBe(0);
  expect(Number.isFinite(est.hourlyCostVnd)).toBe(true);
  expect(est.monthlyVnd).toBe(0);
});

test('hunt16: waiver threshold 0 means disk always waived (matches server sleep.ts)', () => {
  const est = estimateSessionCost({ ...base, sessionsPerWeek: 1, diskWaiverAwakeHours: 0 });
  expect(est.diskWaived).toBe(true);
  expect(est.diskFeeChargedVnd).toBe(0);
});
