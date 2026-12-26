import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'micahost-custom-order-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const db = accounts.database();

let customerId = 0;
const location = shop.listLocations()[0];

beforeAll(() => {
  customerId = Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES ('custom@example.test', 'test', 'customer', 0)",
  ).run().lastInsertRowid);
  // Custom sliders default off (feature freeze); enable explicitly.
  shop.saveCustomPlanPricing('game', { enabled: true });
  shop.saveCustomPlanPricing('hosting', { enabled: true });
  shop.saveCustomPlanPricing('vps', { enabled: true });
  shop.savePaymentSettings({
    bank_name: 'Example Bank', bank_bin: '', account_number: '12345678',
    account_name: 'Example Account', note: '',
  });
});

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

function catalogRow(id: string) {
  return db.query<{ provision_config: string | null; monthly_price: number }, [string]>(
    'SELECT provision_config, monthly_price FROM catalog_products WHERE id = ?',
  ).get(id);
}

test('custom game order is blocked before catalog mutation when no image is configured', () => {
  expect(() => shop.createCustomOrder(customerId, 'game', 2, 4, 30, location, 1))
    .toThrow('game provisioning unavailable');
  expect(catalogRow('custom-game-2c-4g-30d')).toBeNull();
});

test('custom game order inherits the configured game plan image and succeeds', () => {
  shop.saveCatalogProduct({
    id: 'mc-basic', kind: 'hosting', panelType: 'game', name: 'Minecraft Basic',
    cpu: '1 vCPU', ram: '2 GB', disk: '15 GB', useCase: 'Minecraft server',
    price: 49_000, enabled: true, selectedLocations: [location],
    provisionConfig: {
      dockerImage: 'itzg/minecraft-server@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', startup: 'java -jar server.jar nogui', port: 25565,
    },
  });
  const order = shop.createCustomOrder(customerId, 'game', 2, 4, 30, location, 1);
  expect(order.created).toBe(true);
  expect(order.amount).toBeGreaterThan(0);
  const row = catalogRow('custom-game-2c-4g-30d');
  expect(JSON.parse(row!.provision_config!).dockerImage).toBe('itzg/minecraft-server@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  // Generated custom products stay out of the public catalog.
  expect(shop.listCatalogProducts(true).some((item) => item.id.startsWith('custom-'))).toBe(false);
});

test('failed custom checkout rolls the catalog product back', () => {
  expect(() => shop.createCustomOrder(
    customerId, 'game', 4, 8, 45, location, 1, '', '', 'NOPE-COUPON',
  )).toThrow(/coupon/);
  expect(catalogRow('custom-game-4c-8g-45d')).toBeNull();
});

test('custom web order gets a runtime image; custom VPS inherits the template', () => {
  const web = shop.createCustomOrder(
    customerId, 'hosting', 1, 2, 20, location, 1, '', '', '', 'Python 3.12',
  );
  expect(web.created).toBe(true);
  expect(JSON.parse(catalogRow('custom-hosting-1c-2g-20d')!.provision_config!).dockerImage)
    .toBe('python:3.12-alpine');

  shop.saveCatalogProduct({
    id: 'vps-basic', kind: 'vps', panelType: 'vps', name: 'VPS Basic',
    cpu: '1 vCPU', ram: '2 GB', disk: '20 GB', useCase: 'Cloud VPS',
    price: 99_000, enabled: true, selectedLocations: [location],
    provisionConfig: { pveNode: 'pve1', templateVmid: 9000, storage: 'local-lvm' },
  });
  const vps = shop.createCustomOrder(customerId, 'vps', 2, 4, 40, location, 1);
  expect(vps.created).toBe(true);
  const cfg = JSON.parse(catalogRow('custom-vps-2c-4g-40d')!.provision_config!);
  expect(cfg.templateVmid).toBe(9000);
  expect(cfg.pveNode).toBe('pve1');
});
