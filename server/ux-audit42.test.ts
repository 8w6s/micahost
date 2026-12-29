import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDisputeTicketSubject } from './support-notifications';
import { en } from '../src/lib/locales/en';
import { vi } from '../src/lib/locales/vi';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// UX42 (2026-12-28): mobile comprehension of payment dispute /
// chargeback, after comp42 (FAQ q33 + refund section 4 truth: no
// formal chargeback policy, no auto-lock/clawback, Billing ticket
// [Tranh chấp]/[Dispute] with case ID) and hunt75 (PayPal dispute/
// refund/reversal, NOWPayments refunded/partial and contradictory
// card callbacks queue for admin reconciliation; admin refund is
// blocked while a dispute hold is pending).
// Friction measured in Chrome at 390/320px before the fix: FAQ a33
// opened with the negative policy statement, buried the primary
// action (ticket before disputing, what to send, 72h refund route)
// at paragraph 13 of 18, longest paragraph 379 chars VI / 432 EN
// (222px at 390px VI, 301px at 320px EN), answer 2071px tall; the
// prefill link rendered with the generic "trang tạo ticket" label
// and /refund/ as a raw path, inline links 38px tall; refund
// section 4 was one 681-char paragraph (508px at 390px); the
// [Tranh chấp] form showed the 6 unrelated Technical prefill links
// (527px group at 320px) with generic placeholders and no guide,
// and the thread had no hint — unlike security (ux35),
// accessibility (ux36), data (ux38), performance (ux39), clone
// (ux40) and domain (ux41). Admin dispute queue already fit:
// 44px buttons, no horizontal overflow at 390/320px, clear VI
// label — left unchanged.
// Truth unchanged: no invented policy, fee, processing time,
// auto-lock or clawback; bank/PayPal decides the case.
describe('ux42 chargeback/dispute comprehension', () => {
  test('dispute subject detection follows the published tag, not bare mentions', () => {
    expect(isDisputeTicketSubject('[Tranh chấp] Hóa đơn MICA-1 — đã mở case PayPal')).toBe(true);
    expect(isDisputeTicketSubject('[Dispute] Invoice MICA-1 — PayPal case opened')).toBe(true);
    expect(isDisputeTicketSubject('[Chargeback] Giao dịch lạ')).toBe(true);
    expect(isDisputeTicketSubject('Tranh chấp thanh toán qua PayPal')).toBe(true);
    expect(isDisputeTicketSubject('Payment dispute for invoice MICA-1')).toBe(true);
    expect(isDisputeTicketSubject('Chargeback qua ngân hàng')).toBe(true);
    // A bare generic opener or a mid-subject mention is a normal
    // support subject; it must not hijack the form guide.
    expect(isDisputeTicketSubject('Tranh chấp với người chơi khác trong server')).toBe(false);
    expect(isDisputeTicketSubject('Dispute with another player about griefing')).toBe(false);
    expect(isDisputeTicketSubject('Muốn mở tranh chấp với ngân hàng')).toBe(false);
    expect(isDisputeTicketSubject('Server bị lag khi đông người')).toBe(false);
    expect(isDisputeTicketSubject('[Tên miền] shop.ten-mien-cua-ban.vn')).toBe(false);
  });

  test('FAQ a33 leads with definition + primary action, short paragraphs VI+EN', () => {
    for (const a33 of [vi.landing.faq.a33, en.landing.faq.a33]) {
      const paras = a33.split(/\n\n+/);
      expect(paras.length).toBeGreaterThanOrEqual(20);
      for (const para of paras) expect(para.length).toBeLessThanOrEqual(300);
      // The ticket action sits in the first screenful, not buried
      // after the per-method detail.
      const actionAt = paras.findIndex((p) => p.includes('department=Billing'));
      expect(actionAt).toBeGreaterThanOrEqual(0);
      expect(actionAt).toBeLessThanOrEqual(2);
    }
    expect(vi.landing.faq.a33).toContain('Tranh chấp thanh toán (chargeback) là khi bạn nhờ ngân hàng hoặc PayPal xem lại một giao dịch');
    expect(vi.landing.faq.a33).toContain('Trước khi mở tranh chấp, hãy gửi ticket phòng Thanh toán');
    expect(vi.landing.faq.a33).toContain('số hóa đơn, số tiền, ngày thanh toán, kênh thanh toán và lý do bạn cho là sai');
    expect(vi.landing.faq.a33).toContain('đơn đầu trong 72 giờ hoàn về ví');
    expect(vi.landing.faq.a33).toContain('bạn không phải chờ ngân hàng/PayPal quyết định case');
    expect(vi.landing.faq.a33).toContain('kèm mã case, ngày mở và hạn phản hồi');
    expect(en.landing.faq.a33).toContain('A payment dispute (chargeback) is when you ask your bank or PayPal to review a transaction');
    expect(en.landing.faq.a33).toContain('Before opening a dispute, send a Billing ticket');
    expect(en.landing.faq.a33).toContain('the invoice number, amount, payment date, payment method, and why you believe it is wrong');
    expect(en.landing.faq.a33).toContain('first order within 72 hours refunded to the wallet');
    expect(en.landing.faq.a33).toContain('you do not wait for the bank/PayPal to decide the case');
    expect(en.landing.faq.a33).toContain('adding the case ID, the date opened, and any response deadline');
    // Truth anchors survive the restructure (comp42/hunt75): still no
    // policy, fee, time, auto-lock or clawback invented.
    expect(vi.landing.faq.a33).toContain('chưa có chính sách chargeback/tranh chấp thanh toán riêng');
    expect(vi.landing.faq.a33).toContain('chưa tự khóa tài khoản, tự dừng dịch vụ hay tự trừ số dư ví');
    expect(vi.landing.faq.a33).toContain('sự kiện tranh chấp, hoàn tiền hay đảo tiền từ PayPal được ghi vào hàng đối soát để admin xem thủ công');
    expect(en.landing.faq.a33).toContain('does not have a separate chargeback/payment-dispute policy yet');
    expect(en.landing.faq.a33).toContain('does not currently lock your account, stop your service, or deduct wallet balance automatically');
    expect(en.landing.faq.a33).toContain('PayPal dispute, refund, or reversal events are recorded in the admin reconciliation queue for manual review');
  });

  test('refund section 4 and contact read as short blocks with a labelled prefill link', () => {
    const legalVi = read('src/lib/locales/legal-vi.ts');
    const legalEn = read('src/lib/locales/legal-en.ts');
    // The prefill link carries its own label keyed by the full href,
    // and /refund/ no longer renders as a raw path in the FAQ.
    expect(legalVi).toContain('"/customer/support/new/?department=Billing&subject=%5BTranh%20ch%E1%BA%A5p%5D%20": "trang tạo ticket [Tranh chấp]"');
    expect(legalVi).toContain('"/refund/": "trang hoàn tiền"');
    expect(legalEn).toContain('"/customer/support/new/?department=Billing&subject=%5BDispute%5D%20": "the [Dispute] ticket form"');
    expect(legalEn).toContain('"/refund/": "the refund page"');
    // Section 4: definition + action first, what-to-send as bullets.
    expect(legalVi).toContain('Tranh chấp (chargeback) là khi bạn nhờ ngân hàng hoặc PayPal xem lại một giao dịch và lấy tiền về. Trước khi mở tranh chấp');
    expect(legalVi).toContain('Ghi trong ticket: số hóa đơn, số tiền, ngày thanh toán, kênh thanh toán và lý do bạn cho là sai.');
    expect(legalVi).toContain('chưa có chính sách chargeback riêng');
    expect(legalEn).toContain('A dispute (chargeback) is when you ask your bank or PayPal to review a transaction and take the money back. Before opening one');
    expect(legalEn).toContain('Include in the ticket: the invoice number, amount, payment date, payment method, and why you believe it is wrong.');
    // Contact page names the dispute path next to the other tagged
    // formats instead of leaving it only in FAQ/refund.
    expect(legalVi).toContain('Tranh chấp thanh toán (chargeback): trước khi mở tranh chấp qua ngân hàng hoặc PayPal');
    expect(legalEn).toContain('Payment disputes (chargebacks): before opening a dispute with your bank or PayPal');
  });

  test('[Dispute] ticket guide is wired like the other tagged formats, Billing department', () => {
    const customer = read('src/components/CustomerWorkspace.astro');
    expect(customer).toContain('data-ticket-dispute-guide');
    expect(customer).toContain('c.support.disputeGuideTitle');
    expect(customer).toContain('c.support.disputePrefillLink');
    expect(customer).toContain('c.support.disputeSubjectPlaceholder');
    expect(customer).toContain('c.support.disputeBodyPlaceholder');
    expect(customer).toContain("department=Billing&subject=${encodeURIComponent(lang === 'en' ? '[Dispute] ' : '[Tranh chấp] ')}");
    const thread = read('src/components/TicketThread.astro');
    expect(thread).toContain('data-ticket-dispute-reply-hint');
    expect(thread).toContain('t.disputeReplyHint');
    expect(thread).toContain("department=Billing&subject=${encodeURIComponent(lang === 'en' ? '[Dispute] ' : '[Tranh chấp] ')}");
    const viCust = read('src/lib/locales/customer-vi.ts');
    const enCust = read('src/lib/locales/customer-en.ts');
    expect(viCust).toContain('chưa tự khóa tài khoản, dừng dịch vụ hay trừ số dư ví chỉ vì có tranh chấp');
    expect(viCust).toContain('chưa cam kết thời gian xử lý hay kết quả case');
    expect(viCust).toContain('Đừng dán mật khẩu, mã OTP, mã PIN thẻ cào hay số thẻ đầy đủ');
    expect(enCust).toContain('does not lock accounts, stop services, or deduct wallet balance automatically just because a dispute exists');
    expect(enCust).toContain('does not promise a processing time or case outcome');
    expect(enCust).toContain('Do not paste passwords, one-time codes, scratch-card PINs, or full card numbers');
  });

  test('prefill group collapses behind a 44px summary; inline links reach 44px', () => {
    const customer = read('src/components/CustomerWorkspace.astro');
    expect(customer).toContain('<details class="ticket-prefill-group" data-ticket-prefill-group>');
    expect(customer).toContain('<summary class="ticket-prefill-heading">');
    const css = read('src/styles/workspace/base.css');
    expect(css).toContain('.ticket-prefill-heading { display: flex; align-items: center; min-height: 44px;');
    expect(read('src/styles/global.css')).toContain('.faq-inline-link { color: var(--brand); font-weight: 600; overflow-wrap: anywhere; padding-block: 14px; }');
    expect(read('src/components/LegalPage.astro')).toContain('.legal-inline-link { color: var(--brand); font-weight: 600; overflow-wrap: anywhere; padding-block: 14px; }');
  });
});
