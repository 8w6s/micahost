import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Ux29 (2026-12-28): ownership/handover comprehension, mobile.
// Walk found: a reserved (staff-impersonating) display name reported
// the 80-character error and lost the typed draft; the password-change
// success/hint never confirmed shared wake links were revoked (hunt63
// revokes them); handover steps were buried in paragraph walls on the
// account/panel transfer cards and absent at the .micasnap export
// point; transfer ticket links prefilled subject only, leaving a blank
// body; the customer mobile sticky hid the transfer tag (ux26 CSS) and
// the public sticky had no transfer tag at all; the wallet no-transfer
// sentence was the tail of a long top-up paragraph; FAQ q21 described
// the snap handover as prose. No transfer system built (freeze).
describe('ux29 ownership/handover comprehension', () => {
  test('reserved display name: specific error, draft kept, hint + aria', () => {
    const route = read('src/pages/customer/[...section].astro');
    expect(route).toContain("error: reserved ? 'profile-reserved' : 'profile'");
    expect(route).toContain("params.set('name', draftName.slice(0, 80))");
    const ws = read('src/components/Workspace.astro');
    expect(ws).toContain("shopError === 'profile-reserved'");
    expect(ws).toContain('wt.account.profileReservedError');
    expect(ws).toContain('aria-describedby="account-full-name-hint"');
    expect(ws).toContain('wt.account.displayNameHint');
    // A profile error must not also render the password error.
    expect(ws).toContain("shopError !== 'profile-reserved'");
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('profileReservedError:');
    expect(vi).toContain('dễ gây nhầm với đội ngũ Micahost');
    expect(en).toContain('profileReservedError:');
    expect(en).toContain('could be mistaken for the Micahost team');
    expect(vi).toContain('displayNameHint:');
    expect(en).toContain('displayNameHint:');
  });

  test('password change confirms wake-link revocation VI+EN', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('link đánh thức đã chia sẻ đã bị thu hồi');
    expect(vi).toContain('tạo link mới trong panel (cài đặt tự ngủ)');
    expect(en).toContain('shared wake links have been revoked');
    expect(en).toContain('mint a fresh wake link in the panel');
    // Hint before submitting says the same, not only the sub-line.
    expect(vi).toContain('link đánh thức đã chia sẻ bị thu hồi (tạo link mới trong panel nếu cần)');
    expect(en).toContain('shared wake links revoked (mint a fresh one in the panel if needed)');
  });

  test('handover is 3 numbered steps on account + game/code + web/VPS cards', () => {
    const ws = read('src/components/Workspace.astro');
    expect(ws).toContain('data-transfer-steps');
    expect(ws).toContain('Bàn giao dữ liệu cho người khác gồm 3 bước:');
    expect(ws).toContain('Handing data to someone else takes 3 steps:');
    // One primary action stays first.
    expect(ws.indexOf('Open services to export .micasnap')).toBeLessThan(ws.indexOf('Ask via ticket'));
    const game = read('src/components/GameServerPanel.astro');
    expect(game).toContain('data-transfer-steps');
    expect(game).toContain('Bàn giao dữ liệu cho người khác gồm 3 bước:');
    expect(game).toContain('data-msnap-handover');
    const server = read('src/components/ServerControlPanel.astro');
    expect(server).toContain('data-transfer-steps');
    expect(server).toContain('Bàn giao dữ liệu cho người khác gồm 3 bước:');
    const panelVi = read('src/lib/locales/panel-vi.ts');
    const panelEn = read('src/lib/locales/panel-en.ts');
    expect(panelVi).toContain('msnapHandover:');
    expect(panelVi).toContain('họ tự mua dịch vụ cùng egg');
    expect(panelEn).toContain('msnapHandover:');
    expect(panelEn).toContain('they buy their own same-egg service');
  });

  test('transfer ticket links prefill a body template, never a password', () => {
    for (const rel of [
      'src/components/Workspace.astro',
      'src/components/GameServerPanel.astro',
      'src/components/ServerControlPanel.astro',
    ]) {
      const src = read(rel);
      expect(src).toContain('Không dán mật khẩu vào ticket.');
      expect(src).toContain('Do not paste your password into the ticket.');
      expect(src).toContain('&body=${encodeURIComponent(');
    }
  });

  test('sticky transfer tag visible on customer mobile and present on public', () => {
    const mobile = read('src/styles/workspace/mobile.css');
    expect(mobile).toContain(':not([data-mobile-transfer-tag])');
    const pub = read('src/pages/order/index.astro');
    expect(pub).toContain('data-pub-sticky-transfer-tag');
    expect(pub).toContain('pc.transferStickyTag');
    const cust = read('src/components/CustomerWorkspace.astro');
    expect(cust).toContain('data-mobile-transfer-tag');
  });

  test('wallet no-transfer is its own note; FAQ q21 numbers the steps', () => {
    const cust = read('src/components/CustomerWorkspace.astro');
    expect(cust).toContain('data-wallet-transfer-note');
    expect(cust).toContain('Số dư ví không chuyển hay tặng sang tài khoản khác được. Chỉ nạp số tiền tài khoản này sẽ dùng.');
    expect(cust).toContain('Wallet balance cannot be transferred or gifted to another account. Top up only what this account will use.');
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('hiện có, 3 bước: 1)');
    expect(vi).toContain('người nhận tự mua dịch vụ cùng egg');
    expect(en).toContain('today, in 3 steps: 1)');
  });

  test('transfer actions meet 44px targets', () => {
    expect(read('src/styles/workspace/base.css')).toContain('[data-account-transfer] .service-state-actions a { min-height: 44px;');
    expect(read('src/styles/game-server-panel.css')).toContain('[data-panel-transfer] .gp-settings-action-row .game-power-button { min-height: 44px; }');
    expect(read('src/styles/server-panel/controls.css')).toContain('[data-panel-transfer] .gp-settings-action-row .btn-power { min-height: 44px; }');
  });
});
