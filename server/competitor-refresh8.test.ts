import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_PRICING_CONFIG } from './pricing';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp8 (2026-12-27): trial/refund on-ramp check. Pixalab homepage
// (crawl <1 min before reading) gives new accounts a 15.000 VND gift
// credit and 0 VND powered-off hourly billing; Craftopia's forum post
// (05/12, crawl 4h before) advertises a free 24h trial; LumineCloud
// blog (19 days old) pushes PAYG from 50k + 72h refund to wallet/bank.
// Micahost's equivalent is first session 4.000 VND (wallet top-up min
// 10.000) + first-order 72h wallet refund — but the refund policy
// contradicted itself (section 1: no questions; section 2: no refund
// for changing your mind, unqualified) and never said how to claim,
// when the clock runs, or that the service stops. Copy-only fix.
describe('competitor-refresh8 refund policy is consistent and claimable', () => {
  test('first-session promo figures behind the trial comparison', () => {
    expect(DEFAULT_PRICING_CONFIG.promo.firstSessionVnd).toBe(4_000);
    expect(DEFAULT_PRICING_CONFIG.promo.firstSessionEnabled).toBe(true);
  });

  test('VI policy: no contradiction, ticket steps, clock, service stop', () => {
    const vi = read('src/lib/locales/legal-vi.ts');
    expect(vi).toContain('Ngoài các trường hợp ở mục 1 và mục 5 Điều khoản');
    expect(vi).toContain('/customer/support/new/');
    expect(vi).toContain('ghi số hóa đơn');
    expect(vi).toContain('ticket gửi trong mốc này vẫn được tính');
    expect(vi).toContain('dịch vụ của đơn được hoàn sẽ dừng');
    expect(vi).toContain('Số dư ví đã nạp không rút lại thành tiền mặt');
  });

  test('EN policy mirrors VI; surfaces copy names the ticket step', () => {
    const en = read('src/lib/locales/legal-en.ts');
    expect(en).toContain('Outside section 1 and section 5 of the Terms');
    expect(en).toContain('/customer/support/new/');
    expect(en).toContain('a ticket sent inside the window counts');
    expect(en).toContain('the refunded order service stops');
    expect(read('src/lib/locales/surfaces-vi.ts')).toContain('mở ticket kèm số hóa đơn');
    expect(read('src/lib/locales/surfaces-en.ts')).toContain('open a ticket with the invoice number');
  });
});
