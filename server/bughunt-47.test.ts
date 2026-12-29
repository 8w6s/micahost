import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const vi = read('src/lib/locales/vi.ts');
const en = read('src/lib/locales/en.ts');
const legalVi = read('src/lib/locales/legal-vi.ts');
const legalEn = read('src/lib/locales/legal-en.ts');
const surfacesVi = read('src/lib/locales/surfaces-vi.ts');
const surfacesEn = read('src/lib/locales/surfaces-en.ts');
const panel = read('src/components/GameServerPanel.astro');
const panelPage = read('src/pages/panel/[id].astro');
const panelApi = read('src/pages/api/panel/[id]/[action].ts');
const gamesSlug = read('src/pages/games/[slug].astro');
const codePage = read('src/pages/code/index.astro');
const interestBox = read('src/components/InterestBox.astro');
const errorsVi = read('src/lib/locales/errors-vi.ts');
const errorsEn = read('src/lib/locales/errors-en.ts');

// Bughunt47: adversarial ux15 file/MySQL/port surfaces.
// Ux15 carried the truth to the buying path, but the copy still said
// every egg-declared extra port is published while provisioning
// deliberately withholds admin-only ports (RCON/telnet/txAdmin/REST/
// dashboard). The panel settings card claimed main+extra ports are
// listed on the address card even for single-port and outbound-only
// (bot/cron, zero allocations) services, extra-port copy dropped the
// host when the allocation host was 0.0.0.0 despite a known service
// address, and the files note still said "game servers" on code
// services. The per-file 64 MB truth hid the throughput caps behind
// it (30 files and 256 MB per 10 minutes) with a generic
// wait-a-minute error. The extra-port support link prefilled only
// the service (generic subject, wrong department, dead end for
// staff viewing someone else's service). Legacy tab aliases were
// case-sensitive and incomplete, landing with no pointer to the
// answering card. Interest registration and the games/code sticky
// CTAs still acted before any file/MySQL line, and the legal code
// section never stated file/MySQL/port truth at all.
describe('bughunt47: adversarial ux15 file/MySQL/port surfaces', () => {
  test('H1 admin-only egg ports are not promised as published', () => {
    // Provisioning withholds them; copy must qualify "public" ports.
    expect(read('server/mica-agent.ts')).toContain('ADMIN_ONLY_PORT');
    for (const src of [vi, legalVi, surfacesVi]) {
      expect(src).toContain('cổng quản trị');
      expect(src).not.toContain('cổng phụ theo egg được mở sẵn');
    }
    for (const src of [en, legalEn, surfacesEn]) {
      expect(src.toLowerCase()).toContain('admin');
      expect(src).not.toMatch(/(?<!public )egg-declared extra ports are published/);
    }
    // Slug port table marks admin ports as not published.
    expect(gamesSlug).toContain('data-admin-port');
    expect(panel).toContain('RCON');
  });

  test('H2 panel port truth matches allocation count and service type', () => {
    // Single published port is listed too, not only >1. Ux24: the main
    // port is the primary address itself (not repeated as a competing
    // row); every extra port is listed, even a single one.
    expect(panel).not.toContain('allocations.length > 1');
    expect(panel).toContain('visiblePortRows.length >= 1');
    // Outbound-only code service says no inbound port is opened.
    expect(panel).toContain('data-no-inbound-port');
    // Host fallback for copy/display when allocation host is 0.0.0.0.
    expect(panel).toContain('portHost');
    // Files note is not game-only wording on code services.
    expect(panel).not.toContain('no FTP/SFTP login for game servers');
    expect(panel).not.toContain('server game chưa có đăng nhập FTP/SFTP');
    // Settings card no longer claims a list that may not exist.
    expect(panel).not.toContain('egg-declared extra ports are listed on the overview address card');
  });

  test('H3 upload throughput caps are disclosed with a truthful error', () => {
    expect(panelApi).toContain("'file-upload': { limit: 30, windowMs: 10 * 60_000 }");
    expect(panel).toContain('30 tệp/10 phút');
    expect(panel).toContain('256 MB/10 phút');
    expect(vi).toContain('256 MB/10 phút');
    expect(en).toContain('256 MB/10 minutes');
    expect(legalVi).toContain('256 MB/10 phút');
    expect(legalEn).toContain('256 MB/10 minutes');
    expect(errorsVi).toContain("'panel.uploadRateLimited'");
    expect(errorsEn).toContain("'panel.uploadRateLimited'");
    expect(panelApi).toContain('uploadRateLimited');
  });

  test('H4 extra-port support link is prefilled and staff-safe', () => {
    expect(panel).toContain('extraPortSupportHref');
    expect(panel).toContain('subject=');
    expect(panel).toContain('department=');
    expect(panel).toContain('/admin/support/');
  });

  test('H5 legacy tab aliases land on the answering card', () => {
    expect(panelPage).toContain('toLowerCase()');
    for (const alias of ['ftp', 'mysql', 'ports', 'database']) {
      expect(panelPage).toContain(`'${alias}'`);
    }
    expect(panel).toContain('id="files-mysql-ports"');
    expect(panel).toContain('data-legacy-tab');
  });

  test('H6 interest/sticky/legal code surfaces carry the truth', () => {
    expect(interestBox).toContain('data-interest-file-tag');
    expect(gamesSlug).toContain('data-sticky-file-tag');
    expect(codePage).toContain('data-sticky-file-tag');
    // Legal code/bot section states panel files, no MySQL, port rule.
    const codeSectionVi = legalVi.slice(legalVi.indexOf('7. Gói code/bot'));
    expect(codeSectionVi).toContain('không kèm MySQL');
    const codeSectionEn = legalEn.slice(legalEn.indexOf('7. Code/bot'));
    expect(codeSectionEn).toContain('does not include MySQL');
  });
});
