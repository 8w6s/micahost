/**
 * Sessions-per-week → 30-day cost estimate for the pricing surface.
 *
 * Pure math only: every price comes from the caller (PricingCompare reads
 * the admin-editable pricing config in server/pricing.ts), so the estimate
 * can never drift from what the shop actually charges. The window is a
 * rolling 30 days to match the pay-by-play cap, so sessions in the window
 * are sessionsPerWeek × 30/7 — an average, not a whole number of sessions.
 * Session billing itself is per whole session; the UI says so.
 */

export interface SessionEstimateInput {
  sessionsPerWeek: number;
  /** Length of one session in hours (3 for the standard session). */
  sessionHours: number;
  /** Price of one whole session, VND. */
  sessionPriceVnd: number;
  /** Pay-by-play price per awake hour, VND. */
  hourlyVnd: number;
  /** Rolling 30-day cap for hourly + world fee, VND. */
  capVnd: number;
  /** Monthly 24/7 anchor price for the same RAM, VND. */
  monthlyVnd: number;
  /** World/disk fee per 30 days while asleep, VND (counts toward cap). */
  diskFeeVnd: number;
  /** Awake hours per 30 days at which the disk fee is waived. */
  diskWaiverAwakeHours: number;
}

export interface SessionEstimate {
  sessionsPerWeek: number;
  /** Average sessions in a rolling 30 days (fractional). */
  sessionsPer30Days: number;
  /** Play hours in 30 days at that rhythm. */
  playHoursPer30Days: number;
  /** Whole-session bundle cost averaged over 30 days, VND. */
  sessionCostVnd: number;
  /** Hourly cost before the cap (play hours + disk fee), VND. */
  hourlyRawVnd: number;
  /** Hourly cost after the 30-day cap, VND. */
  hourlyCostVnd: number;
  /** Disk fee included above (0 when waived). */
  diskFeeChargedVnd: number;
  diskWaived: boolean;
  capReached: boolean;
  monthlyVnd: number;
  /** Monthly anchor minus capped hourly estimate (can be negative). */
  monthlyMinusHourlyVnd: number;
  /** Which of the three ways to pay is cheapest at this rhythm. */
  cheapest: 'session' | 'hourly' | 'monthly';
}

export const ESTIMATOR_MIN_SESSIONS_PER_WEEK = 1;
export const ESTIMATOR_MAX_SESSIONS_PER_WEEK = 7;
export const ESTIMATOR_DEFAULT_SESSIONS_PER_WEEK = 2;

const clampSessions = (value: number): number => {
  if (!Number.isFinite(value)) return ESTIMATOR_DEFAULT_SESSIONS_PER_WEEK;
  return Math.min(
    ESTIMATOR_MAX_SESSIONS_PER_WEEK,
    Math.max(ESTIMATOR_MIN_SESSIONS_PER_WEEK, Math.round(value)),
  );
};

const nonNeg = (value: number): number =>
  Number.isFinite(value) && value > 0 ? value : 0;

export function estimateSessionCost(input: SessionEstimateInput): SessionEstimate {
  const sessionsPerWeek = clampSessions(input.sessionsPerWeek);
  const sessionHours = nonNeg(input.sessionHours);
  const sessionsPer30Days = (sessionsPerWeek * 30) / 7;
  const playHoursPer30Days = sessionsPer30Days * sessionHours;

  const sessionCostVnd = Math.round(sessionsPer30Days * nonNeg(input.sessionPriceVnd));

  // Matches server/shop/sleep.ts diskFeeWaived: awake >= threshold, so a
  // threshold of 0 (admin-allowed) waives the fee entirely.
  const diskWaived = playHoursPer30Days >= nonNeg(input.diskWaiverAwakeHours);
  const diskFeeChargedVnd = diskWaived ? 0 : Math.round(nonNeg(input.diskFeeVnd));
  const hourlyRawVnd = Math.round(playHoursPer30Days * nonNeg(input.hourlyVnd))
    + diskFeeChargedVnd;
  const capVnd = nonNeg(input.capVnd);
  const hourlyCostVnd = capVnd > 0 ? Math.min(capVnd, hourlyRawVnd) : hourlyRawVnd;

  const monthlyVnd = Math.round(nonNeg(input.monthlyVnd));
  const cheapest = sessionCostVnd <= hourlyCostVnd && sessionCostVnd <= monthlyVnd
    ? 'session'
    : hourlyCostVnd <= monthlyVnd
      ? 'hourly'
      : 'monthly';

  return {
    sessionsPerWeek,
    sessionsPer30Days,
    playHoursPer30Days,
    sessionCostVnd,
    hourlyRawVnd,
    hourlyCostVnd,
    diskFeeChargedVnd,
    diskWaived,
    capReached: capVnd > 0 && hourlyRawVnd >= capVnd,
    monthlyVnd,
    monthlyMinusHourlyVnd: monthlyVnd - hourlyCostVnd,
    cheapest,
  };
}
