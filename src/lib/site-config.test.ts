import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { siteConfig, template } from './site-config';

describe('no-hardcode rule', () => {
  test('template fills ${qna_quantity}', () => {
    expect(template(siteConfig.faq.moreLabel.vi, { qna_quantity: 30 })).toBe('Xem 30 câu hỏi khác');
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
