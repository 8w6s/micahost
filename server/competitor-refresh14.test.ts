import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp14 (2026-12-27): sharing panel management with friends.
// EnderHosting subuser guide (updated 10 days before, crawl 1 day):
// own login per subuser, per-permission groups, revoke any time,
// "don't give him your password". Torchlite (updated 22 days, crawl
// 21h) and cheapestminecrafthosting Staff tab (updated 2 days, crawl
// 4h) publish the same model; billing/staff management stay with the
// owner. Micahost truth today: the panel is owner-only
// (getCustomerService is account-scoped, staff override aside) and
// there is no subuser feature — only dead locale strings from the
// old panel. What sharing exists is narrower: a revocable friend
// wake link on auto-sleep servers (wakes only, bills the owner
// wallet under the owner's cap) and split-bill session invites
// (friends pay their share, host keeps control). Public copy said
// none of this, so the obvious workaround was sharing the account
// password — which also opens wallet and invoices. Copy-only fix,
// feature freeze; no subuser promised.
describe('competitor-refresh14 panel sharing truth is public and true', () => {
  test('logic behind the published sharing model exists', () => {
    const shop = read('server/shop.ts');
    // Panel service lookup is scoped to the owning account.
    expect(shop).toContain('export function getCustomerService(serviceId: string, accountId: number, isAdmin = false)');
    expect(shop).toContain('WHERE s.id = ? AND (? = 1 OR s.account_id = ?)');
    // No subuser tab in the live game panel.
    const panelPage = read('src/pages/panel/[id].astro');
    expect(panelPage).toContain("const validGameTabs = ['overview', 'console', 'files', 'addons', 'backups', 'settings'];");
    // Friend wake link: signed, expiring, rotatable and revocable.
    const wake = read('server/shop/wake-link.ts');
    expect(wake).toContain('export const WAKE_LINK_DEFAULT_TTL_MS = 30 * 86_400_000;');
    expect(wake).toContain('export function rotateWakeLink(');
    expect(wake).toContain('export function revokeWakeLinks(');
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain('Link đánh thức cho bạn bè');
    expect(panel).toContain('data-sleep-link-revoke');
    // Split-bill sessions: control stays with the host.
    const session = read('server/session-rental.ts');
    expect(session).toContain("if (session.host_account_id !== accountId) throw new Error('host only');");
  });

  test('VI copy: FAQ and terms state owner-only panel and wake-link sharing', () => {
    const vi = read('src/lib/locales/vi.ts');
    expect(vi).toContain("q5: 'Bạn bè có quản lý server cùng mình được không?'");
    expect(vi).toContain('Micahost chưa có người dùng phụ hay phân quyền panel cho bạn bè, nên đừng chia sẻ mật khẩu');
    expect(vi).toContain('link chỉ đánh thức chứ không mở panel');
    expect(vi).toContain('chủ server đổi link mới hoặc thu hồi bất cứ lúc nào');
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('[m.landing.faq.q5, m.landing.faq.a5],');
    const legal = read('src/lib/locales/legal-vi.ts');
    expect(legal).toContain('panel chỉ dành cho chủ tài khoản — Micahost chưa có người dùng phụ hay phân quyền panel cho người khác');
    expect(legal).toContain('mọi thao tác thực hiện bằng tài khoản được coi là của chủ tài khoản');
  });

  test('EN copy mirrors VI', () => {
    const en = read('src/lib/locales/en.ts');
    expect(en).toContain("q5: 'Can friends help manage my server?'");
    expect(en).toContain('Micahost has no subusers or per-friend panel permissions yet, so do not share your password');
    expect(en).toContain('the link only wakes the server and does not open the panel');
    expect(en).toContain('the owner can rotate or revoke the link at any time');
    const legal = read('src/lib/locales/legal-en.ts');
    expect(legal).toContain('the panel is for the account owner only — Micahost has no subusers or per-person panel permissions yet');
    expect(legal).toContain('actions taken under an account are treated as the account owner');
  });
});
