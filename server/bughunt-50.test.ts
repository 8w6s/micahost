import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const egg = (id: string) => JSON.parse(read(`eggs/${id}.mica.json`));

// Bughunt50: adversarial comp18 slot/vCPU/RAM truth. Comp18 published
// the resource model in the home FAQ + terms only. The rest of the
// product contradicted it: preset names promised slot counts the
// shipped MAX_PLAYERS default never delivers (CS2 "24+ slot" on a
// 10-slot startup arg, panel has no startup-variable editor), recipe
// MAX_PLAYERS was silently ignored by template eggs, spec strings
// parsed differently for pricing vs provisioning (decimal comma,
// "2x4 GB", model-first CPU text), Docker-direct floored small plans
// above the advertised cap, cpu_group printed a CPU model that
// placement never matches, EN home copy called resources "dedicated",
// buying surfaces never repeated the quota/RAM/slot note, and a youki
// node that cannot enforce limits provisioned silently unlimited.
describe('bughunt50 slot/vCPU/RAM adversarial truth', () => {
  test('spec parsing: advertised cpu/ram is what provisioning applies', async () => {
    const shop = await import('./shop');
    // Decimal comma (Vietnamese) must not collapse to 1 core / 1 GB.
    expect(shop.parseSpecCores('0,5 vCPU')).toBe(0.5);
    expect(shop.parseSpecCores('1,5 vCPU')).toBe(1.5);
    // The number attached to vCPU wins over model/thread numbers.
    expect(shop.parseSpecCores('Intel Xeon E5-2680 v4 · 2 vCPU')).toBe(2);
    expect(shop.parseSpecCores('4 threads · 2 vCPU')).toBe(2);
    expect(shop.parseSpecCores('50%')).toBe(0.5);
    expect(shop.parseSpecCores('2 vCPU')).toBe(2);
    // RAM/disk parse must agree with pricing parseRamGb.
    expect(shop.parseSpecMb('1,5 GB', 1024)).toBe(1536);
    expect(shop.parseSpecMb('2x4 GB', 1024)).toBe(8192);
    expect(shop.parseSpecMb('512 MB', 1024)).toBe(512);
    expect(shop.parseSpecMb('50 GB NVMe', 10240)).toBe(51200);
    // No hidden floor above a small advertised plan.
    expect(shop.parseSpecMb('128 MB', 1024)).toBe(128);
    // Docker-direct must not floor the cap above the advertised plan
    // (code Free is 0.1 vCPU; a 0.25 floor sells a different cap).
    const docker = read('server/docker.ts');
    expect(docker).not.toContain('Math.max(250_000_000');
    expect(docker).not.toContain('Math.max(128,');
  });

  test('publish guard: unparseable/out-of-range specs and unpinned cpu model cannot open for sale', () => {
    const shop = read('server/shop.ts');
    expect(shop).toContain('assertPlanSpecTruth');
    // cpu_group prints a CPU model on the order page; placement only
    // matches location+capacity, so publishing a model claim without
    // a pinned node sells a CPU the buyer may not get.
    expect(shop).toContain('cpuGroup');
    expect(shop).toMatch(/cpuGroup[\s\S]{0,400}infraNodeId/);
  });

  test('slot defaults: no preset promises slots beyond the shipped default, recipe MAX_PLAYERS lands in templates', () => {
    for (const id of ['cs2', 'dayz', 'v-rising']) {
      const names = egg(id).mica.resourcePresets.map((p: any) => p.name).join(' ');
      expect(names).not.toMatch(/\d+\s*slot/i);
    }
    // Template eggs consume MAX_PLAYERS at first file creation, so a
    // recipe/plan value is not silently dropped (customer edits after
    // that are preserved: templates are create-only-if-missing).
    for (const id of ['minecraft-bedrock', 'terraria', 'dayz', 'sons-of-the-forest', 'fivem']) {
      const templates = JSON.stringify(egg(id).mica.files.templates);
      expect(templates).toContain('{{MAX_PLAYERS}}');
    }
    const agent = read('agent/agent.ts');
    expect(agent).toContain('substituteTemplate');
    // Slug page names the shipped default slot count + editability.
    const slug = read('src/pages/games/[slug].astro');
    expect(slug).toContain('data-game-slot-default');
    const catalog = read('server/games-catalog.ts');
    expect(catalog).toContain('defaultSlotInfo');
  });

  test('buying surfaces repeat quota/RAM/slot truth; EN home no longer says dedicated', () => {
    const vi = read('src/lib/locales/surfaces-vi.ts');
    const en = read('src/lib/locales/surfaces-en.ts');
    expect(vi).toContain('resourceShort');
    expect(vi).toContain('trần quota CPU của container');
    expect(vi).toContain('không phải core vật lý riêng');
    expect(en).toContain('resourceShort');
    expect(en).toContain('container CPU quota ceiling');
    expect(en).toContain('not a dedicated or pinned physical core');
    for (const rel of [
      'src/pages/games/index.astro',
      'src/pages/games/[slug].astro',
      'src/pages/order/index.astro',
      'src/components/CustomerWorkspace.astro',
      'src/components/SessionRental.astro',
      'src/components/EggRecipes.astro',
    ]) {
      expect(read(rel)).toContain('resourceShort');
    }
    expect(read('src/lib/locales/en.ts')).not.toContain('resources remain dedicated');
    // Code line: same quota/total-RAM truth on the code page.
    expect(read('src/pages/code/index.astro')).toContain('codeResourceShort');
  });

  test('youki unenforced limits surface to admin instead of silent unlimited', () => {
    const micaAgent = read('server/mica-agent.ts');
    expect(micaAgent).toContain('limitsEnforced');
    const shop = read('server/shop.ts');
    expect(shop).toContain('limitsEnforced === false');
    expect(shop).toContain('giới hạn CPU/RAM chưa được áp dụng');
  });

  test('panel CPU chart scale follows the plan quota, not a hardcoded 100%', () => {
    const panel = read('src/pages/panel/[id].astro');
    expect(panel).not.toContain('limits: { cpu: 100,');
    expect(panel).toContain('parseSpecCores(service.cpu)');
  });
});
