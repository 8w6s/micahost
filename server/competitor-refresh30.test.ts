import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const serverSrc = () => readdirSync(join(import.meta.dir), { recursive: true })
  .filter((f) => String(f).endsWith('.ts') && !String(f).endsWith('.test.ts'))
  .map((f) => readFileSync(join(import.meta.dir, String(f)), 'utf8'))
  .join('\n');

// Comp30 (2026-12-28): service/account ownership transfer.
// Competitors publish it: VN — VPSVN1S (crawl 7 hours) self-serve VPS
// transfer (password + email code, recipient accepts in 24h, term and
// renewal price follow) plus team sharing; HOSTVN (crawl 1 day) ticket
// to Sales, phone confirmation with both parties; AZDIGI (crawl 7
// hours) signed agreement from both parties, ticket, within 2 working
// days, no fee. Global game — StormHost (crawl 6 hours) Access sharing
// + Transfer tab (password confirm, recipient confirms within 7 days,
// backups deleted, secrets rotated, paid invoices stay); EmeraldHost
// (crawl 4 hours) Transfer to User (accept in 7 days, term inherited,
// auto-renew off); Shockbyte (crawl 3 hours) support moves a server to
// a different registered email after ownership details. WHMCS docs
// (crawl 2 days): admin Transfer Ownership, invoices stay with the old
// owner. Merge: HostGator/Bluehost (crawl 2/6 days) irreversible merge
// with both-side approval; Hostinger (crawl 22 days) accounts cannot
// be merged, move websites manually.
// Micahost truth: no service transfer (self-serve or admin function),
// no account merge, no wallet transfer, no self-serve email change.
// Admin full-admin email change exists as an account-takeover-guarded
// primitive (sessions revoked, verified flag cleared) but is not a
// per-service transfer and is not promised. Portability is the
// .micasnap file: destination-account owner imports into their own
// paid same-egg service; term/wallet/address/subdomain do not follow.
// Wake/guest/session links and in-game OP are not ownership; no
// subusers. Mismatch fixed: legal snap copy implied import only into
// the exporter's own service.
describe('comp30 ownership transfer truth anchored to code', () => {
  test('no service transfer, merge, or wallet transfer exists in server code', () => {
    const src = serverSrc();
    // No reassignment of a service/order/invoice to another account.
    expect(src).not.toMatch(/UPDATE services SET (account_id\s*=|[^;']*,\s*account_id\s*=)/);
    expect(src).not.toMatch(/UPDATE orders SET (account_id\s*=|[^;']*,\s*account_id\s*=)/);
    expect(src).not.toMatch(/UPDATE invoices SET (account_id\s*=|[^;']*,\s*account_id\s*=)/);
    expect(src.toLowerCase()).not.toContain('transferownership');
    expect(src.toLowerCase()).not.toContain('transfer_service');
    expect(src.toLowerCase()).not.toContain('mergeaccounts');
    expect(src.toLowerCase()).not.toContain('merge_accounts');
    // Wallet moves only via admin adjustment / refunds / payments,
    // never account-to-account.
    const wallet = read('server/shop/wallet.ts');
    expect(wallet).toContain('export function adminAdjustAccountBalance');
    expect(wallet.toLowerCase()).not.toContain('recipient');
    // Snap pending import already anticipates an owner change and
    // fails safe instead of importing the old owner's file.
    const snap = read('server/micasnap.ts');
    expect(snap).toContain('ctx.account_id !== row.account_id');
    expect(snap).toContain('Dịch vụ đã chuyển sang tài khoản khác trong lúc chờ');
  });

  test('self profile cannot change email; admin email change is guarded', () => {
    const accounts = read('server/accounts.ts');
    const self = accounts.slice(
      accounts.indexOf('export function updateAccountSelfProfile'),
      accounts.indexOf('export async function adminUpdateCustomerAccount'),
    );
    expect(self).toContain('UPDATE accounts SET full_name = ?');
    expect(self).not.toContain('email = ?');
    // Full-admin only for another account, cannot take the actor's
    // email, revokes sessions, clears the verified flag on change.
    expect(accounts).toContain('Chỉ quản trị tối cao được đổi email hoặc mật khẩu qua biểu mẫu này.');
    expect(accounts).toContain('Không thể đổi email khách hàng thành email của chính nhân viên thao tác.');
    expect(accounts).toContain('email_verified_at = CASE WHEN LOWER(email) = ? THEN email_verified_at ELSE NULL END');
    expect(accounts).toContain('revokeAuthArtifacts(db, targetAccountId, keep)');
  });

  test('.micasnap is the portability path, bound to destination owner', () => {
    const snap = read('server/micasnap.ts');
    // Export and import both assert the acting account owns the
    // destination service; no origin-account check on the file.
    expect(snap).toContain("throw new SnapError('forbidden', 'Bản chụp thuộc về tài khoản khác.', 403)");
    expect(snap).toContain('assertOwner(ctx, options.accountId)');
    expect(snap).toContain('manifest.egg.id !== eggId');
    expect(snap).toContain('profile.mcVersion !== manifest.game.version');
    expect(snap).toContain('Chỉ nhập bản chụp khi dịch vụ đang cấp phát hoặc đang hoạt động và chưa hết hạn.');
    // Session host/member and wake links are not ownership.
    const session = read('server/session-rental.ts');
    expect(session).toContain('host_account_id INTEGER NOT NULL');
    expect(session).toContain('rental_session_members');
    const vi = read('src/lib/locales/vi.ts');
    expect(vi).toContain('quyền điều khiển buổi vẫn ở chủ buổi');
    expect(vi).toContain('chưa có người dùng phụ hay phân quyền panel cho bạn bè');
  });

  test('FAQ q21, order, panel, account, wallet and legal copy VI+EN', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain("q21: 'Chuyển server cho bạn, đổi email tài khoản, gộp tài khoản hay chuyển số dư ví được không?'");
    expect(vi).toContain('Micahost không cam kết thực hiện chuyển nhượng qua ticket');
    expect(vi).toContain('Đổi email là đổi chủ của toàn bộ tài khoản');
    expect(vi).toContain('người nhận tự mua dịch vụ cùng egg');
    expect(en).toContain("q21: 'Can I transfer a server to a friend, change my account email, merge accounts, or move wallet balance?'");
    expect(en).toContain('Micahost does not promise to perform a transfer over a ticket');
    expect(en).toContain('Changing the email changes who controls the whole account');
    expect((read('src/pages/index.astro') + read('src/components/FaqSection.astro'))).toContain('[m.landing.faq.q21, m.landing.faq.a21]');

    const surfacesVi = read('src/lib/locales/surfaces-vi.ts');
    const surfacesEn = read('src/lib/locales/surfaces-en.ts');
    expect(surfacesVi).toContain('transferShort:');
    expect(surfacesVi).toContain('chưa chuyển được server/kỳ hạn còn lại sang tài khoản khác');
    expect(surfacesVi).toContain("transferStickyTag: 'chưa chuyển server/ví sang tài khoản khác'");
    expect(surfacesEn).toContain('transferShort:');
    expect(surfacesEn).toContain('cannot be moved to another account yet');
    expect(surfacesEn).toContain("transferStickyTag: 'no server/wallet transfer to another account yet'");

    const workspace = read('src/components/CustomerWorkspace.astro');
    expect(workspace).toContain('data-order-transfer-note');
    expect(workspace).toContain('data-mobile-transfer-tag');
    expect(workspace).toContain('Số dư ví không chuyển hay tặng sang tài khoản khác được.');
    expect(workspace).toContain('Wallet balance cannot be transferred or gifted to another account.');
    expect(read('src/pages/order/index.astro')).toContain('data-order-transfer-note');

    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain('data-panel-transfer');
    expect(panel).toContain('legacyTransferTabAliases');
    expect(panel).toContain('Chưa có nút chuyển nhượng');
    expect(panel).toContain('There is no transfer button yet');
    expect(read('src/pages/panel/[id].astro')).toContain("'transfer', 'owner', 'ownership', 'subusers'");

    const account = read('src/components/Workspace.astro');
    expect(account).toContain('data-account-transfer');
    expect(account).toContain('chưa có nút chuyển hay tặng dịch vụ sang tài khoản khác');
    expect(account).toContain('there is no button to transfer or gift a service to another account');

    const legalVi = read('src/lib/locales/legal-vi.ts');
    const legalEn = read('src/lib/locales/legal-en.ts');
    expect(legalVi).toContain('không cam kết thực hiện chuyển nhượng qua ticket');
    expect(legalVi).toContain('không chuyển hay tặng sang tài khoản khác được; số dư chỉ dùng trả dịch vụ của chính tài khoản đó');
    expect(legalVi).toContain('thuộc tài khoản nhập file');
    expect(legalVi).not.toContain('dịch vụ cùng game đã thanh toán của chính khách hàng');
    expect(legalEn).toContain('does not promise to perform a transfer over a ticket');
    expect(legalEn).toContain('cannot be transferred or gifted to another account');
    expect(legalEn).toContain('belonging to the account importing it');
  });
});
