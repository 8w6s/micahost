import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Bughunt27 — adversarial pass over the ux6 launch / publish /
 * interest / session surfaces. "Published / notified / enabled" must
 * not be presented as "on sale" when the plan cannot actually be
 * ordered or provisioned: interest entries need a live sales-open
 * signal (orderable plan + container node), launch node coverage is
 * per-location (a big node elsewhere / a down node here covers
 * nothing), bulk publish must not enable imageless/egg-less plans,
 * and the games catalog must not promise open/session for
 * location-less or image-less rows.
 */

const dir = mkdtempSync(join(tmpdir(), 'micahost-hunt27-'));
process.env.MICAHOST_DB = join(dir, 'hunt27.sqlite');
const accounts = await import('./accounts');
const pub = await import('./publish');
const launch = await import('./launch-readiness');
const shop = await import('./shop');
const { liveLineupEntry } = await import('./games-catalog');
const { DEFAULT_PRICING_CONFIG } = await import('./pricing');
let db = accounts.database();

const IMG = 'example/factorio:2.0.0';
const prov = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({ eggId: 'factorio', dockerImage: IMG, ...extra });
const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

let admin = 0;
let alice = 0;

function insertAccount(email: string, role = 'customer') {
  return Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, 'test', ?, 0)",
  ).run(email, role).lastInsertRowid);
}

function insertProduct(id: string, opts: {
  panelType?: string; price?: number | null; ram?: string; enabled?: number;
  template?: number; locations?: string[]; provision?: string;
} = {}) {
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations,
     enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', ?, ?, '2 vCPU', ?, '40 GB NVMe', 'Hunt27', ?, ?, ?, ?, ?, ?)`)
    .run(id, opts.panelType ?? 'game', `Gói ${id}`, opts.ram ?? '4 GB',
      opts.price === undefined ? 95_000 : opts.price,
      JSON.stringify(opts.locations ?? ['Singapore, SG']),
      opts.enabled ?? 1, opts.template ?? 0, opts.provision ?? prov(), Date.now());
}

function insertNode(id: string, location: string, ramGb: number, status = 'up') {
  const now = Date.now();
  db.query(`INSERT INTO infra_nodes
    (id, name, driver, endpoint, location, ram_gb, enabled, agent_status, created_at, updated_at)
    VALUES (?, ?, 'mica-agent', 'http://127.0.0.1:9', ?, ?, 1, ?, ?, ?)`)
    .run(id, `Node ${id}`, location, ramGb, status, now, now);
}

beforeAll(() => {
  accounts.closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'hunt27b.sqlite');
  db = accounts.database();
  admin = insertAccount('admin@hunt27.test', 'admin');
  alice = insertAccount('alice@hunt27.test');
  insertProduct('h27-open');
}, 60_000);

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

test('interest: notified+enabled is not "now on sale" once node/plan stops being orderable', async () => {
  pub.registerInterest(alice, 'h27-open', 'monthly');
  insertNode('h27-sg', 'Singapore, SG', 32);
  const notified = await pub.notifyInterestIfSalesOpen({
    notifier: async () => true,
  });
  expect(notified.map((e) => e.product_id)).toContain('h27-open');
  expect(pub.myInterests(alice)[0].salesOpen).toBe(true);

  // Node disabled after the notice: dashboard/InterestBox must stop
  // promising "now on sale" (ux6 gated only on enabled=1).
  db.query("UPDATE infra_nodes SET enabled = 0 WHERE id = 'h27-sg'").run();
  expect(pub.myInterests(alice)[0].productEnabled).toBe(true);
  expect(pub.myInterests(alice)[0].salesOpen).toBe(false);

  // Node back, but the plan loses its location (createOrder rejects):
  // still not on sale.
  db.query("UPDATE infra_nodes SET enabled = 1 WHERE id = 'h27-sg'").run();
  db.query("UPDATE catalog_products SET locations = '[]' WHERE id = 'h27-open'").run();
  expect(pub.myInterests(alice)[0].salesOpen).toBe(false);
  db.query(`UPDATE catalog_products SET locations = '["Singapore, SG"]'
    WHERE id = 'h27-open'`).run();
  expect(pub.myInterests(alice)[0].salesOpen).toBe(true);

  // Both customer surfaces consume the live signal, not enabled=1.
  expect(read('src/components/CustomerWorkspace.astro')).toContain('e.salesOpen');
  expect(read('src/components/InterestBox.astro')).toContain('entry.salesOpen');
});

test('launch: node coverage is per-location and excludes down/degraded agents', () => {
  insertProduct('h27-big', { ram: '16 GB', price: 299_000 });
  // SG node is small; a big node in another location must not cover a
  // 16GB Singapore plan (placement only falls back when NO node
  // declares the location, and then capacity still gates).
  db.query("UPDATE infra_nodes SET ram_gb = 4 WHERE id = 'h27-sg'").run();
  insertNode('h27-eu', 'Frankfurt, DE', 32);
  let snapshot = launch.collectLaunchSnapshot({});
  expect(snapshot.nodeCoverageOk).toBe(false);
  expect(snapshot.nodeCoverageDetail).toContain('Singapore, SG');

  // SG node big enough but down: still no coverage for SG plans,
  // even though the EU agent is up (node check only warns then).
  db.query("UPDATE infra_nodes SET ram_gb = 32, agent_status = 'down' WHERE id = 'h27-sg'").run();
  snapshot = launch.collectLaunchSnapshot({});
  expect(snapshot.nodeCoverageOk).toBe(false);

  db.query("UPDATE infra_nodes SET agent_status = 'degraded' WHERE id = 'h27-sg'").run();
  snapshot = launch.collectLaunchSnapshot({});
  expect(snapshot.nodeCoverageOk).toBe(false);

  db.query("UPDATE infra_nodes SET agent_status = 'up' WHERE id = 'h27-sg'").run();
  snapshot = launch.collectLaunchSnapshot({});
  expect(snapshot.nodeCoverageOk).toBe(true);
});

test('publish: bulk publish refuses imageless / egg-less / unreadable-RAM plans', () => {
  insertProduct('h27-noimg', {
    enabled: 0, template: 1, provision: JSON.stringify({ eggId: 'factorio' }),
  });
  insertProduct('h27-code-noegg', {
    panelType: 'code', ram: '512 MB', price: 19_000, enabled: 0, template: 1,
    provision: JSON.stringify({ dockerImage: IMG }),
  });
  insertProduct('h27-code-badram', {
    panelType: 'code', ram: '—', price: 19_000, enabled: 0, template: 1,
    provision: JSON.stringify({ codeEggId: 'discord-bot', dockerImage: IMG }),
  });
  for (const id of ['h27-noimg', 'h27-code-noegg', 'h27-code-badram']) {
    expect(() => pub.bulkPublish(admin, [{ id }], {
      locations: ['Singapore, SG'], confirm: true,
    })).toThrow();
    const row = db.query<{ enabled: number }, [string]>(
      'SELECT enabled FROM catalog_products WHERE id = ?').get(id);
    expect(row!.enabled).toBe(0);
  }
  // Admin publish counts/badges use the same orderable truth, so a
  // legacy enabled-but-broken row is not counted "published".
  const candidate = pub.listPublishCandidates().find((c) => c.id === 'h27-open');
  expect(candidate!.orderable).toBe(true);
  db.query("UPDATE catalog_products SET locations = '[]' WHERE id = 'h27-open'").run();
  expect(pub.listPublishCandidates().find((c) => c.id === 'h27-open')!.orderable).toBe(false);
  db.query(`UPDATE catalog_products SET locations = '["Singapore, SG"]'
    WHERE id = 'h27-open'`).run();
  expect(read('src/components/AdminPublish.astro')).toContain('c.orderable');
});

describe('games catalog/session surfaces', () => {
  test('location-less plans are not orderable; session CTA needs orderable plan', () => {
    const base = {
      panel_type: 'game', locations: [] as string[], ram: '4 GB',
      provision_config: { eggId: 'factorio', dockerImage: IMG },
    };
    expect(shop.isCatalogProductOrderable(base as never)).toBe(false);
    expect(shop.isCatalogProductOrderable(
      { ...base, locations: ['Singapore, SG'] } as never)).toBe(true);
    expect(shop.isCatalogProductOrderable({
      panel_type: 'code', locations: [],
      provision_config: { codeEggId: 'discord-bot', dockerImage: IMG },
    } as never)).toBe(false);
    // Detail/index session state must use the same predicate as
    // listSessionProducts (location + image), not enabled+price+RAM.
    for (const rel of ['src/pages/games/index.astro', 'src/pages/games/[slug].astro']) {
      const src = read(rel);
      expect(src).toContain('isCatalogProductOrderable');
      expect(src).not.toContain('cheapestSession = cheapest(mine');
    }
    expect(read('src/pages/games/[slug].astro'))
      .toContain('sessionProducts = gspSellable ? products.filter((p) => p.enabled === 1 && isRealProduct(p) && isCatalogProductOrderable(p)');
  });

  test('live lineup entry: imageless/location-less rows set no live price', () => {
    const product = (over: Record<string, unknown> = {}) => ({
      id: 'game-factorio-small', panel_type: 'game', enabled: 1, is_template: 0,
      monthly_price: 55_000, ram: '2 GB', locations: ['Singapore, SG'],
      provision_config: { eggId: 'factorio', dockerImage: IMG }, ...over,
    }) as never;
    const noimg = liveLineupEntry(
      [product({ provision_config: { eggId: 'factorio' } })], DEFAULT_PRICING_CONFIG);
    expect(noimg.minSession3hVnd).toBeNull();
    expect(noimg.minHourlyVnd).toBeNull();
    const noloc = liveLineupEntry(
      [product({ locations: [] })], DEFAULT_PRICING_CONFIG);
    expect(noloc.minSession3hVnd).toBeNull();
    expect(noloc.minHourlyVnd).toBeNull();
    const live = liveLineupEntry([product()], DEFAULT_PRICING_CONFIG);
    expect(live.minSession3hVnd).not.toBeNull();
  });
});
