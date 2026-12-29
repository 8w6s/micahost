import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// UX32 (2026-12-28): help findability on mobile. Before: FAQ was
// footer-only (header nav had no FAQ/contact), 24 answers had no
// filter and no per-question anchor, so from home/games/code/order
// the path was scroll-to-footer -> FAQ -> scan 24 summaries; panel/
// customer had ticket nav but no self-serve FAQ entry; help chips
// were ~32px. Client filter over existing FAQ only — no KB CMS.
describe('ux32 help findability', () => {
  test('public nav reaches FAQ in menu -> FAQ, every public page', () => {
    expect(read('src/lib/routes.ts')).toContain("{ href: '/faq/', key: 'faq' }");
    expect(read('src/components/PublicNav.astro')).toContain('faq: m.common.faq');
    // Footer FAQ/contact already on all public pages (hunt66) stays.
    for (const f of ['src/pages/index.astro', 'src/pages/order/index.astro', 'src/pages/code/index.astro', 'src/components/GamesShell.astro', 'src/components/SiteNotFound.astro']) {
      expect(read(f)).toContain('href="/faq/"');
      expect(read(f)).toContain('href="/contact/"');
    }
  });

  test('FAQ filter is client-only over 24 items, diacritic-insensitive', () => {
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('data-faq-filter');
    expect(index).toContain('id="faq-filter-input"');
    expect(index).toContain('type="search"');
    expect(index).toContain("normalize('NFD')");
    expect(index).toContain('data-faq-no-results');
    expect(index).toContain('data-faq-filter-clear');
    // No-results sets ticket-hours expectation, not a dead end.
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('08:30–22:30 (GMT+7), gửi ngoài giờ thì chờ cửa sổ hỗ trợ tiếp theo');
    expect(en).toContain('support hours are 08:30–22:30 (GMT+7)');
    // q24 truth: filter != guide library, still no KB.
    expect(vi).toContain('chỉ lọc 35 câu hiện có, không phải kho bài hướng dẫn');
    expect(en).toContain('only filters these 35 questions, it is not a guide library');
  });

  test('common problems deep-link to the answer, hash opens it', () => {
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('data-faq-topics');
    for (const href of ['href="/#payment-flow"', 'href="#faq-q16"', 'href="#faq-q8"', 'href="#faq-q3"', 'href="#faq-q19"', 'href="/refund/"']) {
      expect(index).toContain(href);
    }
    expect(index).toContain('id={`faq-q${n}`}');
    expect(index).toContain('data-faq-item');
    expect(index).toContain('openFromHash');
    expect(read('src/styles/global.css')).toContain('.faq-list details { scroll-margin-top: 96px; }');
  });

  test('help chips and filter controls are 44px targets', () => {
    const css = read('src/styles/global.css');
    expect(css).toContain('.faq-help-links a { display: inline-flex; align-items: center; min-height: 44px;');
    expect(css).toContain('.faq-filter input { flex: 1; min-width: 0; min-height: 48px;');
    expect(css).toContain('.faq-filter button { min-height: 44px;');
    expect(css).toContain('.footer-col a { display: flex; align-items: center; min-height: 44px;');
  });

  test('customer support list offers FAQ + hours before a ticket', () => {
    const ws = read('src/components/CustomerWorkspace.astro');
    expect(ws).toContain('data-support-help-row');
    expect(ws).toContain('href="/faq/"');
    expect(ws).toContain('c.support.helpRowHours');
    expect(read('src/lib/locales/customer-vi.ts')).toContain('Giờ hỗ trợ 08:30–22:30 (GMT+7); gửi ticket ngoài giờ thì chờ cửa sổ hỗ trợ tiếp theo.');
    expect(read('src/lib/locales/customer-en.ts')).toContain('Support hours 08:30–22:30 (GMT+7)');
  });
});
