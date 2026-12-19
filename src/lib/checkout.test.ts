import { expect, test } from 'bun:test';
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
