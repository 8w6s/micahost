import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/* Accessibility guards (2026-12-27 audit). Static assertions for the
   regressions that are invisible in screenshots: specificity contrast
   losses, reduced-motion coverage, SR-only wiring. Live DOM audit
   results live in micahost-review/a11y-2026-12-27.md. */

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const globalCss = read('../styles/global.css');
const workspaceCss = read('../styles/workspace/base.css');

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const f = (v: number) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
function token(name: string): string {
  const match = globalCss.match(new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'i'));
  if (!match) throw new Error(`token --${name} not found`);
  return match[1];
}

describe('a11y contrast tokens', () => {
  test('text tokens pass WCAG AA 4.5:1 on every dark surface', () => {
    for (const fg of ['ink', 'ink-soft', 'muted', 'dim', 'accent', 'success', 'warning', 'danger', 'violet']) {
      for (const bg of ['bg', 'surface', 'surface-raised', 'surface-hover']) {
        expect(contrast(token(fg), token(bg)), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
      }
    }
    expect(contrast(token('on-brand'), token('brand'))).toBeGreaterThanOrEqual(4.5);
  });

  test('CTA classes outrank container link rules (muted-on-white regression)', () => {
    expect(globalCss).toContain('.product-header nav a.header-link { height: 40px; padding-inline: 16px; color: var(--on-brand)');
    expect(globalCss).toContain('.product-header nav a.header-login { height: 40px; padding-inline: 15px; color: var(--ink)');
    expect(workspaceCss).toContain('.ws-card-head > a.ws-primary { color: var(--on-brand)');
  });
});

describe('a11y reduced motion', () => {
  test('global kill-switch covers transitions and animations', () => {
    const block = globalCss.slice(globalCss.lastIndexOf('@media (prefers-reduced-motion: reduce)'));
    expect(block).toContain('animation-duration: 0.01ms !important');
    expect(block).toContain('transition-duration: 0.01ms !important');
  });

  test('no unguarded smooth scrollIntoView in src', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(astro|ts)$/.test(entry) && !entry.endsWith('.test.ts')) {
          const text = readFileSync(path, 'utf8');
          for (const line of text.split('\n')) {
            if (line.includes("behavior: 'smooth'") && !line.includes('prefers-reduced-motion')) {
              offenders.push(`${path}: ${line.trim()}`);
            }
          }
        }
      }
    };
    walk(new URL('..', import.meta.url).pathname);
    expect(offenders).toEqual([]);
  });
});

describe('a11y keyboard / screen-reader wiring', () => {
  test('custom select exposes highlight and value', () => {
    const select = read('./custom-select.ts');
    expect(select).toContain("setAttribute('aria-activedescendant', target.id)");
    expect(select).toContain("trigger.setAttribute('aria-controls', listId)");
    expect(select).toContain('`${currentBase}: ${label}`');
    // Bughunt22: combobox role (activedescendant honoured) + required/
    // invalid/describedby mirrored from the hidden native select.
    expect(select).toContain("trigger.setAttribute('role', 'combobox')");
    expect(select).toContain("'aria-required'");
    expect(select).toContain("list.setAttribute('role', 'listbox')");
  });

  test('feed, gateway and admin product tabs are real tabs', () => {
    const customer = read('../components/CustomerWorkspace.astro');
    const admin = read('../components/AdminCommerce.astro');
    for (const id of ['dash-feed-tab-notices', 'dash-feed-panel-notices', 'gw-tab-bank', 'pay-crypto']) {
      expect(customer).toContain(id);
    }
    expect(customer).toContain('role="tabpanel"');
    expect(admin).toContain('id="product-tab-basic"');
    expect(admin).toContain('role="tabpanel" id="product-pane-basic"');
  });

  test('console/log streams do not live-announce every line', () => {
    const game = read('../components/GameServerPanel.astro');
    const server = read('../components/ServerControlPanel.astro');
    expect(game).not.toContain('data-console-output aria-live="polite"');
    expect(game).toContain('data-console-output role="log" aria-live="off"');
    expect(server).toContain('role="log" aria-live="off"');
  });

  test('placeholder-only fields found in audit now have names', () => {
    expect(read('../components/AdminCommerce.astro')).toContain('aria-label={`${m.refundReasonPlaceholder} ${item.number}`}');
    expect(read('../components/EggRecipes.astro')).toContain('aria-label={t.searchPlaceholder}');
  });

  test('drawers inert the page behind them', () => {
    expect(read('../components/Workspace.astro')).toContain("workspaceMain?.toggleAttribute('inert', open)");
    expect(read('../components/PanelWorkspaceFrame.astro')).toContain("panelMain?.toggleAttribute('inert', open)");
    expect(read('../components/PublicHeader.astro')).toContain("toggleAttribute('inert', open)");
  });

  test('skip-link main targets are focusable', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) walk(path);
        else if (entry.endsWith('.astro')) {
          const text = readFileSync(path, 'utf8');
          for (const match of text.matchAll(/<main[^>]*id="(?:main|workspace-main)"[^>]*>/g)) {
            if (!match[0].includes('tabindex="-1"')) offenders.push(`${path}: ${match[0]}`);
          }
        }
      }
    };
    walk(new URL('..', import.meta.url).pathname);
    expect(offenders).toEqual([]);
  });
});
