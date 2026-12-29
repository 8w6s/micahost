import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getMessages } from '../src/lib/i18n';
import { ALL_CODE_TIERS, codeEgressForTierId } from './code-hosting';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Ux19 (2026-12-27): bandwidth/egress truth at choice points + panel.
// Comp20/hunt53 published the model (game: no per-plan GB cap, shared
// node, provider may throttle, port speed only when stated; code:
// per-tier egress caps, 80% warn, >100% throttle/stop) at FAQ/terms/
// order/games/code/matrix/upgrade — but session create/bundle/join/
// detail/guest, recipe use, plan cards, the custom builder and renewal
// never repeated it, code choice points hid the chosen tier's own
// egress numbers (order network column read "not published", upgrade
// options showed cpu/ram/disk only, compare table omitted Free), and
// the panel egress card explained 80/100% consequences only after the
// warn fired.
describe('ux audit 19: bandwidth/egress truth at the choice point', () => {
  test('session, guest and recipe surfaces carry the bandwidth note', () => {
    const session = read('src/components/SessionRental.astro');
    // create + bundle + detail + join
    expect(session.split('pricingCompare.bandwidthShort').length - 1).toBeGreaterThanOrEqual(4);
    expect(read('src/pages/sessions/guest/[token]/index.astro')).toContain('data-guest-bandwidth-note');
    expect(read('src/components/EggRecipes.astro')).toContain('data-er-bandwidth-note');
  });

  test('plan cards: game bandwidth tag, code egress numbers incl. Free', () => {
    const card = read('src/components/PlanCard.astro');
    expect(card).toContain('pc.bandwidthStickyTag');
    expect(card).toContain('data-plan-egress');
    expect(card).toContain('codeEgressForTierId(plan.provision_config?.codeTier)');
  });

  test('codeEgressForTierId is exact per tier, no fallback tier', () => {
    for (const tier of ALL_CODE_TIERS) {
      expect(codeEgressForTierId(tier.id)).toEqual({
        mbps: tier.egressMbps,
        quotaGb: tier.egressQuotaGbPerMonth,
      });
    }
    expect(codeEgressForTierId('free')).toEqual({ mbps: 2, quotaGb: 10 });
    expect(codeEgressForTierId(undefined)).toBeNull();
    expect(codeEgressForTierId('nope')).toBeNull();
  });

  test('order choice points show the chosen code tier egress, not "not published"', () => {
    const workspace = read('src/components/CustomerWorkspace.astro');
    expect(workspace).toContain('const planNetworkLabel');
    expect(workspace).toContain('data-plan-network={planNetworkLabel(plan)}');
    expect(workspace).toContain('<dd data-summary-network>{planNetworkLabel(currentPlan)}</dd>');
    expect(workspace).toContain('data-custom-bandwidth-note');
    expect(workspace).toContain('data-renewal-bandwidth-note');
    const order = read('src/pages/order/index.astro');
    expect(order).toContain('data-pub-plan-egress');
    expect(order).toContain('data-pub-plan-bandwidth');
    expect(order).toContain('data-pub-sticky-bandwidth-tag');
  });

  test('upgrade options carry target egress from the tier table', () => {
    const shop = read('server/shop.ts');
    expect(shop).toContain('egressMbps: codeEgressForTierId(plan.provision_config?.codeTier)?.mbps ?? null');
    const workspace = read('src/components/CustomerWorkspace.astro');
    expect(workspace).toContain('opt.egressMbps');
    expect(workspace).toContain('data-upgrade-bandwidth-note');
  });

  test('code compare table includes the Free tier column', () => {
    const code = read('src/pages/code/index.astro');
    expect(code).toContain('<th scope="col">{FREE_CODE_TIER.name}</th>');
    expect(code).toContain('<td>{FREE_CODE_TIER.egressMbps} Mbps</td>');
    expect(code).toContain('<td>{FREE_CODE_TIER.egressQuotaGbPerMonth} GB</td>');
    expect(code).not.toContain('colspan="4"');
  });

  test('panel egress card explains 80/100% before the warn, outbound-only cap', () => {
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain('data-egress-ok-note');
    expect(panel).toContain('data-egress-upgrade-link');
    for (const lang of ['vi', 'en'] as const) {
      const g = getMessages(lang).panel.game;
      expect(g.egressOkNote).toContain('80%');
      expect(g.egressOkNote).toContain('100%');
      expect(g.egressOkNote).toContain('1 Mbps');
      expect(g.egressUpgradeLink.length).toBeGreaterThan(10);
    }
    expect(getMessages('vi').panel.game.egressDesc).toContain('không tính vào trần');
    expect(getMessages('en').panel.game.egressDesc).toContain('do not count toward it');
  });

  test('no surface promises unlimited bandwidth or a port speed', () => {
    for (const lang of ['vi', 'en'] as const) {
      const pc = getMessages(lang).surfaces.pricingCompare;
      expect(pc.bandwidthShort).not.toMatch(/unlimited bandwidth|1 ?Gbps/i);
      expect(pc.codeBandwidthShort).toContain('80%');
      expect(pc.codeBandwidthShort).toContain('1 Mbps');
    }
  });
});
