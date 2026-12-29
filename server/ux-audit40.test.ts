import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isCloneTicketSubject } from './support-notifications';
import { en } from '../src/lib/locales/en';
import { vi } from '../src/lib/locales/vi';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// UX40 (2026-12-28): mobile comprehension of clone/copy, after comp40
// (FAQ q31 truth: no clone/split/template button, second service paid
// separately, .micasnap manual copy, recipe is setup-only) and hunt73
// (recipe/snap secret blocks, import confirm destination/counts/token
// warning, code snap data/-only, backup .tar.gz not redacted).
// Friction measured in Chrome at 390/320px before the fix: FAQ a31 was
// 9 wall paragraphs (longest 622 chars VI / 626 EN, 327px tall at
// 390px) with the 3 steps buried mid-paragraph; the panel backups tab
// stacked the .tar.gz secret warning at the end of bkDesc (invisible
// in preview) and three same-style .micasnap paragraphs, with the FAQ
// link a ~17px target at 320px EN; the recipe publish secret warning
// lived only inside the closed advanced-options details while the
// public description field sat outside it; the import confirm was one
// ~450-char block after the summary lines; and the [Nhân bản]/[Clone]
// ticket prefill had none of the point-of-writing guidance security
// (ux35), accessibility (ux36), data (ux38) and performance (ux39)
// get. Truth unchanged: no clone button, secrets excluded/masked,
// import overwrites the target, code snap carries data/ only.
describe('ux40 clone/copy comprehension', () => {
  test('clone subject detection follows the published tag, not bare mentions', () => {
    expect(isCloneTicketSubject('[Nhân bản] Server Minecraft — kiểm tra egg')).toBe(true);
    expect(isCloneTicketSubject('[Clone] Minecraft server — check egg/version')).toBe(true);
    expect(isCloneTicketSubject('[Template] Lưu server thành mẫu')).toBe(true);
    expect(isCloneTicketSubject('Nhân bản server sang dịch vụ thứ hai')).toBe(true);
    expect(isCloneTicketSubject('clone my bot to a second service')).toBe(true);
    // A mid-subject mention or a bare generic template opener is a
    // normal support subject; it must not hijack the form guide.
    expect(isCloneTicketSubject('Muốn clone server sang gói mới')).toBe(false);
    expect(isCloneTicketSubject('Template server bị lỗi khi cài')).toBe(false);
    expect(isCloneTicketSubject('Server bị lag khi đông người')).toBe(false);
    expect(isCloneTicketSubject('[Bảo mật] Khu vực khách hàng')).toBe(false);
    expect(isCloneTicketSubject('[Hiệu năng] Server Minecraft lag')).toBe(false);
  });

  test('FAQ a31 scans as short paragraphs with numbered steps VI+EN', () => {
    for (const a31 of [vi.landing.faq.a31, en.landing.faq.a31]) {
      const paras = a31.split(/\n\n+/);
      expect(paras.length).toBeGreaterThanOrEqual(20);
      for (const para of paras) expect(para.length).toBeLessThanOrEqual(360);
    }
    expect(vi.landing.faq.a31).toContain('Bước 1: ở server cũ');
    expect(vi.landing.faq.a31).toContain('Bước 2: mua dịch vụ thứ hai cùng egg');
    expect(vi.landing.faq.a31).toContain('Bước 3: ở dịch vụ mới');
    expect(en.landing.faq.a31).toContain('Step 1: on the old server');
    expect(en.landing.faq.a31).toContain('Step 2: buy a second service on the same egg');
    expect(en.landing.faq.a31).toContain('Step 3: on the new service');
    // Truth anchors survive the split.
    expect(vi.landing.faq.a31).toContain('chưa có nút nhân bản (clone/duplicate) server');
    expect(vi.landing.faq.a31).toContain('không phải file bàn giao an toàn như .micasnap');
    expect(en.landing.faq.a31).toContain('Micahost has no clone/duplicate-server button');
    expect(en.landing.faq.a31).toContain('not a safe handover file like .micasnap');
  });

  test('panel backups: tar warning stands alone, clone note is a framed 44px-link note', () => {
    const game = read('src/components/GameServerPanel.astro');
    expect(game).toContain('data-backup-tar-warning');
    expect(game).toContain('{g.bkTarWarning}');
    expect(game).toContain('gp-msnap-clone-note');
    expect(game).toContain('gp-msnap-note-link');
    expect(game).toContain('data-msnap-clone-support-link');
    expect(game).toContain('gp-msnap-code-clone-note');
    const panelVi = read('src/lib/locales/panel-vi.ts');
    const panelEn = read('src/lib/locales/panel-en.ts');
    // The .tar.gz warning moved out of bkDesc into its own key so it
    // renders as a warning note (also in preview), not a buried tail.
    expect(panelVi).toContain("bkTarWarning: 'Cẩn thận file .tar.gz tải xuống: nó không được che bí mật như .micasnap");
    expect(panelEn).toContain("bkTarWarning: 'Careful with a downloaded .tar.gz file: it is not secret-redacted like .micasnap");
    const bkVi = panelVi.match(/bkDesc: '([^']*)'/)?.[1] ?? '';
    expect(bkVi).not.toContain('.tar.gz');
    const css = read('src/styles/game-server-panel.css');
    expect(css).toContain('.gp-backup-tar-warning');
    expect(css).toContain('.gp-msnap-clone-note');
    expect(css).toMatch(/\.gp-msnap-note-link \{[^}]*min-height: 44px/);
  });

  test('import/restore confirms read as short check lines, counts spelled out', () => {
    const panelVi = read('src/lib/locales/panel-vi.ts');
    const panelEn = read('src/lib/locales/panel-en.ts');
    expect(panelVi).toContain("msnapImportConfirm: 'Trước khi nhập, kiểm tra lại:\\n• Server đích sẽ bị dừng");
    expect(panelVi).toContain('bản sao để thử phải dùng token, bot và database riêng');
    expect(panelEn).toContain("msnapImportConfirm: 'Before importing, check:\\n• The target server will be stopped");
    expect(panelEn).toContain('a test copy needs its own token, bot and database');
    expect(panelVi).toContain("msnapPreviewQueueNote: 'Server đang cấp phát.");
    expect(panelVi).toContain('\\n• Nhớ: bản sao để thử phải dùng token, bot và database riêng');
    expect(panelVi).toContain("bkRestoreConfirm: 'Khôi phục bản {label} vào chính dịch vụ này?\\n• Server sẽ bị dừng");
    expect(panelEn).toContain("bkRestoreConfirm: 'Restore the {label} backup into this same service?\\n• The server will be stopped");
    // Secret counts say what happened to each kind, not bare numbers.
    expect(panelVi).toContain('{secretFiles} tệp bí mật bị loại, {redactedFiles} tệp cấu hình bị che');
    expect(panelEn).toContain('{secretFiles} secret files excluded, {redactedFiles} config files');
    // Destination line stays first in the summary (hunt73).
    const game = read('src/components/GameServerPanel.astro');
    expect(game.indexOf('msnapPreviewTarget')).toBeLessThan(game.indexOf('msnapPreviewEgg'));
  });

  test('recipe publish secret warning is visible before the form, not only in closed details', () => {
    const recipes = read('src/components/EggRecipes.astro');
    expect(recipes).toContain('data-er-secret-warning');
    expect(recipes).toContain('{t.publishSecretWarning}');
    expect(recipes.indexOf('data-er-secret-warning')).toBeLessThan(recipes.indexOf('data-er-publish'));
    expect(recipes).toContain('.er-secret-warning');
    expect(read('src/lib/locales/surfaces-vi.ts')).toContain(
      "publishSecretWarning: 'Đừng dán token, mật khẩu database, webhook hay khóa bí mật vào bất kỳ ô nào của form này (kể cả mô tả)",
    );
    expect(read('src/lib/locales/surfaces-en.ts')).toContain(
      "publishSecretWarning: 'Do not paste a token, database password, webhook or secret key into any field of this form (including the description)",
    );
    // The advanced-options hint keeps its hunt73 wording too.
    expect(read('src/lib/locales/surfaces-vi.ts')).toContain('Đừng dán token, mật khẩu database, webhook');
    expect(read('src/lib/locales/surfaces-en.ts')).toContain('Do not paste your server token, database password, webhook');
  });

  test('[Clone] ticket guide matches the other tagged guides end to end', () => {
    const workspace = read('src/components/CustomerWorkspace.astro');
    expect(workspace).toContain('isCloneTicketSubject');
    expect(workspace).toContain('data-ticket-clone-guide');
    expect(workspace).toContain('c.support.clonePrefillLink');
    expect(workspace).toContain('c.support.cloneSubjectPlaceholder');
    expect(workspace).toContain('c.support.cloneBodyPlaceholder');
    const thread = read('src/components/TicketThread.astro');
    expect(thread).toContain('data-ticket-clone-reply-hint');
    expect(thread).toContain('t.cloneReplyHint');
    expect(read('src/lib/locales/customer-vi.ts')).toContain("cloneGuideTitle: 'Hỏi về nhân bản / nhập bản chụp / template'");
    expect(read('src/lib/locales/customer-en.ts')).toContain("cloneGuideTitle: 'Asking about cloning / snapshot import / templates'");
    expect(vi.ticketThread.cloneReplyHint).toContain('đừng gửi file .micasnap/.tar.gz qua ticket');
    expect(en.ticketThread.cloneReplyHint).toContain('do not send the .micasnap/.tar.gz file through the ticket');
  });
});
