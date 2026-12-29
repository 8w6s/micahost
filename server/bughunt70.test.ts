import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

// Hunt70 (2026-12-28): adversarial accessibility claims vs code after
// comp37 published FAQ q28 (no WCAG claim). Findings fixed:
// H1 skip link missing where q28 implied it: panel frame (game/VPS
//    panel), auth, guest payment, wake and anon session-join pages
//    had a main landmark but no skip link.
// H2 320px reflow (400% zoom) clipped content: public header row
//    (brand+lang+menu) overflowed, hero demo stage column sized to
//    nowrap log min-content, status overall pill became a second
//    flex column (column+wrap), code grids forced min-content width.
// H3 focus indicator below the design-system claim: --focus-ring at
//    45% alpha is ~2.6:1 on dark surfaces (doc claims >=3:1 non-text);
//    recipes search input had outline:none with no focus-within ring;
//    admin env input focus was border-color only.
// H4 placeholder-only fields with no accessible name (docker shell
//    command, SSH key label, admin abuse/card-topup/commerce notes).
// H5 menus lost focus / lied about state: workspace user menu Escape
//    hid the focused item, switcher menu had no Escape, file more-menu
//    had no Escape and stale aria-expanded on other triggers.
// H6 editor tab close target 18px (< WCAG 2.2 AA 24px minimum),
//    empty action-column <th> with no header text, footer h4 after h2.
describe('hunt70 accessibility claims anchored to code', () => {
  test('skip link on panel, auth, guest, wake and join surfaces', () => {
    expect(read('src/components/PanelWorkspaceFrame.astro')).toContain(
      '<a class="skip-link" href="#workspace-main">{pMsg.common.skipToMain}</a>',
    );
    expect(read('src/components/AuthForm.astro')).toContain('class="skip-link" href="#main"');
    expect(read('src/components/AuthForm.astro')).toContain('<main class="auth-page" id="main" tabindex="-1">');
    expect(read('src/pages/sessions/guest/[token]/index.astro')).toContain('class="skip-link" href="#main"');
    expect(read('src/pages/wake/[token].astro')).toContain('class="skip-link" href="#main"');
    expect(read('src/pages/customer/sessions/join/[code].astro')).toContain('class="skip-link" href="#main"');
  });

  test('320px reflow guards stay in place', () => {
    const css = read('src/styles/global.css');
    expect(css).toContain('.hero-facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(180px, 100%), 1fr));');
    expect(css).toContain('@media (max-width: 380px)');
    expect(css).toContain('.header-lang-mobile { padding: 0 8px; }');
    const status = read('src/pages/status/index.astro');
    expect(status).toContain('.st-overall { display: inline-flex; max-width: 100%;');
    expect(status).toContain('flex-direction: column; flex-wrap: nowrap;');
    const code = read('src/pages/code/index.astro');
    expect(code).toContain('.code-egg-grid, .code-tier-grid, .code-rules-grid, .code-position-grid { grid-template-columns: minmax(0, 1fr); }');
  });

  test('focus ring meets the >=3:1 non-text claim and search/env inputs show it', () => {
    const css = read('src/styles/global.css');
    const match = css.match(/--focus-ring: 0 0 0 3px rgb\(125 211 252 \/ (\d+)%\)/);
    expect(match).not.toBeNull();
    // Sky accent at low alpha washes out on the black canvas; 90% clears 3:1.
    expect(Number(match![1])).toBeGreaterThanOrEqual(85);
    expect(read('src/components/EggRecipes.astro')).toContain(
      '.er-search-box:focus-within { border-color: var(--accent); box-shadow: var(--focus-ring); }',
    );
    expect(read('src/components/AdminEnvironment.astro')).toContain('box-shadow: var(--focus-ring);');
  });

  test('placeholder-only fields have accessible names', () => {
    expect(read('src/components/ServerControlPanel.astro')).toContain("aria-label={lang === 'en' ? 'Shell command' : 'Lệnh shell'}");
    expect(read('src/components/CustomerWorkspace.astro')).toContain('aria-label={c.order.sshNamePlaceholder}');
    expect(read('src/components/AdminAbuse.astro')).toContain('aria-label={m.resolvePlaceholder}');
    expect(read('src/components/AdminCardTopups.astro')).toContain('aria-label={t.override}');
    expect(read('src/components/AdminCommerce.astro')).toContain('aria-label={m.addLocationPlaceholder}');
    expect(read('src/components/AdminCommerce.astro')).toContain('aria-label={m.refundReasonPlaceholder}');
  });

  test('menus close on Escape, return focus and reset aria-expanded', () => {
    const workspace = read('src/components/Workspace.astro');
    expect(workspace).toContain('setUserMenu(false); userMenuBtn.focus();');
    expect(workspace).toContain('setSwitcher(false); switcherBtn.focus();');
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain("if (ev.key !== 'Escape' || moreMenu.hidden) return;");
    expect(panel).toContain("root.querySelectorAll<HTMLElement>('.gp-file-more-wrap [aria-expanded=\"true\"]')");
  });

  test('target size, table header text, heading order, FAQ limits truth', () => {
    expect(read('src/styles/game-server-panel.css')).toContain('.mp-editor-tab-close {\n  display: inline-grid;\n  flex: none;\n  place-items: center;\n  width: 24px;\n  height: 24px;');
    for (const file of [
      'src/components/AdminCardTopups.astro',
      'src/components/AdminEnvironment.astro',
      'src/components/CardTopupPanel.astro',
      'src/components/HostingPanel.astro',
      'src/pages/games/[slug].astro',
      'src/components/GameServerPanel.astro',
    ]) {
      expect(read(file), file).toContain('class="visually-hidden"');
      expect(read(file), file).not.toContain('<th></th>');
    }
    expect((read('src/pages/index.astro') + read('src/components/FaqSection.astro'))).not.toContain('<h4>');
    // q28 limits now also name caption-less tables and menu arrow keys;
    // the no-WCAG-claim wording must not be upgraded.
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('chưa có chú thích bảng (caption)');
    expect(vi).toContain('chưa khẳng định đạt WCAG 2.2 mức AA');
    expect(en).toContain('have no table caption yet');
    expect(en).toContain('does not claim to meet WCAG 2.2 level AA');
  });
});
