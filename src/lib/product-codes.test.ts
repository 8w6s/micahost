import { describe, expect, test } from 'bun:test';
import {
  describeProductCode,
  formatProductCode,
  isProductCode,
  nextProductCode,
  parseProductCode,
  productGroup,
  productServiceLetter,
} from './product-codes';

describe('product codes M*-xX', () => {
  test('format/parse round-trip, ví dụ MG-01', () => {
    expect(formatProductCode({ service: 'G', group: 0, order: 1 })).toBe('MG-01');
    expect(parseProductCode('MG-01')).toEqual({ service: 'G', group: 0, order: 1 });
    expect(parseProductCode('mc-34')).toEqual({ service: 'C', group: 3, order: 4 });
    expect(isProductCode('MH-00')).toBe(true);
    expect(isProductCode('MV-99')).toBe(true);
    expect(isProductCode('MG-1')).toBe(false);
    expect(isProductCode('XX-01')).toBe(false);
    expect(isProductCode(null)).toBe(false);
    expect(() => formatProductCode({ service: 'G', group: 10, order: 0 })).toThrow();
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

  test('cấp mã trống đầu tiên trong nhóm, không trùng', () => {
    const input = { panelType: 'game', eggId: 'minecraft-paper' };
    expect(nextProductCode([], input)).toBe('MG-00');
    expect(nextProductCode(['MG-00'], input)).toBe('MG-01');
    expect(nextProductCode(['MG-00', 'MG-02', 'MC-00'], input)).toBe('MG-01');
  });

  test('nhóm đầy thì tràn sang nhóm trống tiếp theo cùng dịch vụ', () => {
    const full = Array.from({ length: 10 }, (_, order) => `MG-0${order}`);
    expect(nextProductCode(full, { panelType: 'game', eggId: 'minecraft-paper' })).toBe('MG-10');
  });

  test('hết 100 mã của dịch vụ thì báo lỗi rõ', () => {
    const all = Array.from({ length: 100 }, (_, i) => `MG-${Math.floor(i / 10)}${i % 10}`);
    expect(() => nextProductCode(all, { panelType: 'game', eggId: 'rust' })).toThrow(/exhausted/);
  });

  test('nhãn đọc nhanh cho nhân viên', () => {
    expect(describeProductCode('MG-01')).toBe('MG-01 · Server game · nhóm 0 · thứ tự 1');
    expect(describeProductCode('MC-34', 'en')).toBe('MC-34 · Code / Bot · group 3 · #4');
    expect(describeProductCode('khong-phai-ma')).toBeNull();
  });
});
