import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { splitLegalText } from '../src/lib/legal-links';
import { resolveSupportEmail } from '../src/lib/support-email';
import { vi } from '../src/lib/locales/vi';
import { en } from '../src/lib/locales/en';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
const hrefs = (text: string) => splitLegalText(text).filter((p) => p.href).map((p) => p.href);

// Bughunt66 (2026-12-28): adversarial help/links pass after comp33.
// Findings: FAQ answers named help paths as plain text (a24's guide /
// games / recipes / status / contact / ticket paths were not tappable
// on mobile); the legal-links guard was ASCII-only, so Vietnamese
// "dịch vụ/panel/node" linkified a stray /panel/ and an email glued
// to a URL became a mailto; uppercase paths/anchors linked dead
// targets; only the home footer reached the FAQ; the ticket form
// never stated support hours; a plus-tagged no-reply or malformed
// MICAHOST_SUPPORT_EMAIL was shown as a working support inbox.
// No KB CMS built (feature freeze).
describe('bughunt66 help/links adversarial', () => {
  test('legal-links: evil/glued/word-fragment URLs never linkify', () => {
    for (const text of [
      'xem https://evil.example/#faq',
      'xem https://evil.example/services/#guide',
      'xem //evil.example/services/',
      'xem //evil.example/#faq',
      'dịch vụ/panel/node hỗ trợ',
      'kick/ban/OP bằng lệnh console',
      'xem https://user@evil.example/ nhé',
      '5/10/20 buổi',
      'đường dẫn /FAQ/ và /services/#GUIDE',
    ]) {
      expect(hrefs(text).filter((h) => h?.includes('evil') || h === '/panel/' || h === '/ban/' || h === '/FAQ/')).toEqual([]);
    }
    expect(hrefs('https://evil.example/#faq')).toEqual([]);
    expect(hrefs('//evil.example/services/')).toEqual([]);
    expect(hrefs('dịch vụ/panel/node')).toEqual([]);
    expect(hrefs('/customer/../admin/')).toEqual(['/customer/']);
    // Real same-site paths/anchors/emails still linkify.
    expect(hrefs('mở /customer/support/new/ hoặc xem /#faq và /services/#guide')).toEqual([
      '/customer/support/new/', '/#faq', '/services/#guide',
    ]);
    expect(hrefs('Email: Support@Example.com.')).toEqual(['mailto:Support@Example.com']);
    expect(hrefs('/#faq_1')).toEqual(['/#faq_1']);
  });

  test('FAQ answers linkify help paths VI+EN, no stray links', () => {
    for (const m of [vi, en]) {
      expect(hrefs(m.landing.faq.a24)).toEqual([
        '/services/#guide', '/games/', '/recipes/', '/status/', '/contact/', '/customer/support/new/',
      ]);
      expect(hrefs(m.landing.faq.a22)).toEqual(['/status/']);
      for (const [key, answer] of Object.entries(m.landing.faq)) {
        if (!key.startsWith('a')) continue;
        for (const href of hrefs(answer)) {
          expect(href).not.toContain('evil');
          expect(href).not.toBe('/panel/');
        }
      }
    }
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('splitLegalText(para)'); // UX34: answers split into paragraphs, each linkified
    expect(index).toContain('faq-inline-link');
    // Anchor targets exist and clear the sticky header.
    expect(index).toContain('id="faq"');
    expect(read('src/pages/services/index.astro')).toContain('id="guide"');
    expect(read('src/styles/global.css')).toContain('scroll-padding-top: 88px');
  });

  test('every public footer reaches the FAQ', () => {
    for (const rel of [
      'src/pages/index.astro', 'src/pages/services/index.astro', 'src/pages/[service].astro',
      'src/pages/code/index.astro', 'src/pages/order/index.astro', 'src/pages/recipes/index.astro',
      'src/pages/recipes/[id].astro', 'src/pages/status/index.astro',
      'src/components/GamesShell.astro', 'src/components/LegalPage.astro',
      'src/components/SiteNotFound.astro',
    ]) {
      const src = read(rel);
      const footer = src.slice(src.lastIndexOf('<footer'));
      expect(footer).toContain('href="/faq/"');
      expect(footer).toContain('href="/contact/"');
    }
    // 404 recovery: services, home, FAQ, contact.
    const notFound = read('src/components/SiteNotFound.astro');
    for (const href of ['/services/', '/', '/faq/', '/contact/']) {
      expect(notFound).toContain(`href="${href}"`);
    }
  });

  test('ticket form states support hours; hours agree everywhere', () => {
    expect(read('src/lib/locales/customer-vi.ts')).toContain('Giờ hỗ trợ 08:30–22:30 (GMT+7) hàng ngày');
    expect(read('src/lib/locales/customer-en.ts')).toContain('Support hours are 08:30-22:30 (GMT+7) daily');
    for (const rel of ['src/lib/locales/vi.ts', 'src/lib/locales/legal-vi.ts']) {
      expect(read(rel)).toContain('08:30–22:30 (GMT+7)');
    }
    for (const rel of ['src/lib/locales/en.ts', 'src/lib/locales/legal-en.ts']) {
      expect(read(rel)).toMatch(/08:30[-–]22:30 \(GMT\+7\)/);
    }
    // No 24/7 support promise anywhere in public copy.
    for (const rel of ['src/lib/locales/vi.ts', 'src/lib/locales/en.ts', 'src/lib/locales/customer-vi.ts', 'src/lib/locales/customer-en.ts']) {
      expect(read(rel)).not.toMatch(/hỗ trợ 24\/7|support 24\/7|24\/7 support/i);
    }
  });

  test('support email env states: no-reply variants and malformed values hidden', () => {
    for (const bad of [
      'no-reply+support@micahost.example', 'donotreply+1@x.com', 'mailer-daemon@x.com',
      '"support@x.com"', 'support@x.com.', 'a@b..c', 'a@-bad.com', 'a@bad-.com',
      'support@[127.0.0.1]', 's@x.c', 'support@localhost', '', undefined,
    ]) {
      expect(resolveSupportEmail(bad)).toBe('');
    }
    expect(resolveSupportEmail('support@micahost.example')).toBe('support@micahost.example');
    expect(resolveSupportEmail('Micahost <support@micahost.example>')).toBe('support@micahost.example');
    expect(resolveSupportEmail('support+tag@x.com')).toBe('support+tag@x.com');
  });

  test('Discord copy never implies a support channel; recipes search is recipes', () => {
    expect(vi.landing.faq.a24).toContain('không phải kênh hỗ trợ');
    expect(en.landing.faq.a24).toContain('it is not a support channel');
    const src = ['src/pages/index.astro', 'src/components/PublicNav.astro', 'src/components/SiteNotFound.astro']
      .map(read).join('\n');
    expect(src).not.toMatch(/discord\.gg|discord\.com\/invite/i);
    expect(read('src/lib/locales/surfaces-vi.ts')).toContain("searchPlaceholder: 'Tìm công thức, plugin, tác giả…");
    expect(read('src/lib/locales/surfaces-en.ts')).toContain("searchPlaceholder: 'Search recipes, plugins, authors…");
  });
});
