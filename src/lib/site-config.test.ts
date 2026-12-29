import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { template } from './site-config';
import { vi } from './locales/vi';
import { en } from './locales/en';

describe('no-hardcode rule', () => {
  test('template fills ${qna_quantity}', () => {
    expect(template(vi.landing.faqMoreLabel, { qna_quantity: 30 })).toBe('Xem 30 câu hỏi khác');
    expect(template(en.landing.faqMoreLabel, { qna_quantity: 30 })).toBe('See 30 more questions');
  });
  test('FAQ count is derived, never a literal', () => {
    const src = readFileSync('src/components/FaqSection.astro', 'utf8');
    expect(src).toContain('const qna_quantity = questions.length - shown.length');
    expect(src).not.toMatch(/Xem \d+ câu hỏi/);
  });
  test('landing sleep price comes from config', () => {
    const src = readFileSync('src/pages/index.astro', 'utf8');
    expect(src).toContain('siteConfig.landing.sleepHourlyVnd');
    expect(src).not.toContain('<dd>0₫</dd>');
  });
});
