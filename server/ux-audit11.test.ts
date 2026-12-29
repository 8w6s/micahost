import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { customerGameSubdomainView, type GameSubdomainView } from './shop/subdomain';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const card = read('src/components/GameSubdomainCard.astro');
const panel = read('src/components/GameServerPanel.astro');
const css = read('src/styles/game-server-panel.css');
const panelVi = read('src/lib/locales/panel-vi.ts');
const panelEn = read('src/lib/locales/panel-en.ts');

describe('ux audit 11: panel subdomain / world-import / backups', () => {
  test('M1 mobile: subdomain card shrinks, backup row is not 338px tall', () => {
    expect(css).toContain('.gp-sub-card > * { min-width: 0; }');
    expect(css).toContain('.gp-backup-main { flex: none; width: 100%; }');
  });

  test('M2 unsynced address is not copy-and-share; raw DNS error stays server-side', () => {
    const view = {
      syncStatus: 'error',
      syncError: 'Cloudflare API error 81057: zone play.example request_id=req_1',
    } as GameSubdomainView;
    expect(customerGameSubdomainView(view).syncError).toBeNull();
    expect(card).toContain('disabled={preview || !addressReady}');
    expect(card).toContain('g.subDescPending');
    expect(card).not.toContain('{v.syncError}');
    expect(panel).toContain('errorNote.textContent = g.subSyncErrorNote');
    expect(panel).not.toContain('errorNote.textContent = v.syncError');
    expect(panelVi).toContain('subSyncErrorNote');
    expect(panelEn).toContain('subSyncErrorNote');
  });

  test('M3 rename is disabled during the 24h cooldown', () => {
    expect(card).toContain('renameCooling');
    expect(panel).toContain('v.renameAvailableAt > Date.now()');
  });

  test('M4 world-import: unsupported reason first, plain short desc, buttons wait for state', () => {
    const wi = panel.slice(panel.indexOf('data-world-import id='));
    expect(wi.indexOf('data-world-unsupported')).toBeLessThan(wi.indexOf('{g.wiDesc}'));
    expect(panel).toContain('data-world-import-btn disabled');
    expect(panel).toContain('data-backup-create disabled>');
    expect(panel).toContain('data-msnap-export disabled');
    // Truthful safety claims survive the shortening (bughunt36).
    expect(panelVi).toContain('function của datapack sẽ chạy');
    expect(panelEn).toContain('datapack functions will run');
    const viDesc = /wiDesc: '([^']+)'/.exec(panelVi)?.[1] ?? '';
    expect(viDesc.length).toBeLessThan(420);
  });

  test('M5 suggested name is checked on load; input is named as a field', () => {
    expect(panel).toContain("input.dispatchEvent(new Event('input'");
    expect(card).toContain('aria-label={g.subNameLabel}');
    expect(card).not.toContain('aria-label={g.subClaimBtn}');
    expect(panelVi).toContain("subNameLabel: 'Tên subdomain'");
    expect(panelEn).toContain("subNameLabel: 'Subdomain name'");
  });
});
