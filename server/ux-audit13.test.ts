import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const sessionRental = read('server/session-rental.ts');
const sr = read('src/components/SessionRental.astro');
const wake = read('src/pages/wake/[token].astro');
const guest = read('src/pages/sessions/guest/[token]/index.astro');
const gamePanel = read('src/components/GameServerPanel.astro');
const vi = read('src/lib/locales/surfaces-vi.ts');
const en = read('src/lib/locales/surfaces-en.ts');

// Ux13 (2026-12-27): sharing / wake / session member. Pending and
// expired guest QRs rendered as "paid" rows; the bundle join preview
// charged a phantom share; preview totals ignored guest money; a
// fully-paid active session hid its invite link despite open seats;
// unpaid members were told to use "the address above" that does not
// exist for them; ended members got host-only wake instructions; the
// wake page was a dead end while waking; shared guest/wake links
// carried the browsing origin; the detail poll reloaded forever when
// a guest had paid and destroyed open QRs / fresh guest links.
describe('ux audit 13: sharing / wake / session member', () => {
  test('M1 only credited guest payments are paid rows', () => {
    expect(sessionRental).toContain(
      "filter((p) => p.kind === 'guest_share' && p.status === 'credited')",
    );
    expect(sessionRental).toContain(
      "if (payment.kind !== 'guest_share' || payment.status !== 'credited') continue;",
    );
    // Who-paid count includes credited guests.
    expect(sr).toContain('view.guest_payments.length)}/{view.session.split_count}');
  });

  test('M2 invite preview: bundle seats free, guest money counted', () => {
    expect(sessionRental).toContain('friend_share: session.bundle_id');
    expect(sessionRental).toContain(
      'paid_total: paidTotal(members) + guestCreditedTotal(db, session.id)',
    );
    expect(sr).toContain('preview.session.bundle_id ? t.joinFreeShare');
    expect(sr).toContain('t.joinConfirmFree');
    expect(sr).toContain('t.joinBundleNote');
    for (const key of ['joinConfirmFree', 'joinFreeShare', 'joinBundleNote', 'joinBundleLead']) {
      expect(vi).toContain(key);
      expect(en).toContain(key);
    }
  });

  test('M3 host invite stays while seats are open, even fully paid', () => {
    expect(sr).toContain(
      "view.is_host && view.members.length < view.session.split_count",
    );
    expect(sr).toContain('t.inviteActiveNote');
    expect(vi).toContain('inviteActiveNote');
    expect(en).toContain('inviteActiveNote');
  });

  test('M4 unpaid member and ended member get their own next step', () => {
    expect(sr).toContain("view.my_member?.status === 'unpaid'");
    expect(sr).toContain('t.memberAddressUnpaid');
    expect(sr).toContain('href="#sr-pay"');
    expect(sr).toContain('view.service_address ? t.memberPanelNote : t.memberPanelOnlyNote');
    expect(sr).toContain('view.is_host ? t.endedWake : t.endedMemberWake');
    for (const key of ['memberAddressUnpaid', 'memberPanelOnlyNote', 'endedMemberWake', 'memberPayLink']) {
      expect(vi).toContain(key);
      expect(en).toContain(key);
    }
  });

  test('M5 wake page refreshes out of waking/stopping, label is truthful', () => {
    expect(wake).toContain("wakeView === 'waking' ? t.wakingButton");
    expect(wake).toContain("if (wakeView === 'waking' || wakeView === 'stopping')");
    expect(wake).not.toContain("wakeView === 'waking' ? t.awakeButton");
    expect(vi).toContain('wakingButton');
    expect(en).toContain('wakingButton');
  });

  test('M6 shared links carry the configured public origin', () => {
    expect(sr).toContain('data-public-origin={publicOrigin}');
    expect(sr).toContain('detail.dataset.publicOrigin || location.origin');
    expect(sr).not.toContain('`${location.origin}/sessions/guest/');
    expect(gamePanel).toContain('data-public-origin={publicOrigin}');
    expect(gamePanel).toContain('root.dataset.publicOrigin || window.location.origin');
    expect(gamePanel).not.toContain('`${window.location.origin}${st.wakeLinkPath}`');
  });

  test('M7 poll counts guests and never destroys QR / guest link / focus', () => {
    expect(sr).toContain('(data.guest_payments?.length ?? 0)');
    expect(sr).toContain('data.members.length + (data.guest_payments?.length ?? 0)');
    expect(sr).toContain('if (!qrOpen && !guestShown && !focused) location.reload();');
  });

  test('M8 money and destructive session actions confirm first', () => {
    for (const key of ['kickConfirm', 'leaveConfirm', 'payWalletConfirm', 'coverConfirm', 'extendConfirm']) {
      expect(sr).toContain(key);
      expect(vi).toContain(key);
      expect(en).toContain(key);
    }
    expect(sr).toContain('confirmAction');
  });

  test('M9 credited guest keeps the address across tabs on one phone', () => {
    expect(guest).toContain('localStorage.getItem(key)');
    expect(guest).toContain('store.set(`mica-guest-payment:${tokenHash}`, paymentId)');
  });
});
