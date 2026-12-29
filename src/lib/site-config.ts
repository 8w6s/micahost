// Single place for UI numbers/text templates (no-hardcode rule, 2026-12-29).
// Change a value here; every surface reading it updates. Text with
// placeholders uses ${name} so copy stays in i18n/config, logic stays here.
export const siteConfig = {
  faq: {
    essentialQuestionIds: [2, 15, 4, 6, 16] as const,
    moreLabel: {
      vi: 'Xem ${qna_quantity} câu hỏi khác',
      en: 'See ${qna_quantity} more questions',
    },
  },
  landing: { sessionHours: 3, sleepHourlyVnd: 0 },
  wallet: {
    topupPresetsVnd: [10_000, 50_000, 100_000, 200_000, 500_000, 1_000_000] as const,
    topupDefaultVnd: 200_000,
    topupMinVnd: 10_000,
    topupMaxVnd: 100_000_000,
  },
  sleepPreview: { diskFeePerDayVnd: 267, diskFeeMonthlyCapVnd: 8_000 },
} as const;

export function template(text: string, vars: Record<string, string | number>): string {
  return text.replace(/\$\{(\w+)\}/g, (_, key) => String(vars[key] ?? `\${${key}}`));
}
