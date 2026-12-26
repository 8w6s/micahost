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
  expect(safeCheckoutDestination('/customer/sessions/')).toBe('');
});

test('L5: type=code checkout return survives login allowlist', () => {
  expect(safeCheckoutDestination('/customer/order/?type=code&plan=discord-bot&term=1'))
    .toBe('/customer/order/?type=code&plan=discord-bot&term=1');
});
