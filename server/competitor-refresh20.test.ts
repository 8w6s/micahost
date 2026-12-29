import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp20 (2026-12-27): bandwidth / traffic quota / fair-use truth.
// Competitors headline port speed and unlimited traffic: BisectHosting
// is reported with unlimited bandwidth (crawl 1 day), Shockbyte with a
// 1Gbps network port (crawl 4 days), Apex with gigabit connections
// (crawl 4 days); Vietnam-facing plans print "Bandwidth Unlimited"
// with a 1Gbps uplink (Web2M, crawl 2 hours) or unlimited data
// transfer on every Minecraft plan (VinaHost, crawl 2 hours).
// Micahost truth today: game plans carry no per-plan traffic cap and
// no per-GB overage billing exists in code, but the node connection
// is shared and the infrastructure provider can quota/throttle the
// whole node outbound (OVH APAC dedicated: outbound quota, then
// throttling, crawl 4 days) — so "unlimited" would be false, and no
// port speed is verified/published per plan (network_spec is blank
// by default, shown as "Not published"). Code/bot plans do have real
// per-plan egress caps (rate + monthly quota, 80% warn, 100%
// throttle to 1 Mbps when node shaping is applied, else stop).
// Mismatch fixed: the admin OVH-plan apply button auto-filled the
// customer-facing network_spec with curated "… Unmetered" reference
// figures (APAC datacenters included, where a quota applies).
// Fix within feature freeze: publish the plain model in FAQ/terms/
// buying notes/panel, stop the auto-fill, drop "Unmetered" from the
// curated reference labels. No unlimited/port-speed promise added.
describe('competitor-refresh20 bandwidth truth is public and true', () => {
  test('logic behind the published bandwidth model exists', () => {
    // Code/bot egress caps are real per-tier numbers.
    const code = read('server/code-hosting.ts');
    expect(code).toContain('egressMbps: 2, egressQuotaGbPerMonth: 10');
    expect(code).toContain('egressMbps: 5, egressQuotaGbPerMonth: 50');
    expect(code).toContain('egressMbps: 50, egressQuotaGbPerMonth: 600');
    expect(code).toContain("percent >= 100 ? 'exceeded' : percent >= 80 ? 'warn'");
    const abuse = read('server/code-abuse.ts');
    expect(abuse).toContain('EGRESS_THROTTLE_FLOOR_MBPS = 1');
    // Shaping is flag-gated on the node, so copy must keep the
    // throttle-or-stop wording instead of promising throttling.
    expect(read('agent/agent.ts')).toContain(
      "egressShaping: process.env.MICA_AGENT_EGRESS_SHAPING === '1'",
    );
    // Game plans: network_spec is admin-entered text, blank by
    // default, rendered as unpublished — no invented port speed.
    expect(read('server/accounts.ts')).toContain(
      "network_spec TEXT NOT NULL DEFAULT ''",
    );
    expect(read('src/components/CustomerWorkspace.astro')).toContain(
      'plan.network_spec || c.order.specUnpublished',
    );
    // The OVH reference figures no longer claim unmetered traffic,
    // and applying an OVH plan no longer auto-fills network_spec.
    expect(read('server/ovhcloud.ts')).not.toContain('Unmetered');
    const admin = read('src/components/AdminCommerce.astro');
    expect(admin).not.toContain('netInput.value = plan.bandwidth');
    expect(admin).toContain("if (netInput) netInput.value = '';");
    // No generated surface promises unlimited bandwidth/traffic.
    for (const rel of [
      'src/lib/locales/vi.ts',
      'src/lib/locales/en.ts',
      'src/lib/locales/surfaces-vi.ts',
      'src/lib/locales/surfaces-en.ts',
      'src/lib/locales/legal-vi.ts',
      'src/lib/locales/legal-en.ts',
    ]) {
      const text = read(rel).toLowerCase();
      expect(text).not.toContain('unlimited bandwidth');
      expect(text).not.toContain('unlimited traffic');
      expect(text).not.toContain('băng thông không giới hạn');
      expect(text).not.toContain('lưu lượng không giới hạn');
    }
  });

  test('home FAQ publishes bandwidth/fair-use truth in VI and EN', () => {
    const vi = read('src/lib/locales/vi.ts');
    expect(vi).toContain('không bán trần lưu lượng theo gói và Micahost không tính phí vượt lưu lượng theo GB');
    expect(vi).toContain('băng thông không phải không giới hạn');
    expect(vi).toContain('quota lưu lượng ra cho cả node và bóp băng thông của node khi vượt quota');
    expect(vi).toContain('chỉ công bố tốc độ cổng (ví dụ 1 Gbps) khi trang gói ghi rõ');
    expect(vi).toContain('Free 2 Mbps và 10 GB/tháng; gói trả tiền 5–50 Mbps và 50–600 GB/tháng');
    expect(vi).toContain('vượt 100% thì tốc độ egress bị bóp xuống 1 Mbps tới kỳ sau nếu node đã bật giới hạn tốc độ');
    const en = read('src/lib/locales/en.ts');
    expect(en).toContain('not sold with a per-plan traffic cap and Micahost does not charge per-GB traffic overage');
    expect(en).toContain('Bandwidth is still not unlimited');
    expect(en).toContain('outbound traffic quota for the whole node and throttle the node past that quota');
    expect(en).toContain('only publishes a port speed (for example 1 Gbps) when the plan page states it explicitly');
    expect(en).toContain('Free 2 Mbps and 10 GB/month; paid plans 5–50 Mbps and 50–600 GB/month');
    expect(en).toContain('past 100% the egress speed is throttled to 1 Mbps until the next period when node rate shaping is enabled');
    expect((read('src/pages/index.astro') + read('src/components/FaqSection.astro'))).toContain('[m.landing.faq.q11, m.landing.faq.a11]');
  });

  test('terms and buying surfaces publish the same model in VI and EN', () => {
    const vi = read('src/lib/locales/legal-vi.ts');
    expect(vi).toContain('Băng thông và lưu lượng (server game và code/tool)');
    expect(vi).toContain('không bán trần lưu lượng theo gói và Micahost không tính phí vượt lưu lượng theo GB, nhưng băng thông không phải không giới hạn');
    expect(vi).toContain('không công bố tốc độ cổng theo gói trừ khi trang gói ghi rõ');
    expect(vi).toContain('Free 2 Mbps và 10 GB/tháng; gói trả tiền 5–50 Mbps và 50–600 GB/tháng');
    const en = read('src/lib/locales/legal-en.ts');
    expect(en).toContain('Bandwidth and traffic (game servers and code/tool services)');
    expect(en).toContain('not sold with a per-plan traffic cap and Micahost does not charge per-GB traffic overage, but bandwidth is not unlimited');
    expect(en).toContain('does not publish a port speed per plan unless the plan page states it');
    expect(en).toContain('Free 2 Mbps and 10 GB/month; paid plans 5–50 Mbps and 50–600 GB/month');
    // Buying-choice notes wired on order, customer order/upgrade,
    // catalog matrix, games and code pages, plus the panel row.
    for (const rel of [
      'src/pages/order/index.astro',
      'src/components/CustomerWorkspace.astro',
      'src/components/CatalogCompareMatrix.astro',
    ]) {
      expect(read(rel)).toContain('bandwidthShort');
      expect(read(rel)).toContain('codeBandwidthShort');
    }
    expect(read('src/pages/games/index.astro')).toContain('data-games-bandwidth-note');
    expect(read('src/pages/games/[slug].astro')).toContain('data-game-bandwidth-note');
    expect(read('src/pages/code/index.astro')).toContain('data-code-bandwidth-note');
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain('No per-plan traffic cap and no per-GB overage charge, but not unlimited');
    expect(panel).toContain('Không có trần lưu lượng theo gói và không tính phí vượt theo GB, nhưng không phải không giới hạn');
    const surfacesVi = read('src/lib/locales/surfaces-vi.ts');
    expect(surfacesVi).toContain('gói game không có trần lưu lượng theo gói và không tính phí vượt theo GB, nhưng không phải không giới hạn');
    const surfacesEn = read('src/lib/locales/surfaces-en.ts');
    expect(surfacesEn).toContain('game plans have no per-plan traffic cap and no per-GB overage charge, but bandwidth is not unlimited');
  });
});
