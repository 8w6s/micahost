import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { localizeWalletNote, walletTxKind } from '../src/lib/wallet-history';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

const t = {
  paidInvoice: 'Paid invoice {number} using wallet',
  topupInvoice: 'Wallet top-up via invoice {number}',
  topupPlain: 'Wallet top-up',
  topupBonus: 'VietQR top-up bonus {percent}% from {min} (invoice {number})',
  cardTopup: 'Scratch card {label} {face} (credited {percent}%)',
  play: 'Play hours {rest}',
  disk: 'World-keeping fee {rest}',
  sessionShare: 'Session split {rest}',
  sessionRefund: 'Session refund {rest}',
  bundleRefund: 'Refund of {count} unused sessions {rest}',
  conversionRefund: 'Monthly remainder refund {rest}',
  invoiceRefund: 'Invoice refund {rest}',
  recipe: 'Recipe {rest}',
  recipeRefund: 'Recipe refund {rest}',
  sessionPay: 'Session share paid {rest}',
  sessionExtend: 'Session extended {rest}',
  bundleBuy: 'Session bundle {rest}',
  walletCredit: 'Credited to wallet {rest}',
  upgradeDiffRefund: 'Renewal price-difference refund {rest}',
};

describe('bughunt31 (legal/wallet/support/contact adversarial)', () => {
  test('wallet history: session bundle rows are sessions, not invoice payment/refund', () => {
    expect(walletTxKind({ type: 'payment', reference_type: 'session_bundle' })).toBe('session');
    expect(walletTxKind({ type: 'refund', reference_type: 'session_bundle' })).toBe('session');
  });

  test('wallet history: returned-money credits are refunds, not top-ups', () => {
    // creditWalletAmount writes type=topup for quota/held-game/overpay
    // returns; the customer never topped up.
    expect(walletTxKind({
      type: 'topup', reference_type: 'invoice',
      note: 'Cộng ví hóa đơn MICA-1 (quota gói tháng đã đầy khi thanh toán; đã đưa vào danh sách chờ)',
    })).toBe('refund');
    expect(walletTxKind({
      type: 'topup', reference_type: 'invoice',
      note: 'Cộng ví phần chuyển thừa cho hóa đơn MICA-1',
    })).toBe('refund');
    // A real top-up and its bonus stay top-ups.
    expect(walletTxKind({
      type: 'topup', reference_type: 'invoice', note: 'Nạp ví qua hóa đơn MICA-1',
    })).toBe('topup');
    expect(walletTxKind({
      type: 'topup', reference_type: 'invoice',
      note: 'Tặng thêm 2% nạp ví VietQR từ 100.000 ₫ (hóa đơn MICA-1)',
    })).toBe('topup');
  });

  test('wallet history: real session/bundle/credit notes render in English', () => {
    const en = (note: string) => localizeWalletNote(note, 'en', t);
    expect(en('Trả phần chia buổi chơi ABC123 (Minecraft 3h)')).toStartWith('Session share paid ');
    expect(en('Trả phần chia buổi chơi ABC123 qua VietQR')).toStartWith('Session share paid ');
    expect(en('Host trả nốt phần còn thiếu buổi chơi ABC123')).toStartWith('Session share paid ');
    expect(en('Gia hạn buổi chơi ABC123 thêm 2h')).toStartWith('Session extended ');
    expect(en('Mua gói 10 buổi Minecraft 3h/buổi')).toStartWith('Session bundle ');
    expect(en('Cộng ví hóa đơn MICA-1 (game chưa mở bán vì đang chờ xác nhận quyền bán từ nhà phát hành; Micahost không thu tiền gói này)'))
      .toStartWith('Credited to wallet ');
    expect(en('Cộng ví tiền đặt cọc trả theo giờ chơi Minecraft (hóa đơn MICA-1); trừ dần theo giờ chơi và phí đĩa khi ngủ'))
      .toStartWith('Credited to wallet ');
    expect(en('Hoàn phần chênh giá gia hạn đã trả theo gói nâng cấp (hóa đơn MICA-1)'))
      .toStartWith('Renewal price-difference refund ');
    // No Vietnamese sentence survives in these known shapes.
    for (const note of [
      'Trả phần chia buổi chơi ABC123 (Minecraft 3h)',
      'Mua gói 10 buổi Minecraft 3h/buổi',
      'Cộng ví khoản chuyển cho hóa đơn MICA-1 (đã hủy)',
    ]) {
      expect(en(note)).not.toMatch(/Trả|Mua gói|Cộng ví|buổi|hóa đơn/);
    }
  });

  test('wallet: VietQR bonus copy only when the bank rail is actually open', () => {
    const ws = read('src/components/CustomerWorkspace.astro');
    // checkoutAvailable also turns on for PayPal/crypto-only shops,
    // where settlement grants no VietQR bonus.
    expect(ws).toContain('bankMethodReady');
    expect(ws).not.toContain("'VietQR top-ups from 100,000 ₫ earn +2% bonus balance.");
    expect(ws).not.toContain("'Nạp ví VietQR từ 100.000 ₫ được tặng thêm 2% số dư.");
    // Bonus/card percentages come from pricing config, not literals.
    expect(ws).toContain('getPricingConfig');
    // Card panel unavailable copy must key on the VietQR rail, not any rail.
    expect(ws).toContain('checkoutAvailable={bankMethodReady}');
    // Static marketing copy must not freeze the configurable bonus.
    expect(read('src/lib/locales/surfaces-en.ts')).not.toContain('earn +2% bonus');
    expect(read('src/lib/locales/surfaces-vi.ts')).not.toContain('cộng thêm 2% số dư');
  });

  test('wallet hero: card-only top-up does not promise face value covers the shortfall', () => {
    const ws = read('src/components/CustomerWorkspace.astro');
    expect(ws).toContain('cardOnlyTopup');
  });

  test('support: failed admin reply keeps the draft (hunt30 leftover)', () => {
    const admin = read('src/pages/admin/[...section].astro');
    expect(admin).toContain('replyDraft');
    const support = read('src/components/AdminSupport.astro');
    expect(support).toContain('draft=');
  });
});
