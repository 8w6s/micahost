// Single place for UI numbers/text templates (no-hardcode rule, 2026-12-29).
// Change a value here; every surface reading it updates. Text with
// placeholders uses ${name} so copy stays in i18n/config, logic stays here.
export const siteConfig = {
  faq: {
    essentialQuestionIds: [2, 15, 4, 6, 16] as const,
    // Copy lives in locales (landing.faqMoreLabel, ${qna_quantity}).
  },
  // sleepHourlyVnd = play-hour meter while asleep (0); the disk/
  // world-keeping fee still applies by the day (docs/pricing.md).
  landing: { sessionHours: 3, sleepHourlyVnd: 0 },
  wallet: {
    topupPresetsVnd: [10_000, 50_000, 100_000, 200_000, 500_000, 1_000_000] as const,
    topupDefaultVnd: 200_000,
    topupMinVnd: 10_000,
    topupMaxVnd: 100_000_000,
  },
  // Demo panel sample = 4GB tier: disk fee 1.000 + 1.000x4 = 5.000/mo,
  // ceil(5.000/30) = 167/day. Keep in step with the 360/h sample rate
  // in GameServerPanel preview stats.
  sleepPreview: { diskFeePerDayVnd: 167, diskFeeMonthlyCapVnd: 5_000 },
} as const;

export function template(text: string, vars: Record<string, string | number>): string {
  return text.replace(/\$\{(\w+)\}/g, (_, key) => String(vars[key] ?? `\${${key}}`));
}
