import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const shop = read('server/shop.ts');
const customer = read('src/components/CustomerWorkspace.astro');
const hosting = read('src/components/HostingPanel.astro');
const gamePanel = read('src/components/GameServerPanel.astro');
const vi = read('src/lib/locales/customer-vi.ts');
const en = read('src/lib/locales/customer-en.ts');

// Ux12 (2026-12-27): upgrade / renewal / service detail. The renewal
// form showed no price and always defaulted to +1 month because
// term_months/monthly_price were never selected; ineligible services
// (pay-by-play, session, free, licensing-held) were offered a monthly
// renewal the billing core refuses; the closed upgrade select hid
// the prorated price on mobile; row-menu anchors landed nowhere.
describe('ux audit 12: upgrade / renewal / service detail', () => {
  test('M1 renewal term and price come from the order row', () => {
    expect(shop).toContain('o.term_months, o.monthly_price, o.product_id AS order_product_id');
    expect(customer).toContain('currency(renewPrice(service, 3))');
    expect(hosting).toContain('fmtVnd(renewPrice(3))');
    expect(customer).toContain('canQuickRenew(item)');
    expect(customer).toContain('currency(renewPrice(item, renewTerm(item)))');
    expect(customer).not.toContain('selected={service.term_months === 1}');
    expect(hosting).not.toContain('selected={service.term_months === 1}');
  });

  test('M2 ineligible renewal is a plain note, not a live form', () => {
    expect(shop).toContain("renewal_blocked?: 'session' | 'pay_by_play' | 'free' | 'licensing' | 'provisioning' | null");
    // Bughunt39: same eligibility, batched instead of per-service queries.
    expect(shop).toContain('sessionServiceIds.has(service.id)');
    expect(shop).toContain('payByPlayServiceIds.has(service.id)');
    expect(customer).toContain('renewBlockedText(service)');
    expect(hosting).toContain('{renewBlockedText}');
    for (const key of ['renewBlockedPayByPlay', 'renewBlockedSession', 'renewBlockedFree', 'renewBlockedLicensing']) {
      expect(vi).toContain(key);
      expect(en).toContain(key);
    }
    // Suspended services can renew (billing core allows active|suspended).
    expect(customer).toContain("['active', 'suspended'].includes(service.status)");
    expect(hosting).toContain("['active', 'suspended'].includes(service.status)");
  });

  test('M3 upgrade price stays visible; checkout-off disables upgrade too', () => {
    expect(customer).toContain('data-upgrade-summary');
    expect(hosting).toContain('data-upgrade-summary');
    expect(customer).toContain('data-summary={upgradeSummary(opt)}');
    expect(hosting).toContain('data-summary={upgradeSummary(opt)}');
    expect(customer).toContain('disabled={!checkoutAvailable || Boolean(service.open_upgrade_invoice?.payment_pending)}><Icon name="upgrade" />');
    expect(hosting).toContain('disabled={!checkoutAvailable}');
    // Free-expired is a full first term, not a prorated difference.
    expect(customer).toContain('opt.freeExpired ? c.services.upgradeSummaryFirstTerm');
    expect(hosting).toContain('opt.freeExpired ? c.services.upgradeSummaryFirstTerm');
  });

  test('M4 row-menu and panel anchors land on real sections', () => {
    expect(customer).toContain('?tab=billing#nang-cap');
    expect(customer).toContain('?tab=billing#auto-renew');
    expect(customer).toContain('?tab=settings#delete');
    expect(hosting).toContain('id="nang-cap"');
    expect(hosting).not.toContain('id="upgrade"');
    expect(customer).not.toContain('#auto-renew`}>{c.services.rowCancelRenew}');
    expect(gamePanel).toContain('/#gia-han`');
    expect(gamePanel).not.toContain('?tab=billing`');
    // Non-web delete goes to a support request, not a dead anchor.
    expect(customer).toContain('Request delete service');
  });

  test('M5 detail title is the customer display name; hosting buttons 44px mobile', () => {
    expect(customer).toContain('<h2>{service.display_name || service.product_name}</h2>');
    expect(hosting).toContain('.hp-btn { min-height: 44px; }');
    expect(hosting).toContain("shopError === 'renewal-exists'");
  });
});
