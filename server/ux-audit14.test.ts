import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const customerOrder = read('src/components/CustomerWorkspace.astro');
const publicOrder = read('src/pages/order/index.astro');
const sr = read('src/components/SessionRental.astro');
const joinPage = read('src/pages/customer/sessions/join/[code].astro');
const guestPage = read('src/pages/sessions/guest/[token]/index.astro');
const codePage = read('src/pages/code/index.astro');
const sessionRental = read('server/session-rental.ts');
const surfacesVi = read('src/lib/locales/surfaces-vi.ts');
const surfacesEn = read('src/lib/locales/surfaces-en.ts');

// Ux14 (2026-12-27): network / location / order / session buying path.
// The logged-in checkout (the form that actually takes money) had no
// ping/DDoS disclosure at all; sold-out locations stayed selectable on
// the public order page and after a plan switch in the customer order;
// session create/bundle never showed or let the host choose the
// location (silently locations[0]); join/guest friends paid a share
// with no location/ping/DDoS line; the mobile sticky checkout showed
// only the price while one tap paid; the code page repeated the DDoS
// non-promise twice in one paragraph.
describe('ux audit 14: network/location/order/session buying path', () => {
  test('M1 customer checkout discloses ping/DDoS before submit; public hosting/vps disclose DDoS', () => {
    expect(customerOrder).toContain('data-order-network-note');
    expect(customerOrder).toContain('pingShort');
    expect(customerOrder).toContain('ddosShort');
    // Note sits before the checkout submit button in the summary form.
    expect(customerOrder.indexOf('data-order-network-note'))
      .toBeLessThan(customerOrder.indexOf('data-checkout-submit'));
    // Public order: game/code keep ping+DDoS, other types still get DDoS.
    expect(publicOrder).toContain('pc.ddosShort');
    expect(publicOrder).not.toContain(
      "{(planType === 'game' || planType === 'code') && <p><Icon name=\"mica-network\"",
    );
  });

  test('M2 location stock labels/disabled survive plan switches and exist on public order', () => {
    expect(customerOrder).toContain('data-plan-location-remaining');
    expect(customerOrder).toContain('option.disabled = remaining === 0');
    expect(publicOrder).toContain('data-location-remaining');
    expect(publicOrder).toContain('opt.disabled = remaining === 0');
    expect(publicOrder).toContain('outOfStock');
  });

  test('M3 session create/bundle show and send the chosen location, note before submit', () => {
    expect(sr).toContain('data-sr-location');
    expect(sr).toContain('data-sr-bundle-location');
    expect(sr).toContain('data-locations={JSON.stringify(product.locations)}');
    expect(sr).toContain("location: String(data.get('location') ?? '')");
    // Create-form network note renders before the create submit button.
    const createNote = sr.indexOf('data-sr-network-note');
    const createSubmit = sr.indexOf('t.createSubmit');
    expect(createNote).toBeGreaterThan(-1);
    expect(createNote).toBeLessThan(createSubmit);
    // Bundle buy form carries the same disclosure before its submit.
    expect(sr).toContain('data-sr-bundle-network-note');
    // Session picker shares the order pages' per-location stock truth.
    expect(sessionRental).toContain('location_remaining');
    expect(sr).toContain('data-location-remaining={JSON.stringify(product.location_remaining ?? {})}');
    expect(sr.indexOf('data-sr-bundle-network-note'))
      .toBeLessThan(sr.indexOf('t.bundleBuy,'));
  });

  test('M4 join preview and guest page name the location and network truth before paying', () => {
    expect(sr).toContain('preview.session.location');
    expect(joinPage).toContain('preview.session.location');
    expect(joinPage).toContain('pingShort');
    expect(sr).toContain('data-sr-join-network-note');
    // Guest view carries the session location; page renders it + note.
    expect(sessionRental).toContain('location: session.location');
    expect(guestPage).toContain('view.location');
    expect(guestPage).toContain('pingShort');
    expect(surfacesVi).toContain('joinLocation:');
    expect(surfacesEn).toContain('joinLocation:');
  });

  test('M5 mobile sticky checkout bars name the selected location', () => {
    expect(customerOrder).toContain('data-mobile-location');
    expect(publicOrder).toContain('data-pub-sticky-location');
  });

  test('M6 code page states the DDoS non-promise once (locationNote carries it + egress)', () => {
    expect(codePage).not.toContain('ddosShort');
    expect(surfacesVi).toContain('Chưa gồm lớp chống DDoS riêng: lưu lượng trả lời');
    expect(surfacesEn).toContain('No dedicated DDoS-protection layer is included yet: response traffic');
  });
});
