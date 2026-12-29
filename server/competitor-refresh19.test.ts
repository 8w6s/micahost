import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp19 (2026-12-27): disk capacity / drive-type truth.
// Competitors publish storage up front: BisectHosting and Shockbyte
// list NVMe with unlimited disk space (crawl 1 day / 5 days), Apex
// lists NVMe on Ryzen nodes with plain SSD on a few older nodes
// (crawl 1 day), and Vietnam-facing plans state a fixed NVMe size
// per plan (VinaHost 20-80 GB, crawl 12 hours; Hostinger VN
// 50-400 GB NVMe, crawl 6 days). Micahost truth today: plan disk is
// a fixed per-plan cap (preset diskMb), the agent refuses panel
// file writes past the cap, managed backups carry a separate byte
// quota, and no drive type or disk speed is verified/published per
// plan yet (no real node bought). Yet generated public surfaces
// labelled every preset/custom disk "NVMe" — a drive-type claim
// nothing backs. Fix within feature freeze: generated surfaces
// state capacity only (admin-entered plan text is untouched, so a
// verified NVMe plan can still say so), plus plain FAQ/terms copy.
// No unlimited-disk or disk-speed promise added.
describe('competitor-refresh19 disk truth is public and true', () => {
  test('logic behind the published disk model exists', () => {
    // Fixed per-plan cap: preset diskMb is the sold capacity, and
    // the agent refuses panel writes past it.
    const paper = JSON.parse(read('eggs/minecraft-paper.mica.json'));
    expect(paper.mica.resourcePresets[0].diskMb).toBe(20480);
    const agent = read('agent/agent.ts');
    expect(agent).toContain('disk quota exceeded (${diskMb}MB plan)');
    expect(agent).toContain('directoryUsageBytes(server.dir)');
    // Managed backups have their own byte quota, separate from the
    // server disk cap.
    const backups = read('server/service-backups.ts');
    expect(backups).toContain('export function backupQuotaBytes');
    expect(backups).toContain('quotaDiskFactor');
    // Generated surfaces state capacity only, no drive-type claim.
    expect(read('server/games-catalog.ts')).toContain('disk: fmtGb(preset.diskMb),');
    for (const rel of [
      'server/games-catalog.ts',
      'src/pages/games/index.astro',
      'src/pages/games/[slug].astro',
      'src/components/CustomerWorkspace.astro',
      'src/lib/locales/vi.ts',
      'src/lib/locales/en.ts',
      'src/lib/locales/customer-vi.ts',
      'src/lib/locales/customer-en.ts',
    ]) {
      const text = read(rel);
      expect(text).not.toContain('GB NVMe');
      expect(text).not.toContain('Disk NVMe');
      expect(text).not.toContain('dung lượng NVMe');
      expect(text).not.toContain('NVMe storage');
      expect(text).not.toContain('unlimited disk');
      expect(text).not.toContain('đĩa không giới hạn');
    }
  });

  test('home FAQ publishes disk-cap and drive-type truth in VI and EN', () => {
    const vi = read('src/lib/locales/vi.ts');
    expect(vi).toContain('trần dung lượng cố định theo gói, không phải không giới hạn');
    expect(vi).toContain('world, tệp server, plugin/mod và log trong thư mục server cùng tính vào trần đó');
    expect(vi).toContain('Bản sao lưu quản lý có hạn mức riêng trong panel, không tính vào đĩa của server');
    expect(vi).toContain('ghi/tải tệp qua trình quản lý tệp của panel bị từ chối khi vượt trần');
    expect(vi).toContain('chưa công bố loại ổ (NVMe/SSD) hay tốc độ đọc/ghi theo từng gói');
    expect(vi).toContain('không cam kết một mức tốc độ đĩa cụ thể');
    const en = read('src/lib/locales/en.ts');
    expect(en).toContain('fixed per-plan capacity cap, not unlimited');
    expect(en).toContain('world, server files, plugins/mods and logs in the server folder all count toward that cap');
    expect(en).toContain('Managed backups have their own separate quota in the panel and do not count toward the server disk');
    expect(en).toContain('file writes/uploads through the panel file manager are refused past the cap');
    expect(en).toContain('does not publish the drive type (NVMe/SSD) or read/write speed per plan');
    expect(en).toContain('does not promise a specific disk speed');
    expect((read('src/pages/index.astro') + read('src/components/FaqSection.astro'))).toContain('[m.landing.faq.q10, m.landing.faq.a10]');
  });

  test('terms publish the same disk truth in VI and EN', () => {
    const vi = read('src/lib/locales/legal-vi.ts');
    expect(vi).toContain('Dung lượng đĩa (server game và code/tool)');
    expect(vi).toContain('trần dung lượng cố định theo gói, không phải không giới hạn');
    expect(vi).toContain('Bản sao lưu quản lý có hạn mức riêng, không tính vào đĩa của server');
    expect(vi).toContain('không công bố loại ổ (NVMe/SSD) hay tốc độ đọc/ghi theo gói trừ khi trang gói ghi rõ');
    const en = read('src/lib/locales/legal-en.ts');
    expect(en).toContain('Disk capacity (game servers and code/tool services)');
    expect(en).toContain('fixed per-plan capacity cap, not unlimited');
    expect(en).toContain('Managed backups have their own separate quota and do not count toward the server disk');
    expect(en).toContain('does not publish the drive type (NVMe/SSD) or read/write speed per plan unless the plan page states it');
  });
});
