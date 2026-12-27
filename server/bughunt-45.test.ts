import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Bughunt45: adversarial ux14 location stock / session picker / join
 * disclosure. Ux14 disabled sold-out locations in every picker but
 * left the server open (its own backlog): session create, bundle buy,
 * bundle redeem and session activation all accepted a sold-out
 * location, an invalid location silently fell back to locations[0],
 * recipe-use had no picker and no stock gate at all, an expired
 * service's renewal (and a first-service payment for an order that
 * never reserved stock) could re-take a place already resold, and
 * the remaining-places count kept expired/ended-retained services
 * holding stock on the UI for days after the server had freed it.
 */
const dir = mkdtempSync(join(tmpdir(), 'micahost-hunt45-'));
process.env.MICAHOST_DB = join(dir, 'hunt45.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const rental = await import('./session-rental');
const recipes = await import('./egg-recipes');
const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const db = accounts.database();
const DAY = 86_400_000;
let hostId = 0;
let seq = 0;

function product(id: string, locations: string[], stock: Record<string, number>, panel = 'game') {
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations,
     enabled, is_template, provision_config, location_stock, updated_at)
    VALUES (?, 'hosting', ?, ?, '2 vCPU', '4 GB', '40 GB', '-', 120000, ?, 1, 0, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET locations=excluded.locations,
      location_stock=excluded.location_stock, enabled=1`)
    .run(id, panel, id, JSON.stringify(locations),
      JSON.stringify({ eggId: 'minecraft-paper', dockerImage: 'test/paper' }),
      JSON.stringify(stock), Date.now());
}

/** A live reservation: pending order (no service) at product/location. */
function fillPlace(productId: string, location: string) {
  const oid = randomUUID();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type,
      location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, ?, 'hosting', 'game', ?, '2 vCPU', '4 GB', '40 GB', 1, 120000, 120000, 'pending_payment', ?)`)
    .run(oid, hostId, productId, productId, location, Date.now());
  return oid;
}

const balance = () => db.query<{ balance: number }, [number]>(
  'SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?',
).get(hostId)?.balance ?? 0;

beforeAll(() => {
  hostId = Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, full_name, balance) VALUES (?, 'test', 'customer', ?, 5000000)",
  ).run('host45@example.test', 'Chủ Buổi').lastInsertRowid);
  db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES
    ('bank_name', 'Test Bank', 0), ('bank_bin', '970422', 0),
    ('account_number', '1234567890', 0), ('account_name', 'Test Account', 0),
    ('publish_config_v1', ?, 0)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(JSON.stringify({ nodeRamGb: 256, hostReserveRamGb: 4, quotaPercent: 100, waitlistHoldHours: 48, waitlistNotifyMode: 'auto' }));
  rental.setSessionProvisionForTests(async () => ({ triggered: false, status: 'pending' }));
  recipes.setRecipeInstallDepsForTests({
    downloadArtifact: async (artifact) => new TextEncoder().encode(
      `luckperms-${artifact.source.versionId}`),
    provision: async (serviceId) => {
      db.query("UPDATE services SET status = 'active' WHERE id = ?").run(serviceId);
    },
    installFiles: async () => {},
  });
});

afterAll(() => {
  rental.setSessionProvisionForTests(null);
  recipes.setRecipeInstallDepsForTests(null);
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

test('H1 session create rejects sold-out/invalid location; empty picks first with places', () => {
  seq += 1;
  const pid = `h45-create-${seq}`;
  product(pid, ['Singapore, SG', 'Tokyo, JP'], { 'Singapore, SG': 0, 'Tokyo, JP': 2 });
  expect(() => rental.createRentalSession({
    hostAccountId: hostId, productId: pid, durationHours: 3, splitCount: 2, location: 'Singapore, SG',
  })).toThrow('location out of stock');
  expect(() => rental.createRentalSession({
    hostAccountId: hostId, productId: pid, durationHours: 3, splitCount: 2, location: 'Hà Nội, VN',
  })).toThrow('invalid location');
  const ok = rental.createRentalSession({
    hostAccountId: hostId, productId: pid, durationHours: 3, splitCount: 2, location: '',
  });
  expect(ok.location).toBe('Tokyo, JP');
  rental.cancelRentalSession(ok.id, hostId);
});

test('H1 bundle buy rejects sold-out/invalid location without debiting the wallet', () => {
  seq += 1;
  const pid = `h45-bundle-${seq}`;
  product(pid, ['Singapore, SG', 'Tokyo, JP'], { 'Singapore, SG': 0, 'Tokyo, JP': 2 });
  const before = balance();
  expect(() => rental.buySessionBundle({
    accountId: hostId, productId: pid, sessionHours: 3, sessions: 5, location: 'Singapore, SG',
  })).toThrow('location out of stock');
  expect(() => rental.buySessionBundle({
    accountId: hostId, productId: pid, sessionHours: 3, sessions: 5, location: 'Nowhere',
  })).toThrow('invalid location');
  expect(balance()).toBe(before);
  const bundle = rental.buySessionBundle({
    accountId: hostId, productId: pid, sessionHours: 3, sessions: 5, location: '',
  });
  expect(bundle.location).toBe('Tokyo, JP');
});

test('H1 bundle redeem and session activation cannot oversell a place that filled meanwhile', () => {
  seq += 1;
  const pid = `h45-redeem-${seq}`;
  product(pid, ['Tokyo, JP'], { 'Tokyo, JP': 1 });
  const bundle = rental.buySessionBundle({
    accountId: hostId, productId: pid, sessionHours: 3, sessions: 5, location: 'Tokyo, JP',
  });
  const filler = fillPlace(pid, 'Tokyo, JP');
  expect(() => rental.redeemSessionBundle({ bundleId: bundle.id, accountId: hostId }))
    .toThrow('location out of stock');
  const row = db.query<{ sessions_used: number }, [string]>(
    'SELECT sessions_used FROM session_bundles WHERE id = ?',
  ).get(bundle.id);
  expect(row?.sessions_used).toBe(0);
  db.query("UPDATE orders SET status = 'cancelled' WHERE id = ?").run(filler);

  // Collecting session created while a place was free; the place is
  // then taken by a monthly order, so host payment must not activate
  // (and must not debit) until a place frees up.
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: pid, durationHours: 3, splitCount: 1, location: 'Tokyo, JP',
  });
  const filler2 = fillPlace(pid, 'Tokyo, JP');
  const before = balance();
  expect(() => rental.payShareWithWallet(session.id, hostId)).toThrow('location out of stock');
  expect(balance()).toBe(before);
  expect(rental.getRentalSessionView(session.id, hostId)?.session.status).toBe('collecting');
  db.query("UPDATE orders SET status = 'cancelled' WHERE id = ?").run(filler2);
  expect(rental.payShareWithWallet(session.id, hostId).activatedServiceId).toBeTruthy();
});

test('H1 waking an ended session cannot retake a resold place', () => {
  seq += 1;
  const pid = `h45-wake-${seq}`;
  product(pid, ['Tokyo, JP'], { 'Tokyo, JP': 1 });
  const session = rental.createRentalSession({
    hostAccountId: hostId, productId: pid, durationHours: 3, splitCount: 1, location: 'Tokyo, JP',
  });
  rental.payShareWithWallet(session.id, hostId);
  const now = Date.now();
  db.query("UPDATE rental_sessions SET status = 'ended', ends_at = ? WHERE id = ?")
    .run(now - 3_600_000, session.id);
  db.query("UPDATE services SET status = 'suspended', expires_at = ? WHERE order_id = (SELECT order_id FROM rental_sessions WHERE id = ?)")
    .run(now - 3_600_000, session.id);
  fillPlace(pid, 'Tokyo, JP');
  const before = balance();
  expect(() => rental.extendRentalSession(session.id, hostId, 1, now))
    .toThrow('location out of stock');
  expect(balance()).toBe(before);
});

test('H2 remaining places count live reservations only, once per order', () => {
  seq += 1;
  const pid = `h45-count-${seq}`;
  product(pid, ['Tokyo, JP'], { 'Tokyo, JP': 2 });
  const now = Date.now();
  // Expired, suspended, retained service (ended session / lapsed
  // monthly): the server freed this place at expiry, so the picker
  // must not keep calling it sold out through the retention window.
  const oid = randomUUID();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type,
      location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, ?, 'hosting', 'game', 'Tokyo, JP', '2 vCPU', '4 GB', '40 GB', 1, 120000, 120000, 'active', ?)`)
    .run(oid, hostId, pid, pid, now - 40 * DAY);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type,
      location, cpu, ram, disk, status, created_at, expires_at)
    VALUES (?, ?, ?, ?, 'hosting', 'game', 'Tokyo, JP', '2 vCPU', '4 GB', '40 GB', 'suspended', ?, ?)`)
    .run(randomUUID(), oid, hostId, pid, now - 40 * DAY, now - DAY);
  // One live order/service holds exactly one place.
  const oid2 = fillPlace(pid, 'Tokyo, JP');
  for (let i = 0; i < 1; i += 1) {
    db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type,
        location, cpu, ram, disk, status, created_at, expires_at)
      VALUES (?, ?, ?, ?, 'hosting', 'game', 'Tokyo, JP', '2 vCPU', '4 GB', '40 GB', 'active', ?, ?)`)
      .run(randomUUID(), oid2, hostId, pid, now, now + 20 * DAY);
  }
  const listed = rental.listSessionProducts().find((p) => p.id === pid);
  expect(listed?.location_remaining['Tokyo, JP']).toBe(1);
  const catalog = shop.listCatalogProducts(true).find((p) => p.id === pid);
  expect(catalog?.location_remaining?.['Tokyo, JP']).toBe(1);
});

test('H3 recipe-use rejects sold-out/invalid location before charging', async () => {
  seq += 1;
  const pid = `h45-recipe-${seq}`;
  product(pid, ['Singapore, SG', 'Tokyo, JP'], { 'Singapore, SG': 0, 'Tokyo, JP': 1 });
  const sha = createHash('sha256').update('luckperms-5.4.141').digest('hex');
  const view = recipes.publishRecipe({
    ownerAccountId: hostId,
    payload: {
      schema: 'mica-recipe/1', name: 'Hunt45 recipe', description: 'x',
      baseEggId: 'minecraft-paper', runtimeVersion: '26.3', tags: [],
      artifacts: [{
        kind: 'plugin', name: 'LuckPerms',
        source: { type: 'modrinth', projectId: 'luckperms', versionId: '5.4.141' },
        fileName: 'LuckPerms-5.4.141.jar', sha256: sha,
      }],
      configOverrides: {}, variables: { MINECRAFT_VERSION: '26.3' },
    },
  });
  const before = balance();
  await expect(recipes.useRecipe({
    recipeId: view.recipe.id, accountId: hostId, productId: pid, location: 'Singapore, SG',
  })).rejects.toThrow('location out of stock');
  await expect(recipes.useRecipe({
    recipeId: view.recipe.id, accountId: hostId, productId: pid, location: 'Nowhere',
  })).rejects.toThrow('invalid location');
  expect(balance()).toBe(before);
  const listed = recipes.listRecipeProducts('minecraft-paper').find((p) => p.id === pid);
  expect(listed?.location_remaining['Singapore, SG']).toBe(0);
});

test('H4 expired renewal and unreserved first payment credit the wallet instead of overselling', () => {
  seq += 1;
  const pid = `h45-renew-${seq}`;
  product(pid, ['Tokyo, JP'], { 'Tokyo, JP': 1 }, 'code');
  const now = Date.now();
  // Expired service A; its place was resold to live order B.
  const oidA = randomUUID(); const sidA = randomUUID();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type,
      location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, ?, 'hosting', 'code', 'Tokyo, JP', '2 vCPU', '4 GB', '40 GB', 1, 120000, 120000, 'active', ?)`)
    .run(oidA, hostId, pid, pid, now - 40 * DAY);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type,
      location, cpu, ram, disk, status, status_note, created_at, expires_at)
    VALUES (?, ?, ?, ?, 'hosting', 'code', 'Tokyo, JP', '2 vCPU', '4 GB', '40 GB', 'suspended', 'Tự động tạm ngưng do quá hạn gia hạn', ?, ?)`)
    .run(sidA, oidA, hostId, pid, now - 40 * DAY, now - 2 * DAY);
  fillPlace(pid, 'Tokyo, JP');
  const inv = shop.createManualRenewalInvoice(sidA, hostId, 1);
  const before = balance();
  shop.payInvoiceWithBalance(inv.id, hostId);
  expect(balance()).toBe(before); // debited, then credited back in full
  const svc = db.query<{ status: string; expires_at: number }, [string]>(
    'SELECT status, expires_at FROM services WHERE id = ?',
  ).get(sidA);
  expect(svc?.status).toBe('suspended');
  expect(svc?.expires_at).toBeLessThan(now);
});

test('H5 all-sold-out plans disable submit; stock errors have plain VI/EN copy', () => {
  const sr = read('src/components/SessionRental.astro');
  const er = read('src/components/EggRecipes.astro');
  const pub = read('src/pages/order/index.astro');
  const cust = read('src/components/CustomerWorkspace.astro');
  const shared = read('src/pages/api/sessions/_shared.ts');
  // Session create/bundle + recipe use: picker sync disables submit
  // when every location of the chosen product is sold out.
  expect(sr).toContain('data-sr-sold-out');
  expect(er).toContain('data-er-location');
  expect(er).toContain('location:');
  // Order pages: checkout/sticky cannot submit an all-sold-out plan.
  expect(pub).toContain('data-pub-sold-out');
  expect(cust).toContain('data-order-sold-out');
  // API maps the stock error instead of a generic 500.
  expect(shared).toContain('location out of stock');
  const vi = read('src/lib/locales/errors-vi.ts');
  const en = read('src/lib/locales/errors-en.ts');
  expect(vi).toContain("'location out of stock':");
  expect(en).toContain("'location out of stock':");
  expect(vi).toContain("'invalid location':");
  expect(en).toContain("'invalid location':");
});

test('H6 admin direct creation is not a stock/location override', () => {
  seq += 1;
  const pid = `h45-admin-${seq}`;
  product(pid, ['Tokyo, JP'], { 'Tokyo, JP': 0 });
  expect(() => shop.adminCreateDirectService({
    accountId: hostId, productId: pid, location: 'Tokyo, JP', termMonths: 1,
    billingMode: 'paid_free', provisionMode: 'pending',
  }, hostId)).toThrow('hết chỗ');
  expect(() => shop.adminCreateDirectService({
    accountId: hostId, productId: pid, location: 'Singapore, SG', termMonths: 1,
    billingMode: 'unpaid_invoice', provisionMode: 'pending',
  }, hostId)).toThrow('không mở bán tại');
});
