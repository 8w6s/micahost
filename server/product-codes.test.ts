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

test('seed catalog: mọi sản phẩm có mã M*-xX duy nhất, đúng chữ dịch vụ', () => {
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
  // Nhóm 0 game là Minecraft: MG-00 và MG-01 đều thuộc họ Minecraft.
  const mg01 = products.find((p) => p.product_code === 'MG-01');
  expect(mg01?.provision_config?.eggId).toContain('minecraft');
});

test('backfill lại không đổi mã đã cấp', () => {
  const before = shop.listCatalogProducts(false).map((p) => [p.id, p.product_code]);
  expect(shop.backfillProductCodes()).toBe(0);
  const after = shop.listCatalogProducts(false).map((p) => [p.id, p.product_code]);
  expect(after).toEqual(before);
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
