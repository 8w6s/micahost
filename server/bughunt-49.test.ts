import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Bughunt49: adversarial ux16 version-label surfaces. Ux16 named the
// provisioned version/type at buying choice points, but the label
// itself could lie: a recipe card claimed the egg-default software
// the recipe never pins (the plan's software is what provisions),
// unknown/mixed-case/'latest'/space-padded identity values fell back
// to Paper/Fabric/Vanilla while the installer rejects or installs
// something else, the games index printed the egg default next to a
// CTA for a differently-configured plan, session bundles/lists and
// the session APIs dropped the label ux16 added, compare/custom/
// sticky surfaces showed only a generic tag, and upgrade options
// never named the identity they preserve (which, with recipe
// overrides, is not the target plan's label).
const dir = mkdtempSync(join(tmpdir(), 'micahost-hunt49-'));
process.env.MICAHOST_DB = join(dir, 'hunt49.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const pub = await import('./publish');
const recipes = await import('./egg-recipes');
const rental = await import('./session-rental');
const vp = await import('./version-profile');
let db = accounts.database();
const DAY = 86_400_000;
const now = Date.now();
const location = shop.listLocations()[0];
const PINNED = 'ghcr.io/example/server@sha256:' + 'f'.repeat(64);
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
  process.env.MICAHOST_DB = join(dir, 'hunt49b.sqlite');
  db = accounts.database();
  shop.seedCatalog();
  customerId = Number(db.query(
    'INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, ?, ?, ?)',
  ).run('khach@hunt49.test', 'test', 'customer', 5_000_000).lastInsertRowid);
  db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(pub.PUBLISH_CONFIG_KEY, JSON.stringify({
      nodeRamGb: 4096, hostReserveRamGb: 4, quotaPercent: 100,
      waitlistHoldHours: 48, waitlistNotifyMode: 'auto', freePoolPercentOfNode: 5,
    }), now);
  // Folia 26.3 plan: a recipe pinning only the version provisions
  // Folia <recipe version>, not Paper <recipe version>.
  product('h49-folia-4', 50_000, {
    eggId: 'minecraft-paper', dockerImage: PINNED,
    env: 'MINECRAFT_VERSION=26.3\nSERVER_SOFTWARE=folia',
  });
  product('h49-folia-8', 100_000, {
    eggId: 'minecraft-paper', dockerImage: PINNED,
    env: 'MINECRAFT_VERSION=26.3\nSERVER_SOFTWARE=folia',
  }, '8 GB', '80 GB');
  const oid = randomUUID();
  serviceId = randomUUID();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type,
      location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at,
      ptero_backups)
    VALUES (?, ?, 'h49-folia-4', 'h49-folia-4', 'hosting', 'game', ?, '2 vCPU', '4 GB',
      '40 GB', 1, 50000, 50000, 'active', ?, 3)`)
    .run(oid, customerId, location, now - 10 * DAY);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type,
      location, cpu, ram, disk, status, created_at, expires_at, ip_address)
    VALUES (?, ?, ?, 'h49-folia-4', 'hosting', 'game', ?, '2 vCPU', '4 GB', '40 GB',
      'active', ?, ?, '127.0.0.1')`)
    .run(serviceId, oid, customerId, location, now - 10 * DAY, now + 20 * DAY);
  // Recipe override identity on top of the Folia plan.
  recipes.ensureEggRecipeTables();
  db.query('INSERT OR REPLACE INTO service_env_overrides (service_id, key, value) VALUES (?, ?, ?)')
    .run(serviceId, 'MINECRAFT_VERSION', '1.21.4');
  db.query('INSERT OR REPLACE INTO service_env_overrides (service_id, key, value) VALUES (?, ?, ?)')
    .run(serviceId, 'SERVER_SOFTWARE', 'purpur');
});
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

describe('bughunt49: adversarial ux16 version-label surfaces', () => {
  test('H1 recipe label states only what the recipe pins; use label is recipe+plan combined', () => {
    // Version pinned, software not: no invented Paper.
    expect(vp.recipeVersionLabel({
      baseEggId: 'minecraft-paper', runtimeVersion: '1.21.4', variables: {},
    })).toBe('Minecraft 1.21.4');
    // Nothing pinned: no egg-default claim.
    expect(vp.recipeVersionLabel({
      baseEggId: 'minecraft-paper', variables: {},
    })).toBeNull();
    expect(vp.recipeVersionLabel({
      baseEggId: 'minecraft-modded', variables: { MINECRAFT_VERSION: '1.20.1' },
    })).toBe('Minecraft 1.20.1');
    expect(vp.recipeVersionLabel({
      baseEggId: 'terraria', variables: {},
    })).toBeNull();
    expect(vp.recipeVersionLabel({
      baseEggId: 'rust', runtimeVersion: '1.0', variables: {},
    })).toBeNull();
    // Fully pinned stays a full label.
    expect(vp.recipeVersionLabel({
      baseEggId: 'minecraft-paper', runtimeVersion: '1.21.4',
      variables: { SERVER_SOFTWARE: 'folia' },
    })).toBe('Minecraft Folia 1.21.4');
    // The plan option in recipe-use shows the combined identity that
    // actually provisions: plan Folia + recipe version 1.21.4.
    const options = recipes.listRecipeProducts('minecraft-paper', {
      baseEggId: 'minecraft-paper', runtimeVersion: '1.21.4', variables: {},
    });
    const folia = options.find((o) => o.id === 'h49-folia-4');
    expect(folia?.version_label).toBe('Minecraft Folia 1.21.4');
    const ui = read('src/components/EggRecipes.astro');
    expect(ui).toContain('listRecipeProducts(detail.payload.baseEggId, detail.payload)');
    expect(ui).toContain('data-version-label');
    expect(ui).not.toContain("'This recipe provisions'");
  });

  test('H2 invalid identity values never fall back to a lying label', () => {
    const label = (env: string, eggId = 'minecraft-paper') =>
      vp.provisionedVersionLabel({ eggId, env });
    // Unknown software: installer exits, label must not say Paper.
    expect(label('SERVER_SOFTWARE=spigot\nMINECRAFT_VERSION=1.21.4')).toBeNull();
    // Mixed case: installer case-match is lowercase-only.
    expect(label('SERVER_SOFTWARE=Folia\nMINECRAFT_VERSION=1.21.4')).toBeNull();
    expect(label('LOADER=Fabric\nMINECRAFT_VERSION=1.21.4', 'minecraft-modded')).toBeNull();
    expect(label('LOADER=quilt\nMINECRAFT_VERSION=1.21.4', 'minecraft-modded')).toBeNull();
    // 'latest'/empty/quoted versions are not a joinable exact version.
    expect(label('SERVER_SOFTWARE=paper\nMINECRAFT_VERSION=latest')).toBeNull();
    expect(label('SERVER_SOFTWARE=purpur\nMINECRAFT_VERSION=latest')).toBeNull();
    expect(label('MINECRAFT_VERSION=')).toBeNull();
    expect(label('MINECRAFT_VERSION="1.21.4"')).toBeNull();
    // Terraria install: anything but exact tmodloader installs vanilla.
    expect(label('MODE=TModLoader', 'terraria')).toBe('Terraria Vanilla');
    expect(label('MODE=tmodloader', 'terraria')).toBe('Terraria tModLoader');
    expect(label('MODE=modded', 'terraria')).toBe('Terraria Vanilla');
    // Valid labels unchanged.
    expect(label('SERVER_SOFTWARE=folia\nMINECRAFT_VERSION=1.21.4'))
      .toBe('Minecraft Folia 1.21.4');
    expect(vp.provisionedVersionLabel({ eggId: 'minecraft-paper' }))
      .toBe('Minecraft Paper 26.3');
  });

  test('H2b env resolver mirrors provisioning spacing/override rules', () => {
    // Space before '=': provisioning drops the key, egg default fills.
    expect(vp.provisionedVersionLabel({
      eggId: 'minecraft-paper', env: 'MINECRAFT_VERSION =1.21.4',
    })).toBe('Minecraft Paper 26.3');
    // Space after '=': value carries the space, installer rejects it.
    expect(vp.provisionedVersionLabel({
      eggId: 'minecraft-paper', env: 'MINECRAFT_VERSION= 1.21.4',
    })).toBeNull();
    expect(vp.provisionedVersionLabel({
      eggId: 'minecraft-paper', env: 'SERVER_SOFTWARE= folia\nMINECRAFT_VERSION=1.21.4',
    })).toBeNull();
    // Shell-metachar override never reaches the container env.
    expect(vp.provisionedVersionLabel(
      { eggId: 'minecraft-paper' },
      [['MINECRAFT_VERSION', '1.21.4;rm -rf /']],
    )).toBe('Minecraft Paper 26.3');
  });

  test('H3 games index/slug label matches the CTA plan, default is qualified', () => {
    const index = read('src/pages/games/index.astro');
    expect(index).toContain('data-game-version-label');
    expect(index).toContain('cheapestOpen');
    expect(index).toMatch(/versionLabelFor|ctaVersionLabel/);
    expect(index).toContain("'Default: '");
    const slug = read('src/pages/games/[slug].astro');
    expect(slug).toContain('data-game-hero-version');
  });

  test('H4 session bundle/list/API surfaces carry the label', () => {
    rental.ensureSessionRentalTables();
    const bundleId = randomUUID();
    db.query(`INSERT INTO session_bundles
      (id, account_id, product_id, product_name, cpu, ram, disk, location,
       monthly_price, session_hours, sessions_total, sessions_used,
       list_per_session, price_per_session, price_paid, status,
       expires_at, created_at, updated_at)
      VALUES (?, ?, 'h49-folia-4', 'h49-folia-4', '2 vCPU', '4 GB', '40 GB', ?,
       50000, 3, 5, 0, 10000, 9000, 45000, 'active', ?, ?, ?)`)
      .run(bundleId, customerId, location, now + 30 * DAY, now, now);
    const bundles = rental.listMyBundles(customerId);
    expect(bundles.find((b) => b.id === bundleId)?.version_label)
      .toBe('Minecraft Folia 26.3');
    const ui = read('src/components/SessionRental.astro');
    expect(ui).toContain('bundle.version_label');
    expect(ui).toContain('item.version_label');
    const shared = read('src/pages/api/sessions/_shared.ts');
    expect(shared).toContain('version_label: view.version_label');
    expect(shared).toContain('version_label: bundle.version_label');
    const join = read('src/pages/api/sessions/join.ts');
    expect(join).toContain('version_label: preview.version_label');
  });

  test('H5 compare/custom/sticky surfaces name the actual label', () => {
    const customer = read('src/components/CustomerWorkspace.astro');
    expect(customer).toContain('data-compare-version-label');
    expect(customer).toContain('data-custom-version-label');
    expect(customer).toContain('data-mobile-version-label');
    const order = read('src/pages/order/index.astro');
    expect(order).toContain('data-pub-sticky-version');
    expect(order).toContain('stickyVersion');
  });

  test('H6 upgrade options name the preserved identity incl. recipe overrides', () => {
    const options = shop.listEligibleUpgradePlans(serviceId, customerId);
    const target = options.find((o) => o.productId === 'h49-folia-8');
    expect(target).toBeDefined();
    // Service runs Purpur 1.21.4 via recipe overrides on a Folia 26.3
    // plan; upgrading preserves that, it does not switch to the
    // target plan's Folia 26.3.
    expect(target?.versionLabel).toBe('Minecraft Purpur 1.21.4');
    const customer = read('src/components/CustomerWorkspace.astro');
    expect(customer).toContain('opt.versionLabel');
  });
});
