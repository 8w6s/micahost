import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertPlanSpecTruth } from './pricing';
import { ALL_CODE_TIERS, evaluateEgressUsage } from './code-hosting';
import { nftRules, planNetwork } from '../agent/youki-network';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Bughunt53 (2026-12-27): adversarial hunt on comp20 bandwidth truth.
// Findings fixed: (1) network_spec was free text with no publish
// guard — a game plan could open for sale claiming any port speed
// (or "unlimited") with no pinned node, unlike the cpu_group model
// claim; (2) panel bandwidth row + FAQ + short notes said "no port
// speed published" unconditionally, contradicting a plan page that
// does state network_spec, and the panel never showed the spec;
// (3) panel 80% egress warning promised throttling to 1 Mbps even
// when node shaping is off (default), where the sweep stops the
// container instead; (4) code summary omitted the Free egress cap
// next to the paid range; (5) admin OVH apply auto-filled the disk
// drive type ("75 GB NVMe") and shipped the reference bandwidth in
// the editor JSON; (6) youki nft egress limit used mbytes/second
// for an Mbps value (8x the sold rate if ever wired); (7) seeded
// code drafts kept stale egress figures in use_case after a tier
// change (only provision_config refreshed).
describe('bughunt53 bandwidth truth', () => {
  const base = { name: 'Game 4GB', cpu: '2 vCPU', ram: '4 GB', disk: '50 GB', panelType: 'game' };

  test('network_spec port-speed claim needs a pinned node (cpu_group parity)', () => {
    expect(() => assertPlanSpecTruth({ ...base, networkSpec: '1 Gbps' })).toThrow(/ghim node/);
    expect(() => assertPlanSpecTruth({
      ...base, networkSpec: '1 Gbps', infraNodeId: 'node-1',
    })).not.toThrow();
    expect(() => assertPlanSpecTruth({ ...base, networkSpec: '' })).not.toThrow();
    // VPS is the ordered machine's hardware, exempt like cpu_group.
    expect(() => assertPlanSpecTruth({
      ...base, panelType: 'vps', networkSpec: '1 Gbps',
    })).not.toThrow();
  });

  test('unlimited traffic can never be published, any field, any type', () => {
    for (const networkSpec of ['1 Gbps Unmetered', 'Unlimited', 'Không giới hạn']) {
      expect(() => assertPlanSpecTruth({
        ...base, networkSpec, infraNodeId: 'node-1',
      })).toThrow(/không giới hạn/);
      expect(() => assertPlanSpecTruth({
        ...base, panelType: 'vps', networkSpec,
      })).toThrow(/không giới hạn/);
    }
    expect(() => assertPlanSpecTruth({
      ...base, useCase: 'Bandwidth Unlimited cho mọi server',
    })).toThrow(/không giới hạn/);
    expect(() => assertPlanSpecTruth({
      ...base, name: 'Game lưu lượng không giới hạn',
    })).toThrow(/không giới hạn/);
    // Honest copy and unrelated "unlimited" uses still publish.
    expect(() => assertPlanSpecTruth({
      ...base, useCase: 'Không trần lưu lượng theo gói, băng thông node dùng chung',
    })).not.toThrow();
  });

  test('publish paths wire the guard with network_spec + use_case', () => {
    expect(read('server/shop.ts')).toContain('networkSpec, useCase });');
    const publish = read('server/publish.ts');
    expect(publish).toContain('networkSpec: row.network_spec');
    expect(publish).toContain('useCase: row.use_case');
  });

  test('panel bandwidth row states the published spec when set', () => {
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain('service?.network_spec?.trim()');
    expect(panel).toContain('Thông số mạng đã công bố của gói này:');
    expect(panel).toContain('Published network spec for this plan:');
    expect(panel).toContain('Gói này chưa công bố tốc độ cổng');
    // Loaders actually join the spec from the ordered product.
    const shop = read('server/shop.ts');
    expect(shop.match(/COALESCE\(cp\.network_spec, ''\) AS network_spec/g)?.length)
      .toBeGreaterThanOrEqual(3);
  });

  test('public copy is conditional about port speed, VI and EN', () => {
    for (const rel of ['src/lib/locales/surfaces-vi.ts', 'src/lib/locales/vi.ts']) {
      const text = read(rel);
      expect(text).not.toContain('Chưa công bố tốc độ cổng theo gói');
      expect(text).not.toContain('chưa công bố tốc độ cổng (ví dụ 1 Gbps) theo gói');
    }
    for (const rel of ['src/lib/locales/surfaces-en.ts', 'src/lib/locales/en.ts']) {
      const text = read(rel);
      expect(text).not.toContain('No port speed is published per plan');
      expect(text).not.toContain('does not publish a port speed (for example 1 Gbps) per plan');
    }
    expect(read('src/lib/locales/surfaces-vi.ts'))
      .toContain('Tốc độ cổng chỉ được công bố khi trang gói ghi rõ');
    expect(read('src/lib/locales/surfaces-en.ts'))
      .toContain('A port speed is only published when the plan page states it explicitly');
  });

  test('egress warn copy matches shaping-off stop behavior', () => {
    // Shaping is flag-gated, default off; the sweep stops instead.
    expect(read('agent/agent.ts')).toContain(
      "egressShaping: process.env.MICA_AGENT_EGRESS_SHAPING === '1'");
    expect(read('server/code-abuse.ts')).toContain("kind: 'egress-exceeded'");
    const vi = read('src/lib/locales/panel-vi.ts');
    const en = read('src/lib/locales/panel-en.ts');
    expect(vi).toContain('nếu node đã bật giới hạn tốc độ; chưa bật thì container có thể bị dừng');
    expect(en).toContain('when node rate shaping is enabled; when it is not enabled yet, the container may be stopped');
    expect(vi).not.toContain('giám sát theo phút vẫn áp trần egress');
    // Internal evaluator action string is conditional too.
    const tier = ALL_CODE_TIERS[0];
    const exceeded = evaluateEgressUsage({
      txBytesThisPeriod: tier.egressQuotaGbPerMonth * 1024 ** 3, tier,
    });
    expect(exceeded.verdict).toBe('exceeded');
    expect(exceeded.action).toContain('nếu node bật shaping, chưa bật thì dừng container');
  });

  test('code summary states the Free egress cap next to the paid range', () => {
    const free = ALL_CODE_TIERS[0];
    expect(free.id).toBe('free');
    expect(read('src/lib/locales/surfaces-vi.ts')).toContain(
      `Free 256MB, egress ${free.egressMbps} Mbps, trần ${free.egressQuotaGbPerMonth} GB/tháng`);
    expect(read('src/lib/locales/surfaces-en.ts')).toContain(
      `Free 256MB, egress ${free.egressMbps} Mbps, ${free.egressQuotaGbPerMonth} GB/month quota`);
    // Every tier figure in the short note matches the tier table.
    const paid = ALL_CODE_TIERS.slice(1);
    const range = `${paid[0].egressMbps}–${paid[paid.length - 1].egressMbps} Mbps`;
    expect(read('src/lib/locales/surfaces-vi.ts')).toContain(range);
    expect(read('src/lib/locales/surfaces-en.ts')).toContain(range);
  });

  test('admin OVH apply fills capacity only, no drive type, no bandwidth', () => {
    const admin = read('src/components/AdminCommerce.astro');
    expect(admin).not.toContain('bandwidth: p.bandwidth');
    expect(admin).not.toContain('netInput.value = plan.bandwidth');
    expect(admin).toContain("replace(/\\s*\\b(NVMe|SSD|HDD)\\b/gi, '')");
    expect(admin).toContain("if (netInput) netInput.value = '';");
  });

  test('youki nft egress limit converts Mbps to bytes/second', () => {
    const plan = planNetwork('smp-1', 7, [], 50);
    const rules = nftRules(plan, 'eth0').join('\n');
    expect(rules).toContain('limit rate over 6250000 bytes/second');
    expect(rules).not.toContain('mbytes/second');
    // Game plans pass no egress cap: no limit rule at all.
    const game = nftRules(planNetwork('smp-1', 7, []), 'eth0').join('\n');
    expect(game).not.toContain('egress-limit');
  });

  test('seeded code drafts refresh egress figures in use_case', () => {
    const code = read('server/code-hosting.ts');
    expect(code).toContain('use_case = ?');
    expect(code).toContain('enabled = 0 AND is_template = 1');
    // Draft use_case is generated from the tier table, not hand-typed.
    expect(code).toContain('Egress ${tier.egressMbps} Mbps, quota ${tier.egressQuotaGbPerMonth} GB/tháng.');
  });
});
