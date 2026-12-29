import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

describe('ux25 expiry/window/terminated/export flows', () => {
  test('customer detail: expired + overdue banners have deadline and one primary', () => {
    const ws = read('src/components/CustomerWorkspace.astro');
    expect(ws).toContain('data-expired-banner');
    expect(ws).toContain('data-window-deadline');
    expect(ws).toContain('windowText(service)');
    // Renew is primary on the billing surface; export is the quiet
    // secondary that must still be one tap away.
    expect(ws).toContain('href="#gia-han">{c.services.renewToRestore}</a>{isGameCode(service)');
    expect(ws).toContain('exportSnapHref(service)');
    expect(ws).toContain('data-expiring-soon-banner');
    const vi = read('src/lib/locales/customer-vi.ts');
    const en = read('src/lib/locales/customer-en.ts');
    for (const key of ['windowDeadline', 'windowLastDay', 'windowPast',
      'expiringSoonTitle', 'exportSnapBtn']) {
      expect(vi).toContain(key);
      expect(en).toContain(key);
    }
    expect(vi).toContain('giờ Việt Nam');
    expect(en).toContain('Vietnam time');
  });

  test('terminated banner keys on real deletion state, expiry vs violation primary', () => {
    const ws = read('src/components/CustomerWorkspace.astro');
    expect(ws).toContain('terminatedStateText(service)');
    expect(ws).toContain('item.container_deleted_at');
    expect(ws).toContain('isExpiryTerminated(service)');
    expect(ws).toContain('terminatedSnapHint');
    const vi = read('src/lib/locales/customer-vi.ts');
    const en = read('src/lib/locales/customer-en.ts');
    for (const key of ['terminatedDeleted', 'terminatedQueued', 'terminatedWebVps']) {
      expect(vi).toContain(key);
      expect(en).toContain(key);
    }
    // ShopService carries the hunt59 stamp (s.* selects already did).
    expect(read('server/shop.ts')).toContain('container_deleted_at?: number | null');
  });

  test('game panel: state banner export primary, window last-day + VN deadline', () => {
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain('data-state-banner');
    expect(panel).toContain('g.noticeExportBtn');
    expect(panel).toContain('g.noticeRenewBtn');
    expect(panel).toContain('msnapWindowTitleLastDay');
    expect(panel).toContain('bkFmtTimeVN(win.deadline)');
    expect(panel).toContain("timeZone: 'Asia/Ho_Chi_Minh'");
    // Backup download becomes primary while inactive / in window.
    expect(panel).toContain("downloadBtn.classList.add('start')");
    const css = read('src/styles/game-server-panel.css');
    expect(css).toContain('.gp-state-banner');
    expect(css).toContain('.gp-backup-actions .game-power-button,\n  .gp-msnap-pending-actions .game-power-button,\n  .gp-state-actions .game-power-button,\n  .gp-prov-actions .game-power-button { min-height: 44px; }');
  });

  test('session ended: exact wake/export/retention deadlines + host export', () => {
    const sr = read('src/components/SessionRental.astro');
    expect(sr).toContain('SESSION_RETENTION_MS');
    expect(sr).toContain('data-session-ended');
    expect(sr).toContain('data-session-export');
    expect(sr).toContain('endedRetention');
    // Export closes ends+7d, retention delete ends+24h+7d.
    expect(sr).toContain('endedEndsAt + SESSION_RETENTION_MS');
    expect(sr).toContain('endedEndsAt + SESSION_WAKE_GRACE_MS + SESSION_RETENTION_MS');
    const vi = read('src/lib/locales/surfaces-vi.ts');
    const en = read('src/lib/locales/surfaces-en.ts');
    for (const key of ['endedWakeDeadline', 'endedRetention', 'endedExportBtn']) {
      expect(vi).toContain(key);
      expect(en).toContain(key);
    }
  });

  test('account page states export/delete expectations truthfully', () => {
    const ws = read('src/components/Workspace.astro');
    expect(ws).toContain('data-account-data');
    expect(ws).toContain('wt.account.dataDesc');
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('chưa có nút xuất toàn bộ dữ liệu tài khoản hay nút tự xóa tài khoản');
    expect(en).toContain('no full account-data export button or self-serve account-deletion button');
  });

  test('FAQ q17 and privacy section 3 are readable paragraphs, facts kept', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    const a17vi = vi.split('\n').find((l) => l.includes('a17:')) ?? '';
    const a17en = en.split('\n').find((l) => l.includes('a17:')) ?? '';
    expect((a17vi.match(/\\n\\n/g) ?? []).length).toBeGreaterThanOrEqual(5);
    expect((a17en.match(/\\n\\n/g) ?? []).length).toBeGreaterThanOrEqual(5);
    expect(read('src/styles/global.css')).toContain('.faq-list details p');
    expect(read('src/styles/global.css')).toContain('white-space: pre-line');
    for (const rel of ['src/lib/locales/legal-vi.ts', 'src/lib/locales/legal-en.ts']) {
      const text = read(rel);
      const start = text.indexOf(rel.includes('legal-vi') ? '3. Lưu giữ' : '3. Retention');
      const section = text.slice(start, text.indexOf('"title": "4.', start));
      expect((section.match(/^\s+"/gm) ?? []).length).toBeGreaterThanOrEqual(6);
      expect(section).toContain('180');
      expect(section).toContain('730');
      expect(section).toContain('90');
    }
  });
});
