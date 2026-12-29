import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

function astroFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? astroFiles(path) : path.endsWith('.astro') ? [path] : [];
  });
}

describe('ux-audit3 regressions', () => {
  test('every pattern attribute compiles under the v flag Chrome uses', () => {
    // Unescaped hyphen in a character class throws under 'v', which
    // silently kills client validation + logs a console error.
    const patterns: string[] = [];
    for (const file of astroFiles(join(import.meta.dir, '..', 'src'))) {
      for (const match of readFileSync(file, 'utf8').matchAll(/pattern="([^"]+)"/g)) {
        patterns.push(match[1]);
      }
    }
    expect(patterns.length).toBeGreaterThan(0);
    for (const pattern of patterns) {
      expect(() => new RegExp(pattern, 'v')).not.toThrow();
    }
  });

  test('publish price inputs accept the free tier 0 so the bulk form can submit', () => {
    const src = read('src/components/AdminPublish.astro');
    expect(src).toContain('name={`price::${c.id}`}');
    expect(src).not.toContain('min="1000" max="100000000" step="1000"');
    expect(src).toContain('min="0" max="100000000" step="1000"');
  });

  test('session create preview applies the first-session promo like the server', () => {
    const src = read('src/components/SessionRental.astro');
    expect(src).toContain('firstSessionPromoEligible(account.id)');
    expect(src).toContain('data-sr-promo-vnd');
    expect(src).toContain('total = promoVnd');
  });

  test('order sticky CTA is disabled while checkout is paused', () => {
    const src = read('src/pages/order/index.astro');
    expect(src).toContain('data-pub-checkout-paused');
    expect(src).toContain("stickyBtn.dataset.pubCheckoutPaused === '1'");
  });

  test('customer overview surfaces registered interest', () => {
    const src = read('src/components/CustomerWorkspace.astro');
    expect(src).toContain('myInterests(account.id)');
    expect(src).toContain('myInterestEntries.length');
  });
});
