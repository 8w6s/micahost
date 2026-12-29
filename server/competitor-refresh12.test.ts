import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp12 (2026-12-27): mid-term upgrade check. mchost.gg (updated
// 11 days before, crawl 14h), FlameHost (updated 11 days before,
// crawl <1h) and SpillHosting (updated 76 days before, crawl 14h)
// all publish the same plain terms: upgrade in the panel, pay only
// the prorated difference for the days left, world/files/address
// and expiry stay, new price from the next renewal, restart to use
// the new RAM. VinaHost (crawl 8h) publishes that plans can be
// upgraded, with changes tied to the billing cycle. Micahost
// already ships prorated monthly upgrades in the client area, but
// public copy only said "you can upgrade" (FAQ) and "RAM upgrades
// keep your world" (game page) — a buyer picking a small plan
// could not tell whether starting small locks them in or costs a
// full new month. Copy-only fix under feature freeze; downgrade
// stays honestly unpublished as unsupported because the upgrade
// list only offers higher-priced plans.
describe('competitor-refresh12 prorated upgrade terms are public and true', () => {
  test('logic behind the published terms exists', () => {
    const shop = read('server/shop.ts');
    // Only higher-priced plans of the same type and location.
    expect(shop).toContain('plan.panel_type === service.panel_type');
    expect(shop).toContain('plan.monthly_price > service.monthly_price');
    expect(shop).toContain('plan.locations.includes(service.location)');
    // Prorated on the term-discounted difference, rounded to 1k,
    // 1k minimum, by remaining days.
    expect(shop).toContain('const remainingDays = freeExpired ? 0 : Math.max(1, Math.ceil((service.expires_at - now) / 86_400_000));');
    expect(shop).toContain('const proratedAmount = Math.max(1_000, Math.round((Math.min(fullDiff, Math.max(0, discountedDiff)) * ratio) / 1_000) * 1_000);');
    // Hourly/session services are excluded from monthly upgrades.
    expect(shop).toContain('if (nonMonthlyBillingReason(db, serviceId, service.product_id)) return [];');
    // Expired/suspended or quota-full at payment: wallet credit,
    // not a silently lost upgrade payment.
    expect(shop).toContain('dịch vụ hết hạn/tạm ngưng trước khi thanh toán nâng cấp');
    expect(shop).toContain('Đã cộng ví do quota gói tháng đầy khi thanh toán (waitlist)');
  });

  test('VI copy: game page, FAQ and terms state the prorated terms', () => {
    const surfaces = read('src/lib/locales/surfaces-vi.ts');
    expect(surfaces).toContain('gói tháng nâng cấp giữa kỳ chỉ bù chênh lệch cho số ngày còn lại');
    expect(surfaces).toContain('kỳ gia hạn sau mới tính giá gói mới');
    const vi = read('src/lib/locales/vi.ts');
    expect(vi).toContain('chỉ bù chênh lệch cho số ngày còn lại (làm tròn nghìn, tối thiểu 1.000đ)');
    expect(vi).toContain('Hạ cấp giữa kỳ chưa hỗ trợ');
    const legal = read('src/lib/locales/legal-vi.ts');
    expect(legal).toContain('Nâng cấp gói tháng: dịch vụ tháng đang hoạt động và còn hạn nâng lên gói cao hơn cùng game/runtime và cùng khu vực');
    expect(legal).toContain('World, dữ liệu, địa chỉ server và ngày hết hạn giữ nguyên');
    expect(legal).toContain('Chỉ nâng lên, chưa hỗ trợ hạ cấp giữa kỳ');
    expect(legal).toContain('khoản đã trả được cộng vào ví Micahost thay vì áp nâng cấp');
  });

  test('EN copy mirrors VI', () => {
    const surfaces = read('src/lib/locales/surfaces-en.ts');
    expect(surfaces).toContain('a monthly plan upgraded mid-term only pays the difference for the days left');
    expect(surfaces).toContain('the new price starts at the next renewal');
    const en = read('src/lib/locales/en.ts');
    expect(en).toContain('you only pay the difference for the days left (rounded to the nearest 1,000 VND, minimum 1,000 VND)');
    expect(en).toContain('Mid-term downgrades are not supported yet');
    const legal = read('src/lib/locales/legal-en.ts');
    expect(legal).toContain('Monthly plan upgrades: an active monthly service still in term can move up to a bigger plan of the same game/runtime and location');
    expect(legal).toContain('Your world, data, server address and expiry date stay the same');
    expect(legal).toContain('Upgrades only — mid-term downgrades are not supported yet');
    expect(legal).toContain('credited to your Micahost wallet instead of applying the upgrade');
  });
});
