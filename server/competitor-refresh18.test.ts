import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp18 (2026-12-27): player slots / vCPU / RAM truth.
// Competitors publish the slot and CPU model up front: Apex (crawl
// 1 day) sells RAM plans with unlimited player slots, a recommended
// slots-per-RAM chart and a dedicated-vCore EX tier; Shockbyte
// (crawl 2 days) lists unlimited slots plus a recommended slot count
// per plan; BisectHosting (crawl 1 day) lists unlimited slots and
// says the practical limit is the game engine and RAM; DedicatedMC
// (crawl 1 day) explains the slot number says nothing about the tick
// and single-thread CPU decides capacity. Micahost truth today: no
// slot product or per-plan slot cap exists (max players is game
// config, some games cap themselves), plan vCPU is a container CPU
// quota ceiling (agent NanoCpus from cpu percent), not a dedicated
// or pinned core, and no CPU model/clock is published per plan;
// plan RAM is the total container Memory limit with MemorySwap set
// to the same value (no extra swap), so it is not Java heap alone.
// Public copy said none of this, so a buyer could read "2 vCPU" as
// two dedicated cores, RAM as heap, and a preset name as a promised
// smooth player count. Copy-only fix, feature freeze; no slot, TPS
// or dedicated-core promise added.
describe('competitor-refresh18 slot/vCPU/RAM truth is public and true', () => {
  test('logic behind the published resource model exists', () => {
    // vCPU is a quota ceiling: cpu percent -> Docker NanoCpus.
    const agent = read('agent/agent.ts');
    expect(agent).toContain('NanoCpus: Math.round((n.resources.cpu / 100) * 1e9)');
    expect(agent).toContain('percent: 100 = 1 core');
    // RAM is the total container limit, no swap beyond it.
    expect(agent).toContain('Memory: memoryBytes');
    expect(agent).toContain('MemorySwap: memoryBytes');
    // Preset cpu percent is what plan cards render as vCPU.
    const catalog = read('server/games-catalog.ts');
    expect(catalog).toContain('cpu: fmtCpu(preset.cpu)');
    const paper = JSON.parse(read('eggs/minecraft-paper.mica.json'));
    expect(paper.mica.resourcePresets[0]).toEqual({
      name: 'SMP nhỏ 2–5 người', cpu: 200, ramMb: 3072, diskMb: 20480,
    });
    // Player maximum is game config, not a sold slot: Bedrock ships
    // a MAX_PLAYERS default and some games cap themselves.
    const bedrock = JSON.parse(read('eggs/minecraft-bedrock.mica.json'));
    expect(bedrock.variables.find((v: any) => v.envVariable === 'MAX_PLAYERS')?.defaultValue).toBe('10');
    expect(catalog).toContain('Co-op Viking tối đa 10 người');
    expect(catalog).toContain('2D tối đa 8 người');
    // No public surface promises dedicated cores or smooth counts.
    for (const rel of ['src/lib/locales/vi.ts', 'src/lib/locales/en.ts', 'src/lib/locales/legal-vi.ts', 'src/lib/locales/legal-en.ts']) {
      const text = read(rel);
      expect(text).not.toContain('core riêng cho mỗi server');
      expect(text).not.toContain('dedicated core for every');
      expect(text).not.toContain('unlimited slots');
      expect(text).not.toContain('slot không giới hạn');
    }
  });

  test('home FAQ publishes slot, vCPU-quota and RAM-limit truth in VI and EN', () => {
    const vi = read('src/lib/locales/vi.ts');
    expect(vi).toContain('không bán slot người chơi riêng và không đặt trần slot theo gói');
    expect(vi).toContain('max-players trong server.properties');
    expect(vi).toContain('trần quota CPU của container');
    expect(vi).toContain('không phải core vật lý riêng hay core ghim riêng');
    expect(vi).toContain('chưa công bố model hay xung nhịp CPU theo từng gói');
    expect(vi).toContain('giới hạn tổng của container, không có swap cộng thêm');
    expect(vi).toContain('không phải cam kết TPS hay số người chơi mượt');
    const en = read('src/lib/locales/en.ts');
    expect(en).toContain('does not sell player slots separately and does not set a per-plan slot cap');
    expect(en).toContain('container CPU quota ceiling');
    expect(en).toContain('not a dedicated or pinned physical core');
    expect(en).toContain('does not publish the CPU model or clock speed per plan');
    expect(en).toContain('total container limit with no extra swap');
    expect(en).toContain('not a promise of TPS or of a smooth player count');
    expect((read('src/pages/index.astro') + read('src/components/FaqSection.astro'))).toContain('[m.landing.faq.q9, m.landing.faq.a9]');
  });

  test('terms publish the same resource truth in VI and EN', () => {
    const vi = read('src/lib/locales/legal-vi.ts');
    expect(vi).toContain('Slot người chơi, vCPU và RAM (server game)');
    expect(vi).toContain('không phải cam kết về số người chơi chạy mượt hay TPS');
    expect(vi).toContain('vCPU trên gói là trần quota CPU của container');
    expect(vi).toContain('RAM trên gói là giới hạn tổng của container, không gồm swap cộng thêm');
    const en = read('src/lib/locales/legal-en.ts');
    expect(en).toContain('Player slots, vCPU and RAM (game servers)');
    expect(en).toContain('not a promise of a smooth player count or of TPS');
    expect(en).toContain('container CPU quota ceiling, not a dedicated or pinned physical core');
    expect(en).toContain('total container limit, includes no extra swap');
  });
});
