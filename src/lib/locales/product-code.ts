// Bilingual labels for product codes (src/lib/id.ts owns the code
// format/region table; display copy lives here with the other locales).
export const productServiceLabels = {
  G: { vi: 'Server game', en: 'Game server' },
  C: { vi: 'Code / Bot', en: 'Code / Bot' },
  H: { vi: 'Hosting ứng dụng', en: 'App hosting' },
  V: { vi: 'VPS', en: 'VPS' },
} as const;

export const productRegionLabels: Record<string, {
  areaLabel: { vi: string; en: string };
  city: { vi: string; en: string };
}> = {
  '81': { areaLabel: { vi: 'châu Á', en: 'Asia' }, city: { vi: 'Singapore', en: 'Singapore' } },
  '82': { areaLabel: { vi: 'châu Á', en: 'Asia' }, city: { vi: 'Tokyo', en: 'Tokyo' } },
  '83': { areaLabel: { vi: 'châu Á', en: 'Asia' }, city: { vi: 'Hà Nội', en: 'Hanoi' } },
  '11': { areaLabel: { vi: 'Bắc Mỹ', en: 'North America' }, city: { vi: 'Los Angeles', en: 'Los Angeles' } },
  '41': { areaLabel: { vi: 'châu Âu', en: 'Europe' }, city: { vi: 'Frankfurt', en: 'Frankfurt' } },
};
