import { randomUUID } from 'node:crypto';
import { database } from '../accounts';
import { clampLimit } from '../pagination';
import { idempotencyFingerprint, runIdempotentSync } from '../idempotency';
import { emailCustomerBilingual } from '../notifications';
import { topupBonusVnd } from '../pricing';
import { recordAdminAudit } from './coupons-audit';
import {
  applyInvoicePaidTransition,
  assertTopupCreationCaps,
  autoProvisionService,
  canStartInvoicePayment,
  isCheckoutAvailable,
  isLegacyDemoProduct,
  snapshotInvoicePaymentDetails,
  walletTopupProductId as WALLET_TOPUP_PRODUCT_ID,
} from '../shop';

export interface WalletTransaction {
  id: string;
  account_id: number;
  type: 'topup' | 'payment' | 'refund' | 'admin_adjust';
  amount: number;
  balance_after: number;
  reference_type: string;
  reference_id: string;
  note: string;
  created_at: number;
}

function ensureWalletTopupCatalog(db: ReturnType<typeof database>, now: number) {
  db.query(`
    INSERT OR IGNORE INTO catalog_products
      (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES (?, 'hosting', 'wallet', 'Nạp tiền vào ví Micahost', '-', '-', '-', 'Nạp số dư ví trả trước', NULL, '[]', 0, 0, ?)
  `).run(WALLET_TOPUP_PRODUCT_ID, now);
}

export function listAccountWalletTransactions(accountId: number, limit = 50): WalletTransaction[] {
  const safeLimit = clampLimit(limit, 50, 200);
  return database().query<WalletTransaction, [number, number]>(
    'SELECT * FROM wallet_transactions WHERE account_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?'
  ).all(accountId, safeLimit);
}

export function createWalletTopupInvoice(accountId: number, rawAmount: number) {
  const amount = Math.round(Number(rawAmount));
  if (!Number.isSafeInteger(amount) || amount < 10_000 || amount > 100_000_000) {
    throw new Error('Số tiền nạp hợp lệ từ 10.000 ₫ đến 100.000.000 ₫.');
  }
  if (!isCheckoutAvailable()) throw new Error('checkout unavailable');

  const db = database();
  const now = Date.now();
  const orderId = randomUUID();
  const invoiceId = randomUUID();
  const number = `MICA-${new Date(now).toISOString().slice(0, 10).replaceAll('-', '')}-${randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`;

  const run = db.transaction(() => {
    assertTopupCreationCaps(db, accountId);
    ensureWalletTopupCatalog(db, now);
    db.query(`INSERT INTO orders
      (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
      VALUES (?, ?, ?, 'Nạp tiền vào ví Micahost', 'hosting', 'wallet', 'Ví tài khoản', '-', '-', '-', 1, ?, ?, 'pending_payment', ?)`)
      .run(orderId, accountId, WALLET_TOPUP_PRODUCT_ID, amount, amount, now);
    // L4: chốt bonus VietQR tại lúc tạo hoá đơn.
    db.query(`INSERT INTO invoices
      (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end, topup_bonus_vnd)
      VALUES (?, ?, ?, ?, ?, 'unpaid', 'topup', 1, ?, ?, ?, ?)`)
      .run(invoiceId, orderId, accountId, number, amount, now + 24 * 60 * 60 * 1000, now, now + 30 * 86_400_000,
        topupBonusVnd(amount, 'vietqr'));
    snapshotInvoicePaymentDetails(db, invoiceId);
    return { orderId, invoiceId, number, amount };
  });

  return run.immediate();
}

export function payInvoiceWithBalance(invoiceId: string, accountId: number) {
  if (!/^[0-9a-f-]{36}$/i.test(invoiceId)) throw new Error('Hóa đơn không hợp lệ.');
  const db = database();
  const now = Date.now();

  const run = db.transaction(() => {
    const invoice = db.query<{
      id: string;
      order_id: string;
      account_id: number;
      number: string;
      amount: number;
      status: string;
      invoice_type: string | null;
      product_id: string;
      panel_type: string;
      product_name: string;
      payment_pending: number;
    }, [string, number]>(`
      SELECT i.id, i.order_id, i.account_id, i.number, i.amount, i.status, i.invoice_type, o.product_id, o.product_name, o.panel_type,
        EXISTS(SELECT 1 FROM payments p WHERE p.invoice_id = i.id AND p.status = 'pending') AS payment_pending
      FROM invoices i JOIN orders o ON o.id = i.order_id
      WHERE i.id = ? AND i.account_id = ?
    `).get(invoiceId, accountId);

    if (!invoice) throw new Error('Không tìm thấy hóa đơn.');
    if (isLegacyDemoProduct(invoice.product_id, invoice.product_name)) throw new Error('legacy demo invoice is read-only');
    if (invoice.status === 'paid') {
      const balanceAfter = db.query<{ balance: number }, [number]>('SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?')
        .get(accountId)?.balance ?? 0;
      return {
        invoiceNumber: invoice.number,
        amount: invoice.amount,
        balanceAfter,
        serviceId: undefined,
        isRenewal: false,
        isUpgrade: false,
        alreadyPaid: true,
      };
    }
    if (invoice.status !== 'unpaid') throw new Error('Hóa đơn không ở trạng thái chờ thanh toán.');
    if (!canStartInvoicePayment(invoiceId, accountId)) throw new Error('invoice infrastructure unavailable');
    if (invoice.invoice_type === 'topup' || invoice.product_id === WALLET_TOPUP_PRODUCT_ID || invoice.panel_type === 'wallet') {
      throw new Error('Không thể dùng số dư ví để thanh toán hóa đơn nạp ví.');
    }
    if (invoice.payment_pending) {
      throw new Error('payment pending');
    }
    // L4 (bughunt13): a gateway partial already received for this invoice
    // must settle first — paying the full amount from the wallet now
    // would double-charge until the stranded-partial sweep credits it.
    const hasLedger = db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'gateway_payment_ledger'",
    ).get();
    if (hasLedger) {
      const partial = db.query<{ total: number }, [string]>(
        "SELECT COALESCE(SUM(amount_vnd), 0) AS total FROM gateway_payment_ledger WHERE invoice_id = ? AND disposition = 'partial'",
      ).get(invoice.id)?.total ?? 0;
      if (partial > 0) throw new Error('partial payment pending');
    }

    const debited = db.query('UPDATE accounts SET balance = COALESCE(balance, 0) - ? WHERE id = ? AND COALESCE(balance, 0) >= ?')
      .run(invoice.amount, accountId, invoice.amount);
    if (debited.changes !== 1) throw new Error('insufficient balance');

    const balanceAfter = db.query<{ balance: number }, [number]>('SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?')
      .get(accountId)?.balance ?? 0;
    db.query(`INSERT INTO wallet_transactions
      (id, account_id, type, amount, balance_after, reference_type, reference_id, note, created_at)
      VALUES (?, ?, 'payment', ?, ?, 'invoice', ?, ?, ?)`)
      .run(randomUUID(), accountId, -invoice.amount, balanceAfter, invoice.id, `Thanh toán hóa đơn ${invoice.number} bằng ví`, now);

    db.query(`INSERT INTO payments (id, invoice_id, account_id, reference, method, status, created_at, reviewed_at)
      VALUES (?, ?, ?, ?, 'balance', 'confirmed', ?, ?)`)
      .run(randomUUID(), invoice.id, accountId, `WALLET-${invoice.number}`, now, now);

    const transition = applyInvoicePaidTransition(db, {
      invoiceId: invoice.id,
      orderId: invoice.order_id,
      actorId: accountId,
      now,
      sourceLabel: 'Đã thanh toán tức thì bằng số dư ví; dịch vụ chờ cấp phát',
    });

    const quotaBlocked = 'quotaBlocked' in transition && Boolean(transition.quotaBlocked);
    return {
      invoiceNumber: invoice.number,
      amount: invoice.amount,
      // H1/M2: quota đầy hoặc đặt cọc pay-by-play thì tiền quay lại ví
      // ngay trong cùng transaction — số dư báo về phải là số cuối.
      balanceAfter: quotaBlocked || transition.creditedAmount > 0
        ? db.query<{ balance: number }, [number]>('SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?')
          .get(accountId)?.balance ?? balanceAfter
        : balanceAfter,
      serviceId: transition.serviceId,
      isRenewal: transition.isRenewal,
      isUpgrade: transition.isUpgrade,
      quotaBlocked,
      alreadyPaid: false,
    };
  });

  const outcome = run.immediate();
  if (outcome.alreadyPaid) return outcome;
  if (outcome.serviceId && !outcome.isRenewal) {
    void autoProvisionService(outcome.serviceId, accountId, false);
  }
  void emailCustomerBilingual(
    accountId,
    outcome.quotaBlocked
      ? `Đã hoàn ví ${outcome.invoiceNumber} (quota gói tháng đã đầy)`
      : `Đã thanh toán ${outcome.invoiceNumber} bằng số dư ví`,
    outcome.quotaBlocked
      ? `Wallet refunded for ${outcome.invoiceNumber} (monthly quota full)`
      : `Paid ${outcome.invoiceNumber} from wallet balance`,
    outcome.quotaBlocked
      ? `Quota gói tháng vừa đầy nên ${new Intl.NumberFormat('vi-VN').format(outcome.amount)} ₫ đã được cộng lại vào ví Micahost và bạn đã vào danh sách chờ. Số dư hiện tại: ${new Intl.NumberFormat('vi-VN').format(outcome.balanceAfter)} ₫.`
      : `Số tiền ${new Intl.NumberFormat('vi-VN').format(outcome.amount)} ₫ đã được trừ từ ví Micahost. Số dư còn lại: ${new Intl.NumberFormat('vi-VN').format(outcome.balanceAfter)} ₫.`,
    outcome.quotaBlocked
      ? `The monthly-plan quota just filled up, so ${new Intl.NumberFormat('en-US').format(outcome.amount)} VND was credited back to your Micahost wallet and you joined the waitlist. Current balance: ${new Intl.NumberFormat('en-US').format(outcome.balanceAfter)} VND.`
      : `${new Intl.NumberFormat('en-US').format(outcome.amount)} VND was deducted from your Micahost wallet. Remaining balance: ${new Intl.NumberFormat('en-US').format(outcome.balanceAfter)} VND.`,
    `/customer/invoices/${invoiceId}/`,
  );
  return outcome;
}

export function adminAdjustAccountBalance(
  targetAccountId: number, deltaAmount: number, noteInput: string, adminId: number,
  idempotencyKey?: string | null,
) {
  // Đợt 24: double-submit (double-click / retry) with the same form
  // key replays the first result instead of crediting twice. No key
  // keeps the legacy direct-call behaviour.
  return runIdempotentSync(
    {
      accountId: adminId,
      action: 'admin-adjust-balance',
      key: idempotencyKey,
      fingerprint: idempotencyFingerprint([targetAccountId, Math.round(Number(deltaAmount)), noteInput.trim()]),
    },
    () => adminAdjustAccountBalanceOnce(targetAccountId, deltaAmount, noteInput, adminId),
  );
}

function adminAdjustAccountBalanceOnce(targetAccountId: number, deltaAmount: number, noteInput: string, adminId: number) {
  const delta = Math.round(Number(deltaAmount));
  if (!Number.isSafeInteger(delta) || delta === 0 || Math.abs(delta) > 500_000_000) {
    throw new Error('Số tiền điều chỉnh không hợp lệ (khác 0 và tối đa 500.000.000 ₫).');
  }
  const note = noteInput.trim().slice(0, 200);
  if (note.length < 3 || /[<>\r\n]/.test(note)) {
    throw new Error('Vui lòng nhập lý do điều chỉnh số dư (ít nhất 3 ký tự).');
  }
  const db = database();
  const now = Date.now();

  const run = db.transaction(() => {
    const target = db.query<{ id: number; email: string; balance: number }, [number]>(
      'SELECT id, email, COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?'
    ).get(targetAccountId);
    if (!target) throw new Error('Tài khoản không tồn tại.');
    const nextBalance = target.balance + delta;
    if (nextBalance < 0) throw new Error('Không thể trừ vượt quá số dư hiện có của khách hàng.');

    db.query('UPDATE accounts SET balance = ? WHERE id = ?').run(nextBalance, targetAccountId);

    db.query(`INSERT INTO wallet_transactions
      (id, account_id, type, amount, balance_after, reference_type, reference_id, note, created_at)
      VALUES (?, ?, 'admin_adjust', ?, ?, 'admin', ?, ?, ?)`)
      .run(randomUUID(), targetAccountId, delta, nextBalance, String(adminId), note, now);
    // L6 (bughunt11): audit inside the money transaction — a crash
    // after commit must not leave an unaudited balance change.
    recordAdminAudit(adminId, delta >= 0 ? 'Cộng số dư Ví' : 'Trừ số dư Ví',
      'account', String(targetAccountId),
      `${target.email}: ${delta >= 0 ? '+' : ''}${delta} -> ${nextBalance} (${note})`, '');
    return { email: target.email, nextBalance, delta };
  });

  const outcome = run.immediate();
  const formattedDelta = `${outcome.delta > 0 ? '+' : ''}${new Intl.NumberFormat('vi-VN').format(outcome.delta)} ₫`;
  const formattedDeltaEn = `${outcome.delta > 0 ? '+' : ''}${new Intl.NumberFormat('en-US').format(outcome.delta)} VND`;
  void emailCustomerBilingual(
    targetAccountId,
    `Cập nhật số dư ví Micahost (${formattedDelta})`,
    `Micahost wallet balance updated (${formattedDeltaEn})`,
    `Quản trị viên đã điều chỉnh số dư Ví của bạn (${formattedDelta}). Lý do: ${note}. Số dư mới: ${new Intl.NumberFormat('vi-VN').format(outcome.nextBalance)} ₫.`,
    `An admin adjusted your wallet balance (${formattedDeltaEn}). Reason: ${note}. New balance: ${new Intl.NumberFormat('en-US').format(outcome.nextBalance)} VND.`,
    '/customer/wallet/',
  );
  return outcome;
}
