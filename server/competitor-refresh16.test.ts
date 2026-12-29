import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp16 (2026-12-27): file access, MySQL and extra ports.
// Competitors headline the classic panel checklist on every plan:
// BeamHost (crawl 1 day), Shockbyte (crawl 1 day), Gravel Host
// (crawl 22h), mTxServ (crawl 1 day) and UltaHost's Vietnamese page
// (updated 5 days, crawl 21h) all publish full FTP/SFTP access plus
// a free/included MySQL database; SudoSecurity (updated 64 days,
// crawl 4h), Latency Host (crawl 3h) and Tavuru (crawl 13h) publish
// the same SFTP + MySQL pairing. Micahost truth today: game files
// live in the panel file manager only (the game panel has no SFTP
// tab — ?tab=sftp falls back to settings; SFTP in the panel belongs
// to VPS/hosting SSH), each file uploaded is capped at 64 MB
// (ux15 corrected the batch wording: one file per request), game plans include no MySQL database (the databases /
// extra-port quotas are legacy fields the custom panel does not
// deliver and PlanCard deliberately does not sell), and an extra
// NAT port is a support request, not self-serve. Public copy said
// none of this, so a buyer arriving with a FileZilla workflow or a
// plugin that requires external MySQL (LuckPerms/CoreProtect style)
// discovered the gap after paying. Copy-only fix, feature freeze;
// no FTP/SFTP, MySQL or extra port promised.
describe('competitor-refresh16 file/MySQL/extra-port truth is public and true', () => {
  test('logic behind the published file model exists', () => {
    // 64 MB upload cap per file (server also caps each request total).
    expect(read('server/docker.ts')).toContain('export const DOCKER_UPLOAD_CAP_BYTES = 64 * 1024 * 1024;');
    const action = read('src/pages/api/panel/[id]/[action].ts');
    expect(action).toContain('if (file.size > DOCKER_UPLOAD_CAP_BYTES)');
    expect(action).toContain('if (totalBytes > DOCKER_UPLOAD_CAP_BYTES)');
    // Panel file manager actions the copy names.
    for (const name of ["action === 'files'", "action === 'file-upload'", "action === 'file-folder'", "action === 'file-rename'", "action === 'file-delete'"]) {
      expect(action).toContain(name);
    }
    expect(read('src/lib/locales/errors-vi.ts')).toContain('Tệp vượt quá giới hạn tải lên 64 MB.');
    // No SFTP tab on the game panel; it falls back to settings.
    const panel = read('src/pages/panel/[id].astro');
    expect(panel).toContain("const validGameTabs = ['overview', 'console', 'files', 'addons', 'backups', 'settings'];");
    expect(panel).toContain("'sftp', 'ftp', 'databases', 'database', 'mysql', 'allocations', 'network', 'ports'");
    // Databases / extra-port quotas are legacy fields, not sold.
    expect(read('src/components/PlanCard.astro')).toContain('databases/extra-port quotas are legacy Pterodactyl fields');
    expect(read('src/components/PlanCard.astro')).toContain('do not sell them');
    // No public surface claims FTP/SFTP or MySQL is included.
    for (const rel of ['src/lib/locales/vi.ts', 'src/lib/locales/en.ts', 'src/lib/locales/legal-vi.ts', 'src/lib/locales/legal-en.ts', 'src/lib/locales/surfaces-vi.ts', 'src/lib/locales/surfaces-en.ts']) {
      const text = read(rel);
      expect(text).not.toContain('FTP đầy đủ');
      expect(text).not.toContain('MySQL miễn phí');
      expect(text).not.toContain('Full FTP');
      expect(text).not.toContain('free MySQL');
      expect(text).not.toContain('MySQL included');
      expect(text).not.toContain('MySQL databases included');
    }
  });

  test('VI copy: FAQ and terms state panel files, 64 MB cap, no FTP/SFTP/MySQL, extra port by request', () => {
    const vi = read('src/lib/locales/vi.ts');
    expect(vi).toContain("q7: 'Server game có FTP/SFTP, MySQL và cổng phụ không?'");
    expect(vi).toContain('mỗi tệp tải lên tối đa 64 MB');
    expect(vi).toContain('Micahost chưa có đăng nhập FTP/SFTP cho server game');
    expect(vi).toContain('mục SFTP trong panel là cho VPS/hosting có SSH, không dùng cho server game');
    expect(vi).toContain('Gói game cũng không kèm cơ sở dữ liệu MySQL');
    expect(vi).toContain('plugin bắt buộc MySQL bên ngoài thì cân nhắc kỹ trước khi mua');
    expect(vi).toContain('cổng ngoài egg không tự mở được trong panel');
    expect(vi).toContain('cổng phụ công khai theo egg');
    expect(vi).toContain('đừng mua dựa trên giả định chắc chắn có cổng phụ');
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('[m.landing.faq.q7, m.landing.faq.a7],');
    const legal = read('src/lib/locales/legal-vi.ts');
    expect(legal).toContain('Truy cập tệp, cơ sở dữ liệu và cổng phụ (server game)');
    expect(legal).toContain('Micahost chưa cấp đăng nhập FTP/SFTP cho server game');
    expect(legal).toContain('Gói game không kèm cơ sở dữ liệu MySQL');
    expect(legal).toContain('chỉ dựa vào cổng phụ ngoài egg khi Micahost đã xác nhận');
  });

  test('EN copy mirrors VI', () => {
    const en = read('src/lib/locales/en.ts');
    expect(en).toContain("q7: 'Do game servers include FTP/SFTP, MySQL and extra ports?'");
    expect(en).toContain('each file uploaded is at most 64 MB');
    expect(en).toContain('Micahost does not offer an FTP/SFTP login for game servers yet');
    expect(en).toContain('the SFTP section in the panel is for VPS/hosting with SSH, not for game servers');
    expect(en).toContain('Game plans do not include a MySQL database either');
    expect(en).toContain('a plugin that requires an external MySQL database deserves careful thought before buying');
    expect(en).toContain('a port beyond the egg cannot be opened by yourself in the panel');
    expect(en).toContain('public egg-declared extra ports');
    expect(en).toContain('do not buy assuming an extra port is guaranteed');
    const legal = read('src/lib/locales/legal-en.ts');
    expect(legal).toContain('File access, databases and extra ports (game servers)');
    expect(legal).toContain('Micahost does not provide an FTP/SFTP login for game servers yet');
    expect(legal).toContain('Game plans do not include a MySQL database');
    expect(legal).toContain('rely on a beyond-egg extra port only once Micahost has confirmed it');
  });
});
