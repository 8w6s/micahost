import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseSpecMb } from './pricing';
import { parseDiskBytes as backupParseDiskBytes, backupQuotaBytes } from './service-backups';
import { parseDiskBytes as addonParseDiskBytes } from './modpack-installer';
import { diskCapExceeded } from './docker';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const GiB = 1024 ** 3;

// Bughunt52 (2026-12-27): adversarial hunt on comp19 disk truth.
// Findings fixed here: (1) custom-order generated plan name/disk
// still said "GB NVMe"; (2) feature SVG title claimed an NVMe
// cluster and Palworld copy implied an SSD is provided; admin
// placeholders nudged unverified drive-type text; (3) backup /
// addon / snap / world disk parsers diverged from provisioning
// parseSpecMb ("2x20 GB" sized caps off 2 GB); (4) agent upgrade
// kept the old diskMb panel-write quota until manual recreate
// (youki ignored diskMb entirely); (5) docker-direct panel file
// writes/uploads refused nothing past the cap when StorageOpt was
// unavailable, contradicting FAQ/terms; (6) upgrade UI never said
// the new disk size may need a container recreate on some nodes,
// and terms/FAQ disk model named game servers only, not code/tool.
describe('bughunt52 disk truth', () => {
  test('disk parsers agree with provisioning on every spec shape', () => {
    for (const spec of ['20 GB', '2x20 GB', '1,5 TB', '512 MB', '20 GB NVMe', '20']) {
      const provisioned = parseSpecMb(spec, 0) * 1024 * 1024;
      expect(backupParseDiskBytes(spec)).toBe(provisioned);
      expect(addonParseDiskBytes(spec)).toBe(provisioned);
    }
    expect(backupParseDiskBytes('2x20 GB')).toBe(40 * GiB);
    expect(backupParseDiskBytes('unlimited')).toBe(0);
    expect(addonParseDiskBytes('unlimited')).toBeNull();
    // Backup quota scales off the same provisioned disk number.
    expect(backupQuotaBytes({ disk: '2x20 GB' })).toBeGreaterThan(
      backupQuotaBytes({ disk: '2 GB' }));
  });

  test('docker-direct panel write cap decision', () => {
    const cap = 20 * GiB;
    expect(diskCapExceeded({ usedBytes: cap, replacedBytes: 0 }, 1, cap)).toBe(true);
    expect(diskCapExceeded({ usedBytes: cap, replacedBytes: GiB }, GiB, cap)).toBe(false);
    expect(diskCapExceeded({ usedBytes: cap - 10, replacedBytes: 0 }, 10, cap)).toBe(false);
    // Unmeasurable usage falls back to StorageOpt, never a false refusal.
    expect(diskCapExceeded(null, GiB, cap)).toBe(false);
    expect(diskCapExceeded({ usedBytes: cap, replacedBytes: 0 }, 1, 0)).toBe(false);
    const action = read('src/pages/api/panel/[id]/[action].ts');
    expect(action).toContain('dockerDiskCapRefused');
    expect(action).toContain("errJson(m, 'diskQuota', 413)");
    expect(read('src/lib/locales/errors-vi.ts')).toContain('panel.diskQuota');
    expect(read('src/lib/locales/errors-en.ts')).toContain('panel.diskQuota');
  });

  test('no generated surface claims a drive type', () => {
    const shop = read('server/shop.ts');
    expect(shop).not.toContain('GB NVMe');
    expect(shop).toContain('disk: `${disk} GB`,');
    expect(read('public/assets/feature-proxmox.svg')).not.toContain('NVMe');
    for (const rel of [
      'server/games-catalog.ts',
      'src/lib/locales/surfaces-en.ts',
      'eggs/palworld.mica.json',
      'server/pricing.ts',
      'src/lib/locales/admin-vi.ts',
      'src/lib/locales/admin-en.ts',
    ]) {
      const text = read(rel);
      expect(text).not.toContain('GB NVMe');
      expect(text).not.toContain('SSD bắt buộc');
      expect(text).not.toContain('an SSD');
    }
  });

  test('agent upgrade applies the new disk cap to panel-write quota', () => {
    const agent = read('agent/agent.ts');
    expect(agent).toContain('diskMb: nextDiskMb');
    expect(agent).not.toContain('diskMb: previousDiskMb');
    expect(agent).toContain('diskPending: false');
    // youki branch validates and stores diskMb too.
    expect(agent).toContain('...(diskMb !== undefined ? { diskMb: Math.round(diskMb) } : {})');
  });

  test('upgrade disk timing and code/tool disk model are disclosed VI+EN', () => {
    expect(read('src/lib/locales/customer-vi.ts')).toContain('upgradeDiskNote');
    expect(read('src/lib/locales/customer-vi.ts')).toContain('tạo lại container trên một số node');
    expect(read('src/lib/locales/customer-en.ts')).toContain('upgradeDiskNote');
    expect(read('src/lib/locales/customer-en.ts')).toContain('container recreate on some nodes');
    for (const rel of [
      'src/components/CustomerWorkspace.astro',
      'src/components/HostingPanel.astro',
    ]) {
      expect(read(rel)).toContain('c.services.upgradeDiskNote');
    }
    expect(read('src/lib/locales/vi.ts')).toContain('Gói code/tool cũng vậy');
    expect(read('src/lib/locales/en.ts')).toContain('Code/tool plans work the same way');
    expect(read('src/lib/locales/legal-vi.ts')).toContain('server game và code/tool');
    expect(read('src/lib/locales/legal-en.ts')).toContain('game servers and code/tool services');
  });
});
