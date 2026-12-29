import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Design1 guards (animate + web-design-guidelines skills):
// motion stays gated, reduced-motion safe, and anime.js stays scoped
// to the landing hero price-facts stagger.
const root = join(import.meta.dir, '../..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

function walk(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(root, dir))) {
    const rel = `${dir}/${name}`;
    if (statSync(join(root, rel)).isDirectory()) out.push(...walk(rel, exts));
    else if (exts.some((e) => name.endsWith(e))) out.push(rel);
  }
  return out;
}
const styleFiles = [...walk('src/styles', ['.css']), ...walk('src/components', ['.astro'])];
const allCss = styleFiles.map((f) => [f, read(f)] as const);

describe('design1 motion guards', () => {
  test('no transition: all, no ease-in on UI (ease-in-out is fine)', () => {
    for (const [file, css] of allCss) {
      expect(css, file).not.toMatch(/transition:\s*all\b/);
      // bare ease-in not followed by -out
      expect(css, file).not.toMatch(/\bease-in(?!-out)\b/);
    }
  });

  test('UI transition durations stay <= 300ms (progress/spinner animation exempt)', () => {
    for (const [file, css] of allCss) {
      for (const m of css.matchAll(/transition:[^;{}]+/g)) {
        for (const d of m[0].matchAll(/(\d*\.?\d+)(ms|s)\b/g)) {
          const ms = d[2] === 's' ? Number(d[1]) * 1000 : Number(d[1]);
          expect(ms, `${file}: ${m[0].trim()}`).toBeLessThanOrEqual(300);
        }
      }
    }
  });

  test('hover lift is gated behind real hover + fine pointer', () => {
    const global = read('src/styles/global.css');
    expect(global).toContain('@media (hover: hover) and (pointer: fine) { .plan-card:hover');
    for (const [file, css] of allCss) {
      for (const line of css.split('\n')) {
        if (/:hover[^{]*\{[^}]*transform:/.test(line) && !line.includes('@media (hover: hover)')) {
          throw new Error(`${file}: ungated hover transform: ${line.trim()}`);
        }
      }
    }
  });

  test('dark theme tokens everywhere', () => {
    const global = read('src/styles/global.css');
    expect(global).not.toContain('--dim: #8f8f9a');
    expect(global).toContain('--dim: #a7aeb8');
    expect(global).toContain('--bg: #0a0b0d');
    expect(global).toContain('--surface: #141619');
    expect(global).toContain('--header-surface: #0d0e10');
    expect(global).not.toContain('background: #eef3f8');
    expect(global).toContain('color-scheme: dark');
  });

  test('easing tokens defined once in :root', () => {
    const global = read('src/styles/global.css');
    expect(global).toContain('--ease-out: cubic-bezier(0.23, 1, 0.32, 1)');
    expect(global).toContain('--ease-in-out: cubic-bezier(0.77, 0, 0.175, 1)');
  });

  test('anime.js is landing-hero facts only, lazy, reduced-motion gated', () => {
    const users = [...walk('src', ['.astro', '.ts'])]
      .filter((f) => !f.endsWith('.test.ts'))
      .filter((f) => read(f).includes("from 'animejs") || read(f).includes("import('animejs"));
    expect(users).toEqual(['src/pages/index.astro']);
    const page = read('src/pages/index.astro');
    // dynamic import only — never a static import that every visitor pays for
    expect(page).not.toMatch(/^import .*animejs/m);
    expect(page).toContain("import('animejs/animation')");
    // sequence refuses to run under reduced motion
    expect(page).toContain("!matchMedia('(prefers-reduced-motion: reduce)').matches");
    expect(page).toContain('if (!motionOk || played) return;');
    // no layout-property animation in the sequence (no CLS)
    const seq = page.slice(page.indexOf('playSequence'), page.indexOf('const filters'));
    expect(seq).not.toMatch(/\b(width|height|margin|padding|top|left):/);
  });

  test('animejs pinned exact (v5 exists; major bump is a decision)', () => {
    const pkg = JSON.parse(read('package.json'));
    expect(pkg.dependencies.animejs).toBe('4.5.0');
  });
});
