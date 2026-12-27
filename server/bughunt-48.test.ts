import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Bughunt48: adversarial comp17 version/type/game-switch truth.
// Comp17 published "no self-serve version/type/game switch" in the FAQ
// and terms, but the rest of the product still contradicted it:
// .micasnap import only blocked a version/loader mismatch when
// artifacts rode along (a world-only snap from another version
// restored onto the old jar and its variables flipped the env
// overrides for the next recreate), mismatch errors told the user to
// "change the server version/loader first" / "set the version in
// server settings" (no such control), a recipe's displayed
// runtimeVersion never reached provisioning unless the author also
// duplicated it into variables, plan upgrade matched egg only so it
// silently switched version/type profile without reinstalling, the
// installer/micasnap env precedence was the reverse of provisioning
// (environmentJson beat cfg.env there, cfg.env wins at provision),
// and the buying/panel surfaces implied a Folia/Purpur/loader choice
// at order time while hiding the provisioned version/type entirely.
const dir = mkdtempSync(join(tmpdir(), 'micahost-hunt48-'));
process.env.MICAHOST_DB = join(dir, 'hunt48.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const pub = await import('./publish');
const installer = await import('./modpack-installer');
const { parseRecipe } = await import('./egg-recipe');
let db = accounts.database();
const DAY = 86_400_000;
const now = Date.now();
const location = shop.listLocations()[0];
const PINNED = 'ghcr.io/example/server@sha256:' + 'e'.repeat(64);
let customerId = 0;
let serviceId = '';

function product(id: string, price: number, cfg: unknown, ram = '4 GB', disk = '40 GB') {
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations,
     enabled, is_template, provision_config, ptero_backups, setup_fee, is_preorder,
     location_stock, updated_at)
    VALUES (?, 'hosting', 'game', ?, '2 vCPU', ?, ?, '-', ?, ?, 1, 0, ?, 3, 0, 0, '{}', ?)
    ON CONFLICT(id) DO UPDATE SET monthly_price=excluded.monthly_price,
      provision_config=excluded.provision_config, ram=excluded.ram,
      disk=excluded.disk, locations=excluded.locations, enabled=1`)
    .run(id, id, ram, disk, price, JSON.stringify([location]),
      JSON.stringify(cfg), now);
}

beforeAll(() => {
  accounts.closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'hunt48b.sqlite');
  db = accounts.database();
  shop.seedCatalog();
  customerId = Number(db.query(
    'INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, ?, ?, ?)',
  ).run('khach@hunt48.test', 'test', 'customer', 5_000_000).lastInsertRowid);
  db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(pub.PUBLISH_CONFIG_KEY, JSON.stringify({
      nodeRamGb: 4096, hostReserveRamGb: 4, quotaPercent: 100,
      waitlistHoldHours: 48, waitlistNotifyMode: 'auto', freePoolPercentOfNode: 5,
    }), now);
  // Current plan: cfg.env pins 1.21.4/paper; the legacy environmentJson
  // disagrees (26.3/folia). Provisioning lets cfg.env win.
  product('h48-paper-4', 50_000, {
    eggId: 'minecraft-paper', dockerImage: PINNED,
    env: 'MINECRAFT_VERSION=1.21.4\nSERVER_SOFTWARE=paper',
    environmentJson: JSON.stringify({ MINECRAFT_VERSION: '26.3', SERVER_SOFTWARE: 'folia' }),
  });
  // Same egg, bigger, but a different version/type: an upgrade must
  // not silently switch the profile without reinstalling.
  product('h48-folia-8', 100_000, {
    eggId: 'minecraft-paper', dockerImage: PINNED,
    env: 'MINECRAFT_VERSION=26.3\nSERVER_SOFTWARE=folia',
  }, '8 GB', '80 GB');
  // Same resolved version/type as current (via environmentJson only).
  product('h48-paper-8', 100_000, {
    eggId: 'minecraft-paper', dockerImage: PINNED,
    environmentJson: JSON.stringify({ MINECRAFT_VERSION: '1.21.4', SERVER_SOFTWARE: 'paper' }),
  }, '8 GB', '80 GB');
  const oid = randomUUID();
  serviceId = randomUUID();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type,
      location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at,
      ptero_backups)
    VALUES (?, ?, 'h48-paper-4', 'h48-paper-4', 'hosting', 'game', ?, '2 vCPU', '4 GB',
      '40 GB', 1, 50000, 50000, 'active', ?, 3)`)
    .run(oid, customerId, location, now - 10 * DAY);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type,
      location, cpu, ram, disk, status, created_at, expires_at, ip_address)
    VALUES (?, ?, ?, 'h48-paper-4', 'hosting', 'game', ?, '2 vCPU', '4 GB', '40 GB',
      'active', ?, ?, '127.0.0.1')`)
    .run(serviceId, oid, customerId, location, now - 10 * DAY, now + 20 * DAY);
});
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

describe('bughunt48: adversarial comp17 version/type/game-switch truth', () => {
  test('H1 micasnap mismatch blocks without artifacts; identity variables never apply', () => {
    const snap = read('server/micasnap.ts');
    // The version/loader check is not gated on artifacts/modpack.
    expect(snap).not.toContain('if (manifest.artifacts.length || manifest.modpack) {');
    expect(snap).toContain('isVersionIdentityKey');
    // Wording: no impossible "change the server version first".
    expect(snap).not.toContain('đổi phiên bản server trước');
    expect(snap).toContain('Panel chưa có nút tự đổi phiên bản/loader');
    expect(snap).toContain('đặt gói đúng phiên bản/loader trong bản chụp');
  });

  test('H2 mismatch errors never instruct an impossible panel change', () => {
    const inst = read('server/modpack-installer.ts');
    expect(inst).not.toContain('Đổi phiên bản server trước khi cài');
    expect(inst).not.toContain('Đổi loader của server trước khi cài');
    expect(inst).toContain('Panel chưa có nút tự đổi phiên bản');
    expect(inst).toContain('Panel chưa có nút tự đổi loader');
    for (const rel of ['src/lib/locales/panel-vi.ts', 'src/lib/locales/panel-en.ts']) {
      const text = read(rel);
      expect(text).not.toContain('Đặt lại phiên bản Minecraft trong cài đặt server');
      expect(text).not.toContain('Set the Minecraft version in server settings');
      expect(text).not.toContain('Kiểm tra lại cấu hình server hoặc liên hệ hỗ trợ');
      expect(text).not.toContain('Check the server configuration or contact support');
    }
    expect(read('src/lib/locales/panel-vi.ts')).toContain('Panel chưa có nút tự đổi phiên bản');
    expect(read('src/lib/locales/panel-en.ts')).toContain('no self-serve button to change the version');
  });

  test('H3 recipe runtimeVersion is the provisioned Minecraft version', () => {
    const derived = parseRecipe({
      schema: 'mica-recipe/1', name: 'SMP phien ban cu', description: '',
      baseEggId: 'minecraft-paper', runtimeVersion: '1.21.4',
      tags: [], artifacts: [], configOverrides: {}, variables: {},
    });
    expect(derived.variables.MINECRAFT_VERSION).toBe('1.21.4');
    expect(() => parseRecipe({
      schema: 'mica-recipe/1', name: 'SMP lech phien ban', description: '',
      baseEggId: 'minecraft-paper', runtimeVersion: '1.21.4',
      tags: [], artifacts: [], configOverrides: {},
      variables: { MINECRAFT_VERSION: '26.3' },
    })).toThrow(/runtimeVersion/);
    // Recipe use surface states the version/type is fixed at provision.
    const recipes = read('src/components/EggRecipes.astro');
    expect(recipes).toContain('data-er-version-note');
  });

  test('H4 upgrade never switches version/type profile', () => {
    const ids = shop.listEligibleUpgradePlans(serviceId, customerId)
      .map((o) => o.productId);
    expect(ids).toContain('h48-paper-8');
    expect(ids).not.toContain('h48-folia-8');
    expect(() => shop.createPlanUpgradeInvoice(serviceId, customerId, 'h48-folia-8'))
      .toThrow();
  });

  test('H5 installer profile env precedence matches provisioning (cfg.env wins)', () => {
    const ctx = installer.getInstallerContext(serviceId, now);
    expect(ctx?.profile?.mcVersion).toBe('1.21.4');
    expect(ctx?.profile?.loader).toBe('paper');
  });

  test('H6 buying and panel surfaces state provisioned version, no choice implied', () => {
    const surfacesVi = read('src/lib/locales/surfaces-vi.ts');
    const surfacesEn = read('src/lib/locales/surfaces-en.ts');
    expect(surfacesVi).toContain('versionShort:');
    expect(surfacesVi).toContain('versionStickyTag:');
    expect(surfacesVi).toContain('chưa có nút tự đổi phiên bản, loại server/loader, cài lại sạch hay đổi game');
    expect(surfacesEn).toContain('versionShort:');
    expect(surfacesEn).toContain('versionStickyTag:');
    expect(surfacesEn).toContain('no self-serve button to change the version, server type/loader, clean-reinstall or switch game');
    // Slug descriptions no longer tell the buyer to choose Folia/Purpur.
    expect(surfacesVi).not.toContain('chọn Folia');
    expect(surfacesVi).not.toContain('chọn Purpur');
    expect(surfacesEn).not.toContain('choose Folia');
    expect(surfacesEn).not.toContain('choose Purpur');
    for (const rel of [
      'src/pages/games/index.astro', 'src/pages/games/[slug].astro',
      'src/pages/order/index.astro', 'src/components/CustomerWorkspace.astro',
      'src/components/SessionRental.astro', 'src/components/InterestBox.astro',
    ]) {
      expect(read(rel)).toContain('version');
      expect(read(rel)).toMatch(/versionShort|versionStickyTag/);
    }
    // Checkout software label is the provisioned version/type, not the
    // docker image / "Mica Container".
    expect(read('src/components/CustomerWorkspace.astro'))
      .toContain('provisionedVersionLabel');
    // Panel settings: version/type card + legacy aliases + VI heading.
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain('data-panel-version-type');
    expect(panel).toContain('id="version-type-switch"');
    expect(panel).not.toContain("'Loại server'");
    expect(panel).toContain('Gói & thanh toán');
    const panelPage = read('src/pages/panel/[id].astro');
    for (const alias of ['version', 'reinstall', 'egg', 'startup', 'software', 'loader']) {
      expect(panelPage).toContain(`'${alias}'`);
    }
  });
});
