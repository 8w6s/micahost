import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';

/* Regression (UI eval 2026-12-26): /customer/sessions/ showed 20.000 ₫
   instead of 8.000 ₫. Server rendered data-session-3h="8000" but JS read
   opt.dataset.session3h — undefined, because dataset only camelCases a
   hyphen followed by a lowercase letter (data-session-3h -> "session-3h").
   Same class: data-sr-5h-factor -> "sr-5hFactor", not dataset.sr5hFactor. */
const src = readFileSync('src/components/SessionRental.astro', 'utf8');

/** HTML dataset key for a data-* attribute name, per spec. */
function datasetKey(attr: string): string {
  return attr.replace(/^data-/, '').replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
}

describe('session price render attrs match dataset reads', () => {
  test('every price/factor attr maps to the dataset key the JS reads', () => {
    const attrs = [...src.matchAll(/\b(data-[a-z0-9-]+)=/g)].map((m) => m[1]);
    const keys = new Set(attrs.map(datasetKey));
    // The reads that drive the displayed price must resolve to rendered attrs.
    for (const read of src.matchAll(/dataset\.([A-Za-z0-9_]+)/g)) {
      const key = read[1];
      if (/session|factor|minPrice/i.test(key)) {
        expect(keys.has(key)).toBe(true);
      }
    }
    // No hyphen-before-digit attrs: their dataset key keeps the hyphen and
    // can never be read as dataset.<camelCase>.
    for (const attr of attrs) {
      expect(attr).not.toMatch(/-[0-9]/);
    }
  });

  test('no hard-coded 20000 price fallback; floor comes from server attr', () => {
    expect(src).not.toContain('|| 20000');
    expect(src).toContain('data-sr-min-price={SESSION_MIN_PRICE_VND}');
    expect(src).toContain('dataset.srMinPrice');
  });

  test('both create and bundle forms render the server session price', () => {
    const rendered = [...src.matchAll(/data-session3h-vnd=\{product\.session_3h_vnd\}/g)];
    expect(rendered.length).toBe(2);
    const reads = [...src.matchAll(/dataset\.session3hVnd/g)];
    expect(reads.length).toBe(2);
  });
});
