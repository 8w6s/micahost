import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Ux24 (2026-12-28): mobile-first join-address experience after
// comp25+hunt58 address truth. Fixes anchored here: customer service
// list/detail showed the raw shared IP:port even when a synced free
// subdomain is THE primary join address in the panel (two competing
// addresses, friends copy the wrong one) and the list had no one-tap
// copy; the panel port list repeated the primary address as its main
// row and extra ports had no plain purpose label (Bedrock/Geyser UDP
// row read as a bare number); the shared-IP note under a no-port
// subdomain address confused (where is the port?); a sleeping server
// still invited friends to join; an unassigned address was a dead end
// with no next step; sharing to friends was copy-only; session/guest
// addresses never said to paste into the game incl. the :port part;
// CopyValue copy buttons were 34px on phones. Plain VI+EN, no prices.
describe('ux-audit24 join-address experience', () => {
  const panel = read('src/components/GameServerPanel.astro');
  const cw = read('src/components/CustomerWorkspace.astro');
  const ws = read('src/components/Workspace.astro');
  const panelVi = read('src/lib/locales/panel-vi.ts');
  const panelEn = read('src/lib/locales/panel-en.ts');
  const surfVi = read('src/lib/locales/surfaces-vi.ts');
  const surfEn = read('src/lib/locales/surfaces-en.ts');

  test('customer list/detail primary address is the synced subdomain, same as panel', () => {
    expect(cw).toContain('readySubdomainAddress');
    expect(cw).toContain("view.syncStatus === 'synced'");
    expect(cw).toContain('view?.enabled && view.providerConfigured');
    expect(cw).toContain('const primaryJoinAddress');
    expect(cw).toContain('primaryJoinAddress(item) ?? c.services.notAssigned');
    expect(cw).toContain('value={primaryJoinAddress(service)!}');
    // Raw allocation is only the fallback, never shown beside it.
    expect(cw).not.toContain('value={allocationAddress(service)!}');
  });

  test('service list has one-tap copy with feedback (grid + table)', () => {
    expect(cw).toContain('data-copy-address-value={serviceEndpoint(item)}');
    expect(cw).toContain('data-copy-address-value={serviceEndpoint(service)}');
    expect(ws).toContain("'[data-copy-address-value]'");
    expect(ws).toContain('await copyText(value)'); // round9: shared clipboard+fallback
    const base = read('src/styles/workspace/base.css');
    expect(base).toContain('.ws-address-copy');
    expect(base).toContain('min-height: 44px');
  });

  test('panel port list does not repeat the primary address; extra ports labeled', () => {
    expect(panel).toContain('visiblePortRows');
    expect(panel).toContain('subdomainAddressReady || preview || !gameAddress || !item.is_default');
    expect(panel).toContain('g.extraPortsLabel');
    expect(panel).toContain('g.portBackupLabel');
    expect(panel).toContain('cp === 19132');
    expect(panel).toContain('g.portPurposeBedrock');
    expect(panelVi).toContain("portPurposeBedrock: 'Bedrock / Geyser'");
    expect(panelEn).toContain("portPurposeBedrock: 'Bedrock / Geyser'");
    expect(panelVi).toContain("extraPortsLabel: 'Cổng phụ theo egg'");
    expect(panelEn).toContain("extraPortsLabel: 'Extra egg ports'");
  });

  test('subdomain-primary note explains no-port Java vs name:port, VI+EN', () => {
    expect(panel).toContain('g.addrSubNoteJava');
    expect(panel).toContain('g.addrSubNotePort');
    expect(panelVi).toContain('chỉ nhập tên này, không cần nhập cổng');
    expect(panelVi).toContain('nhập kèm phần :cổng như trên');
    expect(panelEn).toContain('type just this name, no port');
    expect(panelEn).toContain('type it with the :port part as shown');
  });

  test('sleeping address card says wake first; share-to-friends one tap', () => {
    expect(panel).toContain('data-addr-hint');
    expect(panel).toContain("st.state === 'sleeping' ? g.addrHintSleeping : g.addrHint");
    expect(panelVi).toContain('đánh thức trước, rồi bạn bè mới vào được');
    expect(panelEn).toContain('wake it first, then friends can join');
    expect(panel).toContain('data-share-address={effectiveAddress}');
    expect(panel).toContain('navigator.share');
    expect(panel).toContain("error.name === 'AbortError'");
    // Share stays in step when the subdomain sync swaps the header.
    expect(panel).toContain("'[data-share-address]'");
    expect(panelVi).toContain("shareAddressBtn: 'Chia sẻ'");
    expect(panelEn).toContain("shareAddressBtn: 'Share'");
  });

  test('unassigned address has a next step, not a dead end', () => {
    expect(panel).toContain('data-addr-unassigned-next');
    expect(panel).toContain('g.addrUnassignedNext');
    expect(panelVi).toContain('gửi yêu cầu hỗ trợ kèm tên server này');
    expect(panelEn).toContain('send a support request with this server name');
    // Shared/extra-port notes do not pile onto the unassigned state.
    expect(panel).toContain('hasRevealableAddress && !isProvisioning && (subdomainAddressReady');
    expect(cw).toContain('Địa chỉ chưa được cấp — sẽ hiện ở đây và trong panel');
    expect(cw).toContain('Address not assigned yet — it appears here and in the panel');
  });

  test('session + guest addresses say paste into the game incl. :port', () => {
    const sr = read('src/components/SessionRental.astro');
    const guest = read('src/pages/sessions/guest/[token]/index.astro');
    expect(sr).toContain('data-sr-join-hint');
    expect(sr).toContain('{t.joinHint}');
    expect(guest).toContain('guest-join-hint');
    expect(guest).toContain('{t.joinHint}');
    // Both sessions and guest sections, both languages.
    expect(surfVi.split('joinHint:').length - 1).toBe(2);
    expect(surfEn.split('joinHint:').length - 1).toBe(2);
    expect(surfVi).toContain('dán vào mục thêm server trong game');
    expect(surfEn).toContain('paste it into the add-server field in the game');
    // Guest copy feedback reverts instead of sticking on "Copied".
    expect(guest).toContain('btn.textContent = original');
  });

  test('CopyValue copy button is a 44px thumb target on phones', () => {
    const css = read('src/styles/ui-components.css');
    expect(css).toContain('.mica-ui-copy-value button { width: 44px; height: 44px; }');
  });
});
