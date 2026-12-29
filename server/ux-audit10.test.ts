import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { invoiceRemainingAmount, walletShortfallFor } from '../src/lib/next-action';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const customer = read('src/components/CustomerWorkspace.astro');
const queue = read('src/components/AdminActionQueue.astro');
const adminPage = read('src/pages/admin/[...section].astro');

describe('ux audit 10: invoice/payment/admin holds', () => {
  test('M1 money-to-pay is remaining-based, not full invoice amount', () => {
    expect(invoiceRemainingAmount({ amount: 99_000, partial_paid_amount: 40_000 })).toBe(59_000);
    expect(invoiceRemainingAmount({ amount: 99_000, partial_paid_amount: 120_000 })).toBe(0);
    expect(invoiceRemainingAmount({ amount: 99_000 })).toBe(99_000);
    const rows = [
      { id: 'a', amount: 99_000, partial_paid_amount: 40_000, status: 'unpaid', due_at: 1, invoice_type: 'service' },
      { id: 'b', amount: 149_000, status: 'unpaid', due_at: 2, invoice_type: 'service' },
    ];
    // Bughunt35: wallet cannot pay the part-paid row at all, so the
    // shortfall is 149k - 50k = 99k (its 59k remainder is bank-only).
    expect(walletShortfallFor(rows as never, 50_000)).toBe(99_000);
    // List header + wallet totals use the actionable remaining set.
    expect(customer).toContain('walletDueTotal = walletDueInvoices.reduce((sum, i) => sum + invoiceRemainingAmount(i), 0)');
    expect(customer).not.toContain('unpaidTotal = unpaidInvoices.reduce');
    // Partial row shows remaining first.
    expect(customer).toContain('invoiceRemainingAmount(item)');
  });

  test('M2 overdue invoice still polls and does not claim the payment link expired', () => {
    expect(customer).not.toContain('Link thanh toán hết hạn sau');
    expect(customer).not.toContain('Payment expires in');
    expect(customer).toContain('vẫn trả được ở dưới');
    // Polling must not stop just because due_at passed (grace window is payable).
    expect(customer).not.toContain('countdownExpired');
  });

  test('M3 queue reject requires a customer-visible reason, no internal phrase', () => {
    expect(queue).toContain('name="review_note"');
    expect(adminPage).not.toContain("'Từ chối từ hàng đợi Cần xử lý'");
    expect(adminPage).toContain("form.get('review_note')");
    // Legacy rows already carrying the internal phrase render plain copy to customers.
    expect(customer).toContain('customerRejectNote');
  });

  test('M4 admin holds: plain reasons, parsed invoice numbers, age, oldest first', () => {
    expect(queue).toContain('holdReasonLabel');
    expect(queue).toContain('holdInvoiceNumbers');
    expect(queue).not.toContain('{hold.invoice_numbers}');
    expect(queue).not.toContain('invoice {hold.invoice_id.slice(0, 8)}');
    expect(queue).toContain('fmtAge(hold.created_at)');
    expect(queue).toContain('oldestFirst');
    // Pending payments show when the customer reported, not the future due date.
    expect(queue).toContain('payment_reported_at');
  });
});
