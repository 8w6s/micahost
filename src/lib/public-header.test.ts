import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { HEADER_COLLAPSE_MAX_WIDTH, nextHeaderScrollState } from './public-header';

describe('public header scroll direction (bughunt14 M2)', () => {
  test('scrolling down past the header hides it', () => {
    expect(nextHeaderScrollState(400, 300, false, 'visible')).toBe('hidden');
  });
  test('scrolling up shows it again', () => {
    expect(nextHeaderScrollState(300, 400, false, 'hidden')).toBe('visible');
  });
  test('near the top it is always shown', () => {
    expect(nextHeaderScrollState(10, 400, false, 'hidden')).toBe('top');
  });
  test('an open mobile menu keeps it shown', () => {
    expect(nextHeaderScrollState(400, 300, true, 'visible')).toBe('top');
  });
  test('small jitter does not flip state', () => {
    expect(nextHeaderScrollState(402, 400, false, 'hidden')).toBe('hidden');
    expect(nextHeaderScrollState(398, 400, false, 'visible')).toBe('visible');
  });
});

describe('public header collapse breakpoint (bughunt14 M1)', () => {
  test('CSS collapse breakpoint matches the JS constant and covers tablet widths', () => {
    const css = readFileSync(new URL('../styles/global.css', import.meta.url), 'utf8');
    // The menu-button / collapsed-nav rules must live under a media query
    // at least as wide as the desktop row needs (~1100px), not the old 800px.
    expect(HEADER_COLLAPSE_MAX_WIDTH).toBeGreaterThanOrEqual(1100);
    const block = css.match(new RegExp(`@media \\(max-width: ${HEADER_COLLAPSE_MAX_WIDTH}px\\) \\{([\\s\\S]*?)\\n\\}`));
    expect(block).not.toBeNull();
    expect(block![1]).toContain('.product-menu-button');
    expect(block![1]).toContain('.product-nav.is-open');
    // Eval major 1: the collapsed panel rule must outrank the desktop
    // `.product-header nav { flex: 1 }` or the open menu stays squeezed
    // in the header row instead of dropping below it full-width.
    expect(block![1]).toContain('.product-header nav.product-nav');
    expect(block![1]).toContain('flex: 0 0 100%');
    expect(block![1]).toContain('html.menu-open');
  });
});
