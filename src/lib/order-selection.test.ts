import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { quotaCheckoutState, resolveOrderSelection } from './order-selection';

const groups = {
  hosting: ['web-basic', 'web-pro'],
  vps: ['vps-2g'],
  game: ['mc-starter', 'mc-survival-pro'],
  code: ['code-discord-bot-node-standard'],
};
const base = { groups, defaultType: 'hosting' as const, vpsEnabled: false };

test('plan deep link without type infers the plan tab (M4 repro A)', () => {
  expect(resolveOrderSelection({ ...base, requestedType: '', requestedPlanId: 'mc-survival-pro' }))
    .toEqual({ planType: 'game', planId: 'mc-survival-pro', notice: 'type-inferred' });
});

test('plan in another tab switches tab and says so', () => {
  expect(resolveOrderSelection({ ...base, requestedType: 'hosting', requestedPlanId: 'mc-starter' }))
    .toEqual({ planType: 'game', planId: 'mc-starter', notice: 'type-switched' });
});

test('matching type+plan is preserved silently (game CTA happy path)', () => {
  expect(resolveOrderSelection({ ...base, requestedType: 'game', requestedPlanId: 'mc-starter' }))
    .toEqual({ planType: 'game', planId: 'mc-starter', notice: 'none' });
});

test('unknown/draft plan falls back with an explicit notice (M4 repro B)', () => {
  expect(resolveOrderSelection({
    ...base,
    requestedType: 'game',
    requestedPlanId: 'game-minecraft-paper-smp-nho-2-5-nguoi',
  })).toEqual({ planType: 'game', planId: 'mc-starter', notice: 'plan-unavailable' });
});

test('no params keeps default tab and first plan', () => {
  expect(resolveOrderSelection({ ...base, requestedType: '', requestedPlanId: '' }))
    .toEqual({ planType: 'hosting', planId: 'web-basic', notice: 'none' });
});

test('vps plan is not selectable while vps is disabled', () => {
  expect(resolveOrderSelection({ ...base, requestedType: 'vps', requestedPlanId: 'vps-2g' }))
    .toEqual({ planType: 'hosting', planId: 'web-basic', notice: 'plan-unavailable' });
  expect(resolveOrderSelection({ ...base, vpsEnabled: true, requestedType: '', requestedPlanId: 'vps-2g' }))
    .toEqual({ planType: 'vps', planId: 'vps-2g', notice: 'type-inferred' });
});

test('empty tab yields no plan', () => {
  expect(resolveOrderSelection({
    ...base,
    groups: { hosting: [], vps: [], game: [], code: [] },
    requestedType: 'game',
    requestedPlanId: '',
  })).toEqual({ planType: 'game', planId: null, notice: 'none' });
});

test('quota-full blocks checkout even when wallet could pay (M1)', () => {
  expect(quotaCheckoutState({ quotaFull: true, checkoutAvailable: true, canPayWallet: true }))
    .toEqual({ blocked: true, reason: 'quota-full' });
});

test('checkout paused still allows wallet payment', () => {
  expect(quotaCheckoutState({ quotaFull: false, checkoutAvailable: false, canPayWallet: true }))
    .toEqual({ blocked: false, reason: null });
  expect(quotaCheckoutState({ quotaFull: false, checkoutAvailable: false, canPayWallet: false }))
    .toEqual({ blocked: true, reason: 'checkout-paused' });
  expect(quotaCheckoutState({ quotaFull: false, checkoutAvailable: true, canPayWallet: false }))
    .toEqual({ blocked: false, reason: null });
});
