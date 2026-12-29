import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

describe('expandable sidebar nav (Altare pattern, own code)', () => {
  test('panel and admin parent rows navigate to first child with chevron toggle', () => {
    const panel = read('src/components/PanelWorkspaceFrame.astro');
    const workspace = read('src/components/Workspace.astro');
    expect(panel).toContain('class="ws-nav-parent-link" href={parent.href}');
    expect(workspace).toContain('class="ws-nav-parent-link" href={`${base}${groupItems[0].path}`}');
    expect(panel).toContain('data-nav-group-toggle');
    expect(workspace).toContain('data-nav-group-toggle');
  });

  test('only one group open and open state follows query section', () => {
    for (const src of [read('src/components/PanelWorkspaceFrame.astro'), read('src/components/Workspace.astro')]) {
      expect(src).toContain("get('tab')");
      expect(src).toContain("g.classList.toggle('is-open', open)");
      expect(src).toContain("dataset.hasActive === '1'");
    }
    expect(read('src/components/Workspace.astro')).not.toContain('micahost_beta_groups');
  });

  test('children are indented on a vertical line, active child is a bold pill', () => {
    const css = read('src/styles/workspace/mobile.css');
    expect(css).toContain('.ws-nav-group-items { display: flex; flex-direction: column; gap: 3px; margin-left: 19px; padding-left: 10px; border-left: 1px solid var(--border-strong); }');
    expect(css).toContain('.ws-nav-group:not(.is-open) .ws-nav-group-items { display: none; }');
    expect(css).toContain('border-radius: var(--radius-pill); font-weight: 800;');
  });
});
