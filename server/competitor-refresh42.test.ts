import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

// Comp42 (2026-12-28): payment dispute / chargeback.
// Absence verified first: FAQ q1-q32 + legal + public copy had no
// chargeback/dispute wording at all (only test comments naming it as
// a remaining candidate); age/minor likewise absent and needs a
// policy decision, scheduled-backup choice is answered in a18
// (auto 24h, keep 3, no customer schedule). Chargeback truth is
// publishable from code alone without inventing a policy.
// Competitors (public, crawl dates from search index): Shockbyte
// Terms (crawl 1h) — any chargeback/dispute = immediate account
// suspension, contact support first; BisectHosting ToS effective
// 2026-08-11 (crawl <1h) — dispute without contacting support is a
// Terms violation, baseless chargeback may suspend/terminate, fees
// and evidence to the processor; ApexNode refund policy (crawl 7h)
// — chargeback without contact may terminate + ban; CloudNest VN
// Terms s14.6 (crawl 23h) — illegitimate chargeback/fraudulent
// payment may suspend/terminate all services + account, customer
// liable for costs; eHost/VinaHost VN refund policies (crawl
// 18h/9h) publish refund windows/timelines, no chargeback clause.
// Micahost truth: rails are VietQR/SePay bank transfer, scratch
// card, wallet, plus PayPal/crypto only when configured. PayPal
// webhook (server/payments.ts processPaypalWebhook) handles only
// PAYMENT.CAPTURE.COMPLETED; every other event type (dispute,
// reversal) is returned ignored. No code auto-locks an account,
// stops a service, claws back wallet balance, or charges a dispute
// fee on a dispute. Existing refund route: legal refund page
// (72h first order to wallet, 7d Micahost fault to wallet/bank,
// ticket with invoice number). Formal chargeback policy
// (suspension/fee/clawback/evidence) stays a user decision in the
// feature-freeze backlog.
describe('comp42 chargeback/dispute truth anchored to code', () => {
  test('payment code records disputes for manual review, no auto consequence', () => {
    const payments = read('server/payments.ts');
    expect(payments).toContain(
      "if (event.event_type !== 'PAYMENT.CAPTURE.COMPLETED')",
    );
    expect(payments).toContain("ignored: event.event_type ?? 'unhandled_event'");
    // Hunt75: dispute/refund/reversal events land in the admin
    // reconciliation queue. Still no auto-suspend/clawback/fee
    // machinery: if a future change adds any, this test must be
    // updated together with the published FAQ wording.
    expect(payments).toContain("'CUSTOMER.DISPUTE.CREATED': 'paypal_dispute_created'");
    expect(payments).toContain("'PAYMENT.CAPTURE.REVERSED': 'paypal_capture_reversed'");
    expect(payments).toContain('recordPaypalMoneyOutHold');
    const legalVi = read('src/lib/locales/legal-vi.ts');
    expect(legalVi).toContain('Đơn đầu tiên: yêu cầu trong vòng 72 giờ');
    expect(legalVi).toContain('4. Tranh chấp qua ngân hàng hoặc PayPal (chargeback)');
    expect(legalVi).toContain('chưa có chính sách chargeback riêng');
    expect(legalVi).toContain('"/faq/#faq-q33"');
    const legalEn = read('src/lib/locales/legal-en.ts');
    expect(legalEn).toContain('4. Bank or PayPal disputes (chargebacks)');
    expect(legalEn).toContain('does not have a separate chargeback policy yet');
    expect(legalEn).toContain('"/faq/#faq-q33"');
  });

  test('FAQ q33 publishes the truth VI+EN with chip and count', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('Mở tranh chấp thanh toán (chargeback) qua ngân hàng hoặc PayPal thì sao?');
    expect(vi).toContain('chưa có chính sách chargeback/tranh chấp thanh toán riêng');
    expect(vi).toContain('chưa tự khóa tài khoản, tự dừng dịch vụ hay tự trừ số dư ví');
    expect(vi).toContain('không có nút chargeback và Micahost không tự đảo ngược');
    expect(vi).toContain('sự kiện tranh chấp, hoàn tiền hay đảo tiền từ PayPal được ghi vào hàng đối soát để admin xem thủ công');
    expect(vi).toContain('link đã điền sẵn thẻ [Tranh chấp] ở tiêu đề');
    expect(vi).toContain('department=Billing&subject=%5BTranh%20ch%E1%BA%A5p%5D%20');
    expect(en).toContain('What happens if I open a payment dispute (chargeback) with my bank or PayPal?');
    expect(en).toContain('does not have a separate chargeback/payment-dispute policy yet');
    expect(en).toContain('does not currently lock your account, stop your service, or deduct wallet balance automatically');
    expect(en).toContain('there is no chargeback button in Micahost');
    expect(en).toContain('PayPal dispute, refund, or reversal events are recorded in the admin reconciliation queue for manual review');
    expect(en).toContain('pre-fills the [Dispute] subject tag');
    expect(en).toContain('department=Billing&subject=%5BDispute%5D%20');
    expect(vi).toContain('chỉ lọc 35 câu hiện có');
    expect(en).toContain('only filters these 35 questions');
    expect(vi).toContain("faqTopicDispute: 'Tranh chấp thanh toán'");
    expect(en).toContain("faqTopicDispute: 'Payment disputes'");
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('[m.landing.faq.q33, m.landing.faq.a33]');
    expect(index).toContain('href="#faq-q33"');
  });
});
