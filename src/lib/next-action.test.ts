import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { actionableUnpaidInvoices, daysUntilStamp, walletShortfallFor } from './next-action';

const inv = (over: Record<string, unknown>) => ({
  id: 'x', amount: 100_000, status: 'unpaid', due_at: 1_000,
  is_demo: 0, payment_status: null, invoice_type: 'service', ...over,
});

describe('workspace next-action invoice choice', () => {
  test('pending-verification, demo and infra-waiting invoices are not Pay primaries', () => {
    const rows = [
      inv({ id: 'pending', payment_status: 'pending', due_at: 1 }),
      inv({ id: 'demo', is_demo: 1, due_at: 2 }),
      inv({ id: 'infra', due_at: 3 }),
      inv({ id: 'real', due_at: 4 }),
    ];
    const actionable = actionableUnpaidInvoices(rows as never, (i) => i.id === 'infra');
    expect(actionable.map((i) => i.id)).toEqual(['real']);
  });

  test('wallet shortfall excludes topup invoices (paying one IS the top-up)', () => {
    const rows = [inv({ amount: 95_000 }), inv({ id: 't', amount: 200_000, invoice_type: 'topup' })];
    expect(walletShortfallFor(rows as never, 50_000)).toBe(45_000);
    expect(walletShortfallFor(rows as never, 500_000)).toBe(0);
  });

  test('daysUntil: under a day away is today, just past is overdue', () => {
    const now = 1_700_000_000_000;
    expect(daysUntilStamp(now + 3_600_000, now)).toBe(0);
    expect(daysUntilStamp(now - 3_600_000, now)).toBe(-1);
    expect(daysUntilStamp(now + 25 * 3_600_000, now)).toBe(1);
    expect(daysUntilStamp(now + 7 * 86_400_000, now)).toBe(7);
  });
});
