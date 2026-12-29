import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { splitLegalText } from '../src/lib/legal-links';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
const allSrc = () => readdirSync(join(root, 'src'), { recursive: true })
  .filter((f) => /\.(ts|astro)$/.test(String(f)))
  .map((f) => readFileSync(join(root, 'src', String(f)), 'utf8'))
  .join('\n');

// Comp33 (2026-12-28): knowledge base / help docs / tutorials /
// getting-started. Competitors publish it: Shockbyte (crawl <1h-2d)
// knowledgebase categories (Minecraft, Managing Your Server, Mods and
// Plugins) with getting-started + video tutorials; Apex (crawl 3-9h)
// guides with getting-started tutorials/videos in panel knowledgebase;
// BisectHosting (crawl 14h-1d) help center per game (Beginner's Guide
// per title, dozens of articles each) + Discord community; KingHost
// VN (crawl 1d) Vietnamese step-by-step guides + Discord/ticket 24/7;
// WHMCS (crawl 1-2d) knowledgebase categories/tags/keyword search +
// ticket-time article suggestions. Micahost truth: FAQ q1-q24 on the
// homepage only (VI/EN, no FAQ search), choosing guide /services/#guide,
// per-game spec pages /games/, searchable egg recipes /recipes/ (not
// support articles), legal/status/contact pages, in-panel hints incl.
// SFTP/SSH guidance, ticket in client area (account required), support
// hours 08:30-22:30 GMT+7, support email only when contact shows one.
// No KB/help-center/docs route, per-game tutorials, videos, or public
// Discord/forum community; Discord = OAuth sign-in + bot hosting.
describe('comp33 help/docs truth anchored to code', () => {
  test('no KB/docs/help route, community or video surface exists', () => {
    for (const route of ['help', 'docs', 'knowledgebase', 'kb', 'guides', 'tutorials', 'wiki', 'community', 'forum']) {
      expect(existsSync(join(root, 'src/pages', route))).toBe(false);
    }
    const src = allSrc();
    expect(src).not.toMatch(/discord\.gg|discord\.com\/invite|youtube\.com|youtu\.be/i);
    // UX32: FAQ gained a client filter over the existing 24 items
    // only — still no KB/article search (recipes/services is other data).
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    const faqSection = index.slice(index.indexOf('faq-section'));
    expect(faqSection).toContain('data-faq-filter');
    expect(faqSection).toContain('id="faq"');
  });

  test('help surfaces that do exist are real routes/anchors', () => {
    for (const page of ['contact', 'status', 'terms', 'privacy', 'refund', 'sla', 'services', 'games', 'recipes', 'code']) {
      expect(existsSync(join(root, 'src/pages', page, 'index.astro'))).toBe(true);
    }
    expect(read('src/pages/services/index.astro')).toContain('id="guide"');
    expect(read('src/components/EggRecipes.astro')).toContain('searchPlaceholder');
    expect(read('src/lib/locales/ui-vi.ts')).toContain('Dùng lệnh SFTP');
    expect(read('src/lib/locales/legal-vi.ts')).toContain('08:30–22:30 (GMT+7)');
    // Support email is conditional on configuration, ticket is the path.
    expect(read('src/pages/contact/index.astro')).toContain('MICAHOST_SUPPORT_EMAIL');
    expect(read('src/pages/contact/index.astro')).toContain('chưa mở email hỗ trợ');
  });

  test('FAQ q24 + help entry points published VI+EN, links resolve', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('chưa có kho kiến thức (knowledge base/help center)');
    expect(vi).toContain('không phải kênh hỗ trợ');
    expect(vi).toContain('chỉ lọc 35 câu hiện có, không phải kho bài hướng dẫn');
    expect(en).toContain('there is no knowledge base/help center');
    expect(en).toContain('it is not a support channel');
    expect(en).toContain('only filters these 35 questions, it is not a guide library');
    for (const copy of [vi, en]) {
      for (const path of ['/services/#guide', '/games/', '/recipes/', '/status/', '/contact/', '/customer/support/new/']) {
        expect(copy).toContain(path);
      }
    }
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('[m.landing.faq.q24, m.landing.faq.a24]');
    expect(index).toContain('data-help-entry-points');
    for (const href of ['/services/#guide', '/games/', '/recipes/', '/status/', '/contact/', '/customer/support/new/']) {
      expect(index).toContain(`href="${href}"`);
    }
    // Consolidation: footer, legal related nav and 404 reach the FAQ.
    expect(read('src/components/LegalPage.astro')).toContain('href="/faq/"');
    expect(read('src/components/SiteNotFound.astro')).toContain('href="/faq/"');
    // Contact copy states the gap and linkifies the anchors.
    expect(read('src/lib/locales/legal-vi.ts')).toContain('chưa có kho kiến thức');
    expect(read('src/lib/locales/legal-en.ts')).toContain('has no knowledge base');
    expect(splitLegalText('xem /#faq và /services/#guide').filter((p) => p.href).map((p) => p.href))
      .toEqual(['/#faq', '/services/#guide']);
    expect(splitLegalText('https://evil.example/#faq //evil.example/#faq').filter((p) => p.href)).toEqual([]);
  });
});
