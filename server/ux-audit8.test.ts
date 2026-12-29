import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { splitLegalText } from '../src/lib/legal-links';
import { localizeWalletNote, walletTxKind } from '../src/lib/wallet-history';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

describe('ux-audit8 regressions (support/refund/legal/wallet)', () => {
  test('legal: bundle sizes 5/10/20 are not a broken /10/ link', () => {
    const parts = splitLegalText('Gói buổi (5/10/20 buổi) có hạn dùng ghi rõ khi mua.');
    expect(parts.some((p) => p.href)).toBe(false);
    const claim = splitLegalText('mở ticket tại /customer/support/new/ và ghi số hóa đơn');
    expect(claim.some((p) => p.href === '/customer/support/new/')).toBe(true);
  });

  test('legal: claim paths render as words, not raw paths', () => {
    const page = read('src/components/LegalPage.astro');
    expect(page).toContain('legalLinkLabel');
    expect(read('src/lib/locales/legal-vi.ts')).toContain('trang tạo ticket');
    expect(read('src/lib/locales/legal-en.ts')).toContain('the support ticket form');
  });

  test('contact: no promised email when support inbox is unconfigured', () => {
    const contact = read('src/pages/contact/index.astro');
    expect(contact).toContain('emailConfigured');
    expect(contact).toContain('chưa mở email hỗ trợ');
  });

  test('wallet: unavailable top-up hides the dead form and links to a new ticket', () => {
    const ws = read('src/components/CustomerWorkspace.astro');
    expect(ws).toContain('{checkoutAvailable && <form class="wallet-topup-form"');
    expect(ws).toContain('/customer/support/new/?department=');
    // EN amount formatting follows the page language, not vi dots.
    expect(ws).toContain("document.documentElement.lang === 'en' ? ',' : '.'");
  });

  test('wallet history: play/disk/session rows are not "invoice payment"', () => {
    expect(walletTxKind({ type: 'payment', reference_type: 'sleep_usage' })).toBe('play');
    expect(walletTxKind({ type: 'payment', reference_type: 'sleep_disk' })).toBe('disk');
    expect(walletTxKind({ type: 'payment', reference_type: 'rental_session' })).toBe('session');
    expect(walletTxKind({ type: 'refund', reference_type: 'rental_session' })).toBe('session');
    expect(walletTxKind({ type: 'payment', reference_type: 'egg_recipe' })).toBe('recipe');
    expect(walletTxKind({ type: 'topup', reference_type: 'card_topup' })).toBe('card');
    expect(walletTxKind({ type: 'payment', reference_type: 'invoice' })).toBe('payment');
    expect(walletTxKind({ type: 'admin_adjust', reference_type: 'admin' })).toBe('adjust');
  });

  test('wallet history: known VI notes render in English', () => {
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
    };
    const en = (note: string) => localizeWalletNote(note, 'en', t);
    expect(en('Nạp ví qua hóa đơn MH-2026-0990')).toBe('Wallet top-up via invoice MH-2026-0990');
    expect(en('Tặng thêm 2% nạp ví VietQR từ 100.000 ₫ (hóa đơn MH-2026-0990)'))
      .toBe('VietQR top-up bonus 2% from 100.000 ₫ (invoice MH-2026-0990)');
    expect(en('Nạp thẻ cào Viettel 20.000 ₫ (ghi nhận 82%)'))
      .toBe('Scratch card Viettel 20.000 ₫ (credited 82%)');
    expect(en('Giờ chơi Minecraft Paper: 62 × 1 phút')).toStartWith('Play hours ');
    expect(en('Phí đĩa khi ngủ Minecraft Paper: 1 ngày')).toStartWith('World-keeping fee ');
    expect(en('Buổi chơi chia tiền MICA-8F3K: chủ buổi đã trả')).toStartWith('Session split ');
    expect(en('Hoàn phần chia buổi chơi MICA-8F3K (host đã huỷ buổi)')).toStartWith('Session refund ');
    expect(en('Hoàn 3 buổi chưa dùng của gói X 3h/buổi')).toStartWith('Refund of 3 unused sessions ');
    // Admin free-text notes stay as written.
    expect(en('Điều chỉnh số dư theo ticket #2')).toBe('Điều chỉnh số dư theo ticket #2');
    // VI stays untouched.
    expect(localizeWalletNote('Giờ chơi X', 'vi', t)).toBe('Giờ chơi X');
  });

  test('support: English department prefill selects Billing, not Services', () => {
    const ws = read('src/components/CustomerWorkspace.astro');
    expect(ws).toContain("Billing: 'Thanh toán'");
  });
});
