import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp13 (2026-12-27): renewal/expiry timeline check. FlameHost
// terms (crawl 1 day before) publish the full clock: invoice at
// T-7 days with email, reminder at T-36h, suspension at expiry,
// 7-day grace, termination + deletion at T+7. TopCloud (updated
// 43 days before, crawl 2 days) publishes invoice ~14 days ahead,
// reminders at 7/3/1/0 days, 3-day grace, deletion after 7 days
// suspended. HumbleServers (updated 86 days, crawl 10h): invoice
// 10 days ahead, deletion after 10 days suspended. Micahost ships
// the same machinery (invoice 7 days ahead by default + email,
// early renewal stacks, 24h suspend grace by default, 7-day
// renew/export window, then termination) but public copy said
// none of it beyond the 7-day export line in the terms — and
// nothing said Micahost never auto-charges wallet/bank, the
// opposite of auto-pay competitors. Copy-only fix, feature freeze.
describe('competitor-refresh13 renewal/expiry timeline is public and true', () => {
  test('logic behind the published timeline exists', () => {
    const shop = read('server/shop.ts');
    // Defaults: invoice 7 days ahead, suspend grace 24 hours.
    expect(shop).toContain('renewalLeadDays: Number.isInteger(lead) && lead >= 1 && lead <= 30 ? lead : 7,');
    expect(shop).toContain('suspendGraceHours: Number.isInteger(grace) && grace >= 0 && grace <= 720 ? grace : 24,');
    // Auto-invoice only when the customer has not switched it off,
    // and an email notice goes out with the invoice.
    expect(shop).toContain('COALESCE(pref.auto_renew, 1) = 1');
    expect(shop).toContain('Hóa đơn gia hạn dịch vụ của bạn đã được tạo.');
    // Early renewal stacks onto current expiry; expired renewal
    // starts at payment and restores an expiry suspension.
    expect(shop).toContain('const extensionStart = Math.max(existing.expires_at, now);');
    expect(shop).toContain('isExpirySuspensionNote(existing.status_note)');
    // Suspension email + 7-day renew/export window, then terminate.
    expect(shop).toContain('xuất bản chụp .micasnap trong mục Sao lưu của panel (nếu panel hỗ trợ)');
    expect(shop).toContain('export function terminateExpiredDownloadWindowServices(now = Date.now(), windowMs = 7 * 86_400_000)');
    // Quota-full expired renewal: wallet credit + waitlist.
    expect(shop).toContain('khách đã vào danh sách chờ');
  });

  test('VI copy: FAQ, service page and terms state the timeline', () => {
    const vi = read('src/lib/locales/vi.ts');
    expect(vi).toContain("q4: 'Gia hạn và hết hạn diễn ra thế nào?'");
    expect(vi).toContain('hóa đơn gia hạn được tự tạo trước ngày hết hạn (mặc định 7 ngày) và gửi email báo');
    expect(vi).toContain('Micahost không tự trừ ví hay ngân hàng');
    expect(vi).toContain('ân hạn mặc định 24 giờ');
    const customer = read('src/lib/locales/customer-vi.ts');
    expect(customer).toContain('không mất ngày đã trả');
    const legal = read('src/lib/locales/legal-vi.ts');
    expect(legal).toContain('Gia hạn gói tháng (game/code, không gồm buổi chơi và gói trả theo giờ chơi)');
    expect(legal).toContain('kỳ mới cộng dồn vào ngày hết hạn hiện tại nên không mất ngày đã trả');
    expect(legal).toContain('Khách hàng có mặc định 7 ngày kể từ ngày hết hạn để xuất file .micasnap');
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('[m.landing.faq.q4, m.landing.faq.a4],');
  });

  test('EN copy mirrors VI', () => {
    const en = read('src/lib/locales/en.ts');
    expect(en).toContain("q4: 'How do renewal and expiry work?'");
    expect(en).toContain('created automatically before the expiry date (7 days ahead by default) with an email notice');
    expect(en).toContain('Micahost never charges your wallet or bank automatically');
    expect(en).toContain('24-hour grace by default');
    const customer = read('src/lib/locales/customer-en.ts');
    expect(customer).toContain('no paid days lost');
    const legal = read('src/lib/locales/legal-en.ts');
    expect(legal).toContain('Monthly renewal (game/code; play sessions excluded, as are pay-by-play-hour plans)');
    expect(legal).toContain('the new term stacks onto the current expiry so no paid days are lost');
    expect(legal).toContain('The customer has 7 days from the expiry date by default to renew and restore it or export a .micasnap file');
  });
});
