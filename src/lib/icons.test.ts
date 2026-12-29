import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';

// bughunt14 L5: no dead icon bodies, no silent fallback drift. Every
// IconName has exactly one body and every body is reachable via the union.
describe('icon registry', () => {
  const ui = readFileSync(new URL('./ui.ts', import.meta.url), 'utf8');
  const icon = readFileSync(new URL('../components/Icon.astro', import.meta.url), 'utf8');
  const union = new Set(
    [...ui.match(/export type IconName =([\s\S]*?);/)![1].matchAll(/'([a-z0-9-]+)'/g)].map((m) => m[1]),
  );
  const bodies = [...icon.matchAll(/'(mica-[a-z0-9-]+)':/g)].map((m) => m[1].slice(5));

  test('every union member has a body', () => {
    expect([...union].filter((name) => !bodies.includes(name))).toEqual([]);
  });
  test('no unreachable or duplicate bodies', () => {
    expect(bodies.filter((name) => !union.has(name))).toEqual([]);
    expect(bodies.length).toBe(new Set(bodies).size);
  });
  test('unknown names warn in dev instead of silently boxing', () => {
    expect(icon).toContain('unknown icon name');
    expect(icon).toContain('data-icon-unknown');
  });
});
