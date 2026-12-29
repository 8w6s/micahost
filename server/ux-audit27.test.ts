import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Ux27 (2026-12-28): bot/code token + API comprehension, mobile.
// Walk found: hero tag "Token che" implied a masked-token form that
// does not exist; token truth sat collapsed at page bottom with no
// hero path; code panel first-run had no where-code/where-token
// guidance (files notes were game-worded, world import shown to
// code); backup scope (data/ only) vs config-outside-data/ tension
// was never stated where backups live; recreate-vs-restart for
// stored env was absent from customer surfaces; API card was one
// wall with no ticket path; alias landing scrolled without moving
// focus. No env form/API built (feature freeze backlog).
describe('ux27 token/api comprehension anchored', () => {
  test('code landing: no masked-token promise, hero path to token steps', () => {
    const vi = read('src/lib/locales/surfaces-vi.ts');
    const en = read('src/lib/locales/surfaces-en.ts');
    expect(vi).not.toContain("tagTokenMasked: 'Token che");
    expect(en).not.toContain('masked tokens');
    expect(vi).toContain("tokenLink: 'Token để ở đâu?'");
    expect(en).toContain("tokenLink: 'Where does the token go?'");
    for (const s of [vi, en]) {
      expect(s).toContain('tokenSteps: [');
      expect(s).toContain('64 MB');
      expect(s).toContain('data/');
    }
    expect(vi).toContain('chỉ áp dụng khi dịch vụ được tạo lại/cấp phát lại');
    expect(en).toContain('only apply when the service is recreated/reprovisioned');
    const page = read('src/pages/code/index.astro');
    expect(page).toContain('href="#token">{t.tokenLink}');
    expect(page).toContain('data-token-steps');
    expect(page).toContain('data-sticky-api-tag');
    // Still no real env form caller on the landing.
    expect(page).not.toContain('/api/code/');
  });

  test('code panel first-run, files guide, backup scope, api actions', () => {
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain('data-code-firstrun');
    expect(panel).toContain('data-code-files-guide');
    expect(panel).toContain('data-code-backup-scope');
    expect(panel).toContain('data-code-api-scope');
    expect(panel).toContain('tokenSupportHref');
    expect(panel).toContain('không dán token');
    expect(panel).toContain('do not paste the token');
    // World import is game-only now.
    expect(panel).toContain("service?.panel_type !== 'code' && <a class=\"game-power-button\" href={preview ? '/panel/demo/?tab=backups#world-import'");
    // Backup truth the copy rests on: code eggs back up data/ only.
    const egg = JSON.parse(read('eggs/discord-bot-node.mica.json'));
    expect(egg.mica.files.backupPaths).toEqual(['data']);
  });

  test('alias landing moves focus; vps/web api card has a next action', () => {
    for (const f of ['src/components/GameServerPanel.astro', 'src/components/ServerControlPanel.astro']) {
      const s = read(f);
      expect(s).toContain("heading.focus({ preventScroll: true })");
    }
    const vps = read('src/components/ServerControlPanel.astro');
    expect(vps).toContain("panelUrl('schedules')");
    expect(vps).toContain("panelUrl('files')");
    const css = read('src/styles/game-server-panel.css');
    expect(css).toContain('.gp-settings-action-row .game-power-button');
    expect(css).toContain('min-height: 44px');
  });

  test('faq q19 + order note carry backup/recreate truth VI+EN', () => {
    expect(read('src/lib/locales/vi.ts')).toContain('khởi động lại thường không áp dụng');
    expect(read('src/lib/locales/en.ts')).toContain('a normal restart does not apply them');
    expect(read('src/lib/locales/surfaces-vi.ts')).toContain('sao lưu chỉ gồm data/, tự giữ bản cấu hình');
    expect(read('src/lib/locales/surfaces-en.ts')).toContain('backups cover data/ only, keep your own config copy');
  });
});
