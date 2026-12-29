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
const publicOrder = read('src/pages/order/index.astro');
const customerOrder = read('src/components/CustomerWorkspace.astro');
const codePage = read('src/pages/code/index.astro');
const gamesIndex = read('src/pages/games/index.astro');
const gamesSlug = read('src/pages/games/[slug].astro');

// Ux15 (2026-12-27): file / MySQL / extra-port buying path + panel files.
// Copy said the 64 MB upload cap was the total across a whole upload
// batch, but the panel sends one file per request and preflights per
// file, so the real cap is per file. Code plans (same panel files, no
// FTP/SFTP, no MySQL) disclosed none of it on /code or either order
// form. The games index/slug entry pages disclosed none of it either,
// and the slug port table showed egg default ports with no word that
// the connect port is assigned in the panel. In the panel,
// ?tab=sftp landed silently on Settings and ?tab=databases on the
// overview, neither explaining anything; extra ports could not be
// copied and there was no support path for a beyond-egg port. The
// mobile sticky checkout one-tap paid showing only price + location.
describe('ux audit 15: file/MySQL/port buying path and panel files', () => {
  test('M1 64 MB cap is stated per file, not per upload batch', () => {
    for (const src of [vi, legalVi, surfacesVi, panel]) {
      expect(src).not.toContain('tính tổng các tệp trong lượt');
      expect(src).not.toContain('mỗi lượt tải lên tối đa 64 MB');
    }
    for (const src of [en, legalEn, panel]) {
      expect(src).not.toContain('across all files in that upload');
    }
    expect(vi).toContain('mỗi tệp tải lên tối đa 64 MB');
    expect(en).toContain('each file uploaded is at most 64 MB');
    expect(panel).toContain('Mỗi tệp tối đa 64 MB');
    expect(panel).toContain('Each file is at most 64 MB');
    expect(surfacesVi).toContain('mỗi tệp tối đa 64 MB');
    expect(surfacesEn).toContain('each file at most 64 MB');
  });

  test('M2 code buying path discloses panel files, no MySQL, port rule', () => {
    expect(surfacesVi).toContain('codeFileShort:');
    expect(surfacesEn).toContain('codeFileShort:');
    expect(surfacesVi).toContain('gói code không kèm MySQL');
    expect(publicOrder).toContain("planType === 'code'");
    expect(publicOrder).toContain('pc.codeFileShort');
    expect(customerOrder).toContain('codeFileShort');
    expect(codePage).toContain('codeFileShort');
  });

  test('M3 games entry pages disclose file/MySQL/port; quota-full keeps trust note', () => {
    expect(gamesIndex).toContain('pricingCompare.fileShort');
    expect(gamesSlug).toContain('data-game-file-note');
    expect(gamesSlug).toContain('fileShort');
    // Quota-full public order must not hide the disclosure with checkout.
    expect(publicOrder).not.toContain('.public-trust-note, .public-note');
  });

  test('M4 panel answers file/MySQL/port in settings; legacy tabs land there', () => {
    expect(panel).toContain('data-panel-file-mysql-port');
    expect(panel).toContain('không kèm MySQL');
    expect(panel).toContain('does not include MySQL');
    expect(panelPage).toContain("'sftp', 'ftp', 'databases', 'database', 'mysql', 'allocations', 'network', 'ports'");
  });

  test('M5 extra ports are copyable and beyond-egg port has a support path', () => {
    expect(panel).toContain('data-port-copy');
    expect(panel).toContain('data-extra-port-support');
    expect(panel).toContain('/customer/support/new/?service=');
  });

  test('M6 mobile sticky checkout names panel-files / no-MySQL for game and code', () => {
    expect(customerOrder).toContain('data-mobile-file-tag');
    expect(publicOrder).toContain('data-pub-sticky-file-tag');
    expect(surfacesVi).toContain('fileStickyTag:');
    expect(surfacesEn).toContain('fileStickyTag:');
  });
});
