import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import {
  isTypingTarget,
  parseSavedChoices,
  quickRenewMonths,
  rememberedTopupAmount,
  resolveOrderDefaults,
  serviceActionHref,
  shortcutForKey,
  walletFirstChecked,
} from './flow-defaults';

test('parseSavedChoices: hỏng/kiểu lạ -> {}, cắt chuỗi dài', () => {
  expect(parseSavedChoices(null)).toEqual({});
  expect(parseSavedChoices('not json')).toEqual({});
  expect(parseSavedChoices('[1,2]')).toEqual({});
  expect(parseSavedChoices('{"planId":" mc-pro ","term":3,"os":""}')).toEqual({ planId: 'mc-pro' });
});

const base = {
  planIds: ['mc-starter', 'mc-pro'],
  locationsByPlan: { 'mc-starter': ['Singapore, SG'], 'mc-pro': ['Hà Nội, VN', 'Singapore, SG'] },
};

test('resolveOrderDefaults: deep link thắng lựa chọn đã nhớ', () => {
  expect(resolveOrderDefaults({
    ...base,
    url: { planId: 'mc-starter', term: '1', location: 'Singapore, SG' },
    saved: { planId: 'mc-pro', term: '12', location: 'Hà Nội, VN' },
  })).toEqual({ planId: 'mc-starter', term: '1', location: 'Singapore, SG' });
});

test('resolveOrderDefaults: không deep link thì dùng lựa chọn đã nhớ', () => {
  expect(resolveOrderDefaults({
    ...base,
    url: {},
    saved: { planId: 'mc-pro', term: '6', location: 'Hà Nội, VN' },
  })).toEqual({ planId: 'mc-pro', term: '6', location: 'Hà Nội, VN' });
});

test('resolveOrderDefaults: lựa chọn nhớ không còn bán/không hợp lệ -> mặc định', () => {
  expect(resolveOrderDefaults({
    ...base,
    url: {},
    saved: { planId: 'gone', term: '99', location: 'Tokyo, JP' },
  })).toEqual({ planId: 'mc-starter', term: '1', location: 'Singapore, SG' });
  expect(resolveOrderDefaults({ planIds: [], locationsByPlan: {}, url: {}, saved: {} }))
    .toEqual({ planId: null, term: '1', location: '' });
});

test('walletFirstChecked: đủ tiền chọn sẵn, thiếu tiền/không tiền thì không', () => {
  expect(walletFirstChecked({ balance: 485_000, total: 99_000, userUnticked: false })).toBe(true);
  expect(walletFirstChecked({ balance: 50_000, total: 99_000, userUnticked: false })).toBe(false);
  expect(walletFirstChecked({ balance: 485_000, total: 0, userUnticked: false })).toBe(false);
});

test('walletFirstChecked: người dùng tự bỏ chọn thì không bật lại', () => {
  expect(walletFirstChecked({ balance: 485_000, total: 99_000, userUnticked: true })).toBe(false);
});

test('rememberedTopupAmount: chỉ trong biên 10k..100tr của server', () => {
  expect(rememberedTopupAmount('200000')).toBe(200_000);
  expect(rememberedTopupAmount('200.000')).toBe(200_000);
  expect(rememberedTopupAmount('5000')).toBeNull();
  expect(rememberedTopupAmount('999999999')).toBeNull();
  expect(rememberedTopupAmount(null)).toBeNull();
});

test('quickRenewMonths + serviceActionHref: kỳ hạn cũ, neo đúng khối', () => {
  expect(quickRenewMonths(3)).toBe(3);
  expect(quickRenewMonths(2)).toBe(1);
  expect(quickRenewMonths(null)).toBe(1);
  expect(serviceActionHref('abc 123', 'renew')).toBe('/customer/services/abc%20123/#gia-han');
  expect(serviceActionHref('abc', 'upgrade')).toBe('/customer/services/abc/#nang-cap');
});

test('shortcutForKey: ? / và g+phím theo khu vực', () => {
  expect(shortcutForKey('?', 'customer', false)).toEqual({ kind: 'help' });
  expect(shortcutForKey('/', 'admin', false)).toEqual({ kind: 'search' });
  expect(shortcutForKey('w', 'customer', true)).toEqual({ kind: 'nav', path: '/customer/wallet/' });
  expect(shortcutForKey('a', 'admin', true)).toEqual({ kind: 'nav', path: '/admin/action-required/' });
  expect(shortcutForKey('a', 'customer', true)).toBeNull();
  expect(shortcutForKey('x', 'customer', false)).toBeNull();
});

test('isTypingTarget: bỏ qua phím tắt khi đang gõ', () => {
  expect(isTypingTarget('INPUT', false)).toBe(true);
  expect(isTypingTarget('textarea', false)).toBe(true);
  expect(isTypingTarget('DIV', true)).toBe(true);
  expect(isTypingTarget('BODY', false)).toBe(false);
});

import {
  checkoutFingerprint,
  createCheckoutIntentTracker,
  createSequenceGuard,
  createSubmitGuard,
  rememberedKey,
  unwrapRemembered,
  wrapRemembered,
  REMEMBERED_TTL_MS,
} from './flow-defaults';

test('M6 sequence guard: only latest coupon response applies', () => {
  const guard = createSequenceGuard();
  const first = guard.next();
  const second = guard.next();
  expect(guard.isCurrent(first)).toBe(false);
  expect(guard.isCurrent(second)).toBe(true);
  guard.invalidate();
  expect(guard.isCurrent(second)).toBe(false);
});

test('M5 submit guard: double submit refused until release', () => {
  const guard = createSubmitGuard();
  expect(guard.tryAcquire()).toBe(true);
  expect(guard.tryAcquire()).toBe(false);
  expect(guard.locked).toBe(true);
  guard.release();
  expect(guard.tryAcquire()).toBe(true);
});

test('L7 remembered: account-scoped keys, expiry, legacy plain rejected', () => {
  expect(rememberedKey('mica_order_game', 7)).toBe('mica_order_game_a7');
  expect(rememberedKey('mica_order_game', null)).toBe('mica_order_game_anon');
  const now = 1_700_000_000_000;
  const wrapped = wrapRemembered('{"term":"12"}', now);
  expect(unwrapRemembered(wrapped, now + 1000)).toBe('{"term":"12"}');
  expect(unwrapRemembered(wrapped, now + REMEMBERED_TTL_MS + 1)).toBeNull();
  expect(unwrapRemembered('{"term":"12"}', now)).toBeNull();
  expect(unwrapRemembered('200000', now)).toBeNull();
  expect(unwrapRemembered(null, now)).toBeNull();
});

import { shouldIgnoreShortcut } from './flow-defaults';

test('L6 shouldIgnoreShortcut: modal/IME/repeat/interactive focus', () => {
  const base = { tagName: 'BODY', isContentEditable: false };
  expect(shouldIgnoreShortcut(base)).toBe(false);
  expect(shouldIgnoreShortcut({ ...base, modalOpen: true })).toBe(true);
  expect(shouldIgnoreShortcut({ ...base, isComposing: true })).toBe(true);
  expect(shouldIgnoreShortcut({ ...base, repeat: true })).toBe(true);
  expect(shouldIgnoreShortcut({ tagName: 'BUTTON', isContentEditable: false })).toBe(true);
  expect(shouldIgnoreShortcut({ tagName: 'A', isContentEditable: false })).toBe(true);
  expect(shouldIgnoreShortcut({ tagName: 'INPUT', isContentEditable: false })).toBe(true);
  expect(shortcutForKey('d', 'panel', true)).toEqual({ kind: 'nav', path: '/panel/' });
});

test('M6 checkout key: stable per intent, rotates on changed intent after attempt', () => {
  let seq = 0;
  const mint = () => `key-${++seq}`;
  const tracker = createCheckoutIntentTracker();
  const intentA = checkoutFingerprint({ plan: 'a', term: '1', coupon: '' });
  const intentB = checkoutFingerprint({ coupon: '', term: '3', plan: 'a' });
  // Before any attempt, edits never rotate.
  expect(tracker.keyFor(intentB, 'key-0', mint)).toBe('key-0');
  tracker.noteAttempt(intentA, 'key-0');
  // Same intent (bfcache back, totals sync): replay key.
  expect(tracker.keyFor(intentA, 'key-0', mint)).toBe('key-0');
  // Changed intent after attempt: fresh key, remembered per intent.
  expect(tracker.keyFor(intentB, 'key-0', mint)).toBe('key-1');
  expect(tracker.keyFor(intentB, 'key-1', mint)).toBe('key-1');
  // Reverting restores the original key (replay, not duplicate).
  expect(tracker.keyFor(intentA, 'key-1', mint)).toBe('key-0');
  expect(tracker.attempted).toBe(true);
});
