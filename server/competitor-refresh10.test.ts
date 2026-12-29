import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp10 (2026-12-27): payment + activation check. Pixalab's guides
// (updated 4-11 days before, crawl 4h-1d) publish setup in about
// one to two minutes after wallet payment; VinaHost (crawl 1d)
// publishes activation in 15-30 minutes during working hours and
// warns the bank-transfer note must be exact for automatic
// confirmation; OVS (updated 1d, crawl 3h) publishes automatic
// creation usually within about a minute. Micahost already handles
// the money mistakes a first-time VietQR buyer fears — underpayment
// accumulates, overpayment excess and money for paid/cancelled
// invoices credit the wallet, wrong-note transfers land in the
// admin reconciliation queue — but no public copy said so; the
// payment strip only said "scan with the right note, matched
// automatically". Copy-only fix under feature freeze; no activation
// minute is promised because provisioning time is not yet measured
// on a real node.
describe('competitor-refresh10 payment recovery paths are public and true', () => {
  test('logic behind the published paths exists', () => {
    const shop = read('server/shop.ts');
    // Underpayment accumulates as partial ledger entries.
    expect(shop).toContain("recordLedger('partial')");
    expect(shop).toContain("reason: 'underpaid'");
    // Overpayment excess and paid/cancelled-invoice money go to wallet.
    expect(shop).toContain('const overpaidAmount = receivedTotal - invoice.amount;');
    expect(shop).toContain("recordLedger('credited_wallet')");
    const payments = read('server/payments.ts');
    // Wrong/empty note: durable admin reconciliation hold, not dropped.
    expect(payments).toContain('recordPaymentReconciliationHold');
    expect(payments).toContain("holdUnmatched('empty_content')");
    expect(payments).toContain("'invoice_not_found'");
  });

  test('VI copy: landing, services and terms state the recovery paths', () => {
    const vi = read('src/lib/locales/vi.ts');
    expect(vi).toContain('Chuyển thiếu được cộng dồn chờ trả bù, chuyển thừa phần dư vào ví');
    expect(vi).toContain('sai nội dung thì mở ticket ghi mã giao dịch, số tiền và thời gian chuyển để đối soát tay');
    expect(vi).toContain('khoản chuyển chưa khớp được ghi vào hàng đối soát');
    const legal = read('src/lib/locales/legal-vi.ts');
    expect(legal).toContain('khoản đã nhận được cộng dồn cho hóa đơn');
    expect(legal).toContain('được cộng vào ví Micahost');
    expect(legal).toContain('hàng đối soát của Micahost thay vì mất im lặng');
    expect(legal).toContain('/customer/support/new/');
  });

  test('EN copy mirrors VI', () => {
    const en = read('src/lib/locales/en.ts');
    expect(en).toContain('Underpayments accumulate toward the invoice');
    expect(en).toContain('overpayment excess goes to your wallet');
    expect(en).toContain('unmatched transfers are recorded in the reconciliation queue');
    const legal = read('src/lib/locales/legal-en.ts');
    expect(legal).toContain('the amount received accumulates toward the invoice');
    expect(legal).toContain('is credited to your Micahost wallet');
    expect(legal).toContain('reconciliation queue instead of vanishing silently');
  });
});
