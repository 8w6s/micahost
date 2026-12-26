import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { safeCheckoutDestination } from './checkout';

test('keeps supported checkout options and normalizes the destination', () => {
  expect(safeCheckoutDestination('/khach-hang/mua-server?loai=vps&goi=basic&ky=3&location=Tokyo'))
    .toBe('/customer/order/?type=vps&plan=basic&term=3&location=Tokyo');
});

test('rejects destinations and query parameters outside checkout', () => {
  expect(safeCheckoutDestination('https://attacker.test/customer/order/')).toBe('');
  expect(safeCheckoutDestination('//attacker.test/customer/order/')).toBe('');
  expect(safeCheckoutDestination('/customer/order/../admin/')).toBe('');
  expect(safeCheckoutDestination('/customer/order/?return=https://attacker.test')).toBe('');
  expect(safeCheckoutDestination('/customer/order/?type=vps&loai=hosting')).toBe('');
});

test('keeps session invite links through login, rejects lookalikes', () => {
  expect(safeCheckoutDestination('/customer/sessions/join/AB3K9XYZ/'))
    .toBe('/customer/sessions/join/AB3K9XYZ/');
  expect(safeCheckoutDestination('/customer/sessions/join/AB3K9XYZ')).toBe('/customer/sessions/join/AB3K9XYZ/');
  expect(safeCheckoutDestination('/customer/sessions/join/AB3K9XYZ/?x=1')).toBe('');
  expect(safeCheckoutDestination('/customer/sessions/join/../../admin/')).toBe('');
});

test('L5: type=code checkout return survives login allowlist', () => {
  expect(safeCheckoutDestination('/customer/order/?type=code&plan=discord-bot&term=1'))
    .toBe('/customer/order/?type=code&plan=discord-bot&term=1');
});

test('hunt16: promised auth returns survive login (order/games/invoice/session/code/recipe)', () => {
  expect(safeCheckoutDestination('/order/?type=game&plan=mc-4gb')).toBe('/order/?type=game&plan=mc-4gb');
  expect(safeCheckoutDestination('/games/minecraft/')).toBe('/games/minecraft/');
  expect(safeCheckoutDestination('/games/minecraft/#presets')).toBe('/games/minecraft/#presets');
  expect(safeCheckoutDestination('/customer/invoices/')).toBe('/customer/invoices/');
  expect(safeCheckoutDestination('/customer/invoices/123e4567-e89b-12d3-a456-426614174000/'))
    .toBe('/customer/invoices/123e4567-e89b-12d3-a456-426614174000/');
  expect(safeCheckoutDestination('/customer/sessions/')).toBe('/customer/sessions/');
  expect(safeCheckoutDestination('/customer/sessions/123e4567-e89b-12d3-a456-426614174000/'))
    .toBe('/customer/sessions/123e4567-e89b-12d3-a456-426614174000/');
  expect(safeCheckoutDestination('/code/#egg')).toBe('/code/#egg');
  expect(safeCheckoutDestination('/recipes/123e4567-e89b-12d3-a456-426614174000/?version=2'))
    .toBe('/recipes/123e4567-e89b-12d3-a456-426614174000/?version=2');
  // Lookalikes / open-redirect shapes stay rejected.
  expect(safeCheckoutDestination('//attacker.test/games/minecraft/')).toBe('');
  expect(safeCheckoutDestination('/\\attacker.test/games/minecraft/')).toBe('');
  expect(safeCheckoutDestination('/games/../admin/')).toBe('');
  expect(safeCheckoutDestination('/games/minecraft/?next=https://attacker.test')).toBe('');
  expect(safeCheckoutDestination('/customer/invoices/../../admin/')).toBe('');
  expect(safeCheckoutDestination('/admin/')).toBe('');
});
