import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// UX37 (2026-12-28): user feedback on latest screenshots — privacy
// section 4 on mobile needs a drawer, UI getting worse, font lost.
// Font root cause measured in real Chrome: latin+vietnamese Google
// Sans Flex subsets load fine (CSP font-src 'self' ok, Varela never
// downloads), but computed font-variation-settings was "normal" on
// body/h1/p: the `font:` shorthand on body reset the 'ROND' 100 set
// on :root, so rounded terminals never painted. Drawer: native
// <details> contents for every legal section + FAQ topics.
describe('ux37 font + section drawer', () => {
  test('body font keeps ROND axis (no shorthand reset)', () => {
    const css = read('src/styles/global.css');
    expect(css).toContain("@import '@fontsource-variable/google-sans-flex/rond.css';");
    const body = css.match(/\nbody \{[^}]+\}/)?.[0] ?? '';
    expect(body).toContain("font-variation-settings: 'ROND' 100");
    expect(body).toContain('font-family: var(--font-ui)');
    // The regression: shorthand on body resets variation settings.
    expect(body).not.toMatch(/font:\s*16px/);
    expect(css).toContain("--font-ui: 'Google Sans Flex Variable', 'Varela Round', system-ui, sans-serif;");
  });

  test('public pages preload latin (+vietnamese for VI) font subsets', () => {
    const seo = read('src/components/SeoMeta.astro');
    expect(seo).toContain('google-sans-flex-latin-rond-normal.woff2?url');
    expect(seo).toContain('google-sans-flex-vietnamese-rond-normal.woff2?url');
    expect(seo).toContain('rel="preload"');
    expect(seo).toContain("lang !== 'en'");
  });

  test('legal pages expose every section in the contents drawer', () => {
    const legal = read('src/components/LegalPage.astro');
    expect(legal).toContain('<SectionDrawer');
    expect(legal).toContain("sec.id ?? `section-${i + 1}`");
    expect(legal).toContain('class="sd-links"');
    expect(legal).toContain('data-sd-short={sec.nav}');
    // Old 2-chip jump nav is gone; deep-link ids stay in locales.
    expect(legal).not.toContain('legal-jump');
    for (const f of ['src/lib/locales/legal-vi.ts', 'src/lib/locales/legal-en.ts']) {
      const s = read(f);
      expect(s).toContain('"id": "retention"');
      expect(s).toContain('"id": "cookies"');
    }
    // Short pages (contact, 1 visible section) get no drawer.
    expect(legal).toContain('numbered.length >= 3');
  });

  test('drawer is native details with modal sheet enhancement', () => {
    const comp = read('src/components/SectionDrawer.astro');
    expect(comp).toContain('<details');
    expect(comp).toContain('data-section-drawer');
    expect(comp).toContain('data-sd-close');
    expect(comp).toContain('initSectionDrawers');
    const lib = read('src/lib/section-drawer.ts');
    for (const k of ['Escape', 'aria-modal', 'inert', 'IntersectionObserver', 'aria-current', 'prefers-reduced-motion', 'trigger.focus']) {
      expect(lib).toContain(k);
    }
    const css = read('src/styles/global.css');
    expect(css).toContain('.section-drawer[data-enhanced][open] .section-drawer-panel');
    expect(css).toContain('animation: sd-rise .24s var(--ease-drawer)');
    expect(css).toContain('.sd-links a { display: flex; align-items: center; gap: 10px; min-height: 44px;');
  });

  test('FAQ topics collapse into the same drawer on mobile', () => {
    const home = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(home).toContain('<SectionDrawer');
    expect(home).toContain('faq-contents');
    expect(home).toContain('data-faq-topics');
    expect(home).toContain('href="#faq-q28"');
  });

  test('contents icon is an original mica icon', () => {
    expect(read('src/components/Icon.astro')).toContain("'mica-list'");
    expect(read('src/lib/ui.ts')).toContain("| 'list'");
  });
});
