import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { surfacesVi } from '../src/lib/locales/surfaces-vi';
import { surfacesEn } from '../src/lib/locales/surfaces-en';
import { legalVi } from '../src/lib/locales/legal-vi';
import { legalEn } from '../src/lib/locales/legal-en';

// Competitor refresh 4 (2026-12-27): .micasnap portability was built in the
// panel but invisible on every public surface, while rivals advertise
// importer/backup/world-download. Guard the launch copy that fixed that:
// pricing compare card, game-detail backup fact, and the terms clause must
// keep naming the file, the 7-day post-expiry window, and the honest limits
// (manual jars excluded, secrets excluded/redacted) in both locales.
test('pricing compare names .micasnap portability + 7-day window (VI/EN)', () => {
  for (const pc of [surfacesVi.pricingCompare, surfacesEn.pricingCompare]) {
    expect(pc.snapTitle).toContain('.micasnap');
    expect(pc.snapBody).toContain('7');
    expect(pc.snapBody).toContain('Modrinth');
  }
  expect(surfacesVi.pricingCompare.snapBody).toContain('Jar tự tải tay không nằm trong file');
  expect(surfacesEn.pricingCompare.snapBody).toContain('Manually uploaded jars are not in the file');
});

test('game detail backup fact mentions .micasnap export window', () => {
  expect(surfacesVi.gameDetail.backupFact).toContain('.micasnap');
  expect(surfacesVi.gameDetail.backupFact).toContain('7 ngày');
  expect(surfacesEn.gameDetail.backupFact).toContain('.micasnap');
  expect(surfacesEn.gameDetail.backupFact).toContain('7 days');
});

test('terms section 4 documents export + 7-day window, sessions excluded', () => {
  const vi = legalVi.terms.sections[3];
  const en = legalEn.terms.sections[3];
  const viText = [...vi.paragraphs, ...(vi.bullets ?? [])].join('\n');
  const enText = [...en.paragraphs, ...(en.bullets ?? [])].join('\n');
  expect(viText).toContain('.micasnap');
  expect(viText).toContain('7 ngày kể từ ngày hết hạn');
  expect(viText).toContain('không gồm buổi chơi');
  expect(enText).toContain('.micasnap');
  expect(enText).toContain('7 days from the expiry date');
  expect(enText).toContain('play sessions excluded');
  // Same structure both locales (parity): 2 paragraphs + 2 bullets.
  expect(vi.paragraphs.length).toBe(en.paragraphs.length);
  expect((vi.bullets ?? []).length).toBe((en.bullets ?? []).length);
});

test('PricingCompare renders the snapshot card with the snapshot icon', () => {
  const astro = readFileSync(join(import.meta.dir, '../src/components/PricingCompare.astro'), 'utf8');
  expect(astro).toContain('name="mica-snapshot"');
  expect(astro).toContain('t.snapTitle');
  expect(astro).toContain('t.snapBody');
});
