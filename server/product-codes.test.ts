import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'micahost-product-codes-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const { isProductCode } = await import('../src/lib/product-codes');

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

test('seed catalog: mọi sản phẩm có mã M*-xRRX duy nhất, đúng chữ dịch vụ', () => {
  const products = shop.listCatalogProducts(false);
  expect(products.length).toBeGreaterThan(50);
  const codes = products.map((p) => p.product_code);
  expect(codes.every((code) => isProductCode(code))).toBe(true);
  expect(new Set(codes).size).toBe(codes.length);
  for (const product of products) {
    const letter = product.panel_type === 'game' ? 'G'
      : product.panel_type === 'code' ? 'C'
        : product.panel_type === 'vps' || product.kind === 'vps' ? 'V' : 'H';
    expect(product.product_code?.startsWith(`M${letter}-`)).toBe(true);
  }
  // Nhóm 0 game là Minecraft, vùng mặc định 81 Singapore.
  const mg01 = products.find((p) => p.product_code === 'MG-0811');
  expect(mg01?.provision_config?.eggId).toContain('minecraft');
});

test('backfill lại không đổi mã đã cấp', () => {
  const before = shop.listCatalogProducts(false).map((p) => [p.id, p.product_code]);
  expect(shop.backfillProductCodes()).toBe(0);
  const after = shop.listCatalogProducts(false).map((p) => [p.id, p.product_code]);
  expect(after).toEqual(before);
});

test('mã cũ M*-xX được migrate sang M*-xRRX giữ nhóm + thứ tự', () => {
  const db = accounts.database();
  const target = shop.listCatalogProducts(false).find((p) => p.product_code === 'MG-0811')!;
  db.query('UPDATE catalog_products SET product_code = ? WHERE id = ?').run('MG-01', target.id);
  shop.backfillProductCodes();
  const migrated = shop.listCatalogProducts(false).find((p) => p.id === target.id);
  expect(migrated?.product_code).toBe('MG-0811');
});

test('sản phẩm admin tạo mới được cấp mã, sửa tên giữ nguyên mã', () => {
  const created = shop.saveCatalogProduct({
    kind: 'hosting', panelType: 'web', name: 'Gói kiểm tra mã',
    cpu: '1 vCPU', ram: '2 GB', disk: '20 GB', useCase: 'Kiểm tra cấp mã sản phẩm',
    price: 0, enabled: false, selectedLocations: [],
  });
  const first = shop.listCatalogProducts(false).find((p) => p.id === created.id);
  expect(isProductCode(first?.product_code)).toBe(true);
  expect(first?.product_code?.startsWith('MH-')).toBe(true);

  shop.saveCatalogProduct({
    id: created.id, kind: 'hosting', panelType: 'web', name: 'Gói kiểm tra mã (đổi tên)',
    cpu: '2 vCPU', ram: '4 GB', disk: '40 GB', useCase: 'Kiểm tra giữ nguyên mã khi sửa',
    price: 0, enabled: false, selectedLocations: [],
  });
  const renamed = shop.listCatalogProducts(false).find((p) => p.id === created.id);
  expect(renamed?.product_code).toBe(first?.product_code);
});

test('admin đổi vùng thì tái mã giữ nhóm + thứ tự, xóa gói chưa có đơn', () => {
  const created = shop.saveCatalogProduct({
    kind: 'hosting', panelType: 'code', name: 'Gói đổi vùng',
    cpu: '1 vCPU', ram: '1 GB', disk: '5 GB', useCase: 'Kiểm tra đổi vùng sản phẩm',
    price: 0, enabled: false, selectedLocations: [], region: '81',
  });
  const before = shop.listCatalogProducts(false).find((p) => p.id === created.id)!;
  expect(before.product_code).toMatch(/^MC-[0-9]81[0-9]$/);

  shop.saveCatalogProduct({
    id: created.id, kind: 'hosting', panelType: 'code', name: 'Gói đổi vùng',
    cpu: '1 vCPU', ram: '1 GB', disk: '5 GB', useCase: 'Kiểm tra đổi vùng sản phẩm',
    price: 0, enabled: false, selectedLocations: [], region: '82',
  });
  const moved = shop.listCatalogProducts(false).find((p) => p.id === created.id)!;
  expect(moved.product_code).toBe(before.product_code!.replace('81', '82'));

  shop.deleteCatalogProduct(created.id);
  expect(shop.listCatalogProducts(false).some((p) => p.id === created.id)).toBe(false);
  expect(() => shop.deleteCatalogProduct(created.id)).toThrow('product not found');
});
