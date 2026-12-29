import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import {
  decodeId,
  decodeProductCode,
  describeProductCode,
  encodeId,
  encodeProductCode,
  formatProductCode,
  isLegacyProductCode,
  isProductCode,
  nextProductCode,
  parseProductCode,
  productGroup,
  productRegion,
  productServiceLetter,
  validateId,
  validateProductCode,
} from './id';

describe('product codes M*-xRRX', () => {
  test('format/parse round-trip, ví dụ MC-0811', () => {
    // MC-0811: code/bot, nhóm 0, vùng 81 (8 châu Á, 1 Singapore), thứ tự 1.
    expect(formatProductCode({ service: 'C', group: 0, region: '81', order: 1 })).toBe('MC-0811');
    expect(parseProductCode('MC-0811')).toEqual({ service: 'C', group: 0, region: '81', order: 1 });
    expect(parseProductCode('mg-1812')).toEqual({ service: 'G', group: 1, region: '81', order: 2 });
    expect(isProductCode('MH-0810')).toBe(true);
    expect(isProductCode('MV-4419')).toBe(true);
    expect(isProductCode('MG-01')).toBe(false); // định dạng cũ, chỉ để migrate
    expect(isProductCode('MG-0991')).toBe(false); // vùng 99 không có trong bảng
    expect(isProductCode('XX-0811')).toBe(false);
    expect(isProductCode(null)).toBe(false);
    expect(() => formatProductCode({ service: 'G', group: 10, region: '81', order: 0 })).toThrow();
    expect(() => formatProductCode({ service: 'G', group: 0, region: '99', order: 0 })).toThrow();
  });

  test('mã cũ M*-xX parse được để migrate với vùng mặc định', () => {
    expect(isLegacyProductCode('MG-01')).toBe(true);
    expect(isLegacyProductCode('MG-0811')).toBe(false);
    expect(parseProductCode('MG-01')).toEqual({ service: 'G', group: 0, region: '81', order: 1 });
  });

  test('bảng vùng phân cấp: khu vực + thành phố', () => {
    expect(productRegion(['Singapore, SG'])).toBe('81');
    expect(productRegion(['Tokyo, JP'])).toBe('82');
    expect(productRegion(['Hà Nội, VN'])).toBe('83');
    expect(productRegion(['Los Angeles, US'])).toBe('11');
    expect(productRegion(['Frankfurt, DE'])).toBe('41');
    expect(productRegion([])).toBe('81'); // mặc định Singapore
    expect(productRegion(['Nơi chưa khai báo'])).toBe('81');
    expect(productRegion(['Tokyo, JP', 'Singapore, SG'])).toBe('82'); // location đầu tiên thắng
  });

  test('chữ dịch vụ theo panel_type/kind', () => {
    expect(productServiceLetter({ panelType: 'game' })).toBe('G');
    expect(productServiceLetter({ panelType: 'code' })).toBe('C');
    expect(productServiceLetter({ panelType: 'web', kind: 'hosting' })).toBe('H');
    expect(productServiceLetter({ panelType: 'vps', kind: 'vps' })).toBe('V');
    expect(productServiceLetter({ panelType: 'web', kind: 'vps' })).toBe('V');
  });

  test('nhóm game theo họ egg, nhóm code theo tier', () => {
    expect(productGroup({ panelType: 'game', eggId: 'minecraft-paper' })).toBe(0);
    expect(productGroup({ panelType: 'game', eggId: 'rust' })).toBe(1);
    expect(productGroup({ panelType: 'game', eggId: 'egg-chua-khai-bao' })).toBe(9);
    expect(productGroup({ panelType: 'code', codeTier: 'free' })).toBe(0);
    expect(productGroup({ panelType: 'code', codeTier: 'pro' })).toBe(4);
    expect(productGroup({ panelType: 'web', kind: 'hosting' })).toBe(0);
  });

  test('cấp mã trống đầu tiên trong nhóm + vùng, không trùng', () => {
    const input = { panelType: 'game', eggId: 'minecraft-paper' };
    expect(nextProductCode([], input)).toBe('MG-0810');
    expect(nextProductCode(['MG-0810'], input)).toBe('MG-0811');
    expect(nextProductCode(['MG-0810', 'MG-0812', 'MC-0810'], input)).toBe('MG-0811');
    // Mã cũ MG-00 chiếm chỗ MG-0810 khi migrate.
    expect(nextProductCode(['MG-00'], input)).toBe('MG-0811');
    // Vùng khác nhau cấp độc lập.
    expect(nextProductCode(['MG-0810'], { ...input, locations: ['Tokyo, JP'] })).toBe('MG-0820');
  });

  test('nhóm đầy thì tràn sang nhóm trống tiếp theo cùng dịch vụ + vùng', () => {
    const full = Array.from({ length: 10 }, (_, order) => `MG-081${order}`);
    expect(nextProductCode(full, { panelType: 'game', eggId: 'minecraft-paper' })).toBe('MG-1810');
  });

  test('hết 100 mã của dịch vụ tại vùng thì báo lỗi rõ', () => {
    const all = Array.from({ length: 100 }, (_, i) => `MG-${Math.floor(i / 10)}81${i % 10}`);
    expect(() => nextProductCode(all, { panelType: 'game', eggId: 'rust' })).toThrow(/exhausted/);
  });

  test('nhãn đọc nhanh cho nhân viên', () => {
    expect(describeProductCode('MC-0811')).toBe('MC-0811 · Code / Bot · nhóm 0 · Singapore (châu Á 81) · thứ tự 1');
    expect(describeProductCode('MG-3824', 'en')).toBe('MG-3824 · Game server · group 3 · Tokyo (Asia 82) · #4');
    expect(describeProductCode('khong-phai-ma')).toBeNull();
  });
});

describe('id.ts encode/decode/validate', () => {
  test('encode/decode round-trip mọi dịch vụ và vùng trong bảng', () => {
    for (const service of ['G', 'C', 'H', 'V'] as const) {
      for (const region of ['81', '82', '83', '11', '41']) {
        const code = encodeProductCode({ service, group: 2, region, order: 7 });
        expect(code).toBe(`M${service}-2${region}7`);
        expect(decodeProductCode(code)).toEqual({ service, group: 2, region, order: 7 });
        expect(encodeId({ service, group: 2, region, order: 7 })).toBe(code);
        expect(decodeId(code)?.region).toBe(region);
      }
    }
  });

  test('validate phân biệt mã hợp lệ, mã cũ và mã sai', () => {
    expect(validateProductCode('MC-0811')).toEqual({
      valid: true,
      parts: { service: 'C', group: 0, region: '81', order: 1 },
      legacy: false,
      normalized: 'MC-0811',
      error: null,
    });
    const legacy = validateProductCode('MG-01');
    expect(legacy.valid).toBe(false);
    expect(legacy.legacy).toBe(true);
    expect(legacy.normalized).toBe('MG-0811');
    expect(validateId('MG-0991').valid).toBe(false);
    expect(validateId('').error).toContain('empty');
    expect(validateId(null).parts).toBeNull();
  });
});
