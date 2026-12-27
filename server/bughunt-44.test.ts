import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Bughunt44: adversarial comp15 network / ping / DDoS truth.
 * - Placement silently crossed locations: selectContainerNode fell
 *   back to ANY node when none declared the sold location, and
 *   selectBestNatNode only preferred the location, so a plan sold as
 *   "Hà Nội, VN" could provision in Singapore while the service row
 *   (and panel) kept claiming Hà Nội. Launch-readiness coverage is
 *   advisory only; checkout is not gated on it.
 * - The customer order invented bandwidth: a plan whose admin never
 *   set network_spec displayed "1 Gbps Shared" as its network spec.
 * - Comp15's DDoS non-promise lived only in the landing FAQ + terms;
 *   the actual buying path (games -> order, services pricing compare,
 *   code page, session create/detail) showed ping only, so a buyer
 *   comparing against competitors' included-DDoS headline never saw
 *   it before paying.
 * - pingBody asserted "Node hiện tại ở Singapore" / "The current node
 *   is in Singapore" and "Survival/co-op/PvE chơi ổn" although no
 *   real node exists or has been measured, and the Singapore copy
 *   never scoped itself to plans actually sold in Singapore (the
 *   catalog supports Tokyo/LA/Frankfurt/Hà Nội locations).
 * - The attack ticket instruction (time/game/address) never mentioned
 *   the SLA claim window (ticket within 30 days after the affected
 *   month, naming service + month), and the SLA exclusions left
 *   ambiguous whether third-party attacks / provider mitigation
 *   count as downtime at all.
 */
const dir = mkdtempSync(join(tmpdir(), 'micahost-hunt44-'));
process.env.MICAHOST_DB = join(dir, 'hunt44.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

beforeAll(() => {
  const db = accounts.database();
  db.query(`INSERT INTO infra_nodes
    (id, name, driver, endpoint, auth_token, default_node, location, cpu_cores, ram_gb, disk_gb, enabled, created_at, updated_at)
    VALUES ('sg-nat', 'sg-nat', 'mica-agent', 'http://127.0.0.1:9710', '', '', 'Singapore, SG', 8, 64, 500, 1, 0, 0)`).run();
  db.query(`UPDATE infra_nodes SET nat_enabled = 1, nat_port_start = 20000, nat_port_end = 21000, nat_ports_per_vps = 20 WHERE id = 'sg-nat'`).run();
});

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

const node = (id: string, location: string) => ({
  id, name: id, driver: 'mica-agent', endpoint: 'http://127.0.0.1:9710',
  auth_token: '', default_node: '', location, cpu_cores: 8, ram_gb: 64,
  disk_gb: 500, nat_enabled: 0, nat_public_host: '', nat_port_start: 0,
  nat_port_end: 0, nat_ports_per_vps: 0, nat_internal_cidr: '', enabled: 1,
  created_at: 0, updated_at: 0,
}) as never;

test('H1 placement never silently crosses the sold location', () => {
  const need = { cores: 1, memoryMb: 2048, diskMb: 10240 };
  // Sold Hà Nội, only a Singapore node exists: must fail loudly (null),
  // not provision in Singapore under a Hà Nội service row.
  expect(shop.selectContainerNode([node('sg', 'Singapore, SG')], 'Hà Nội, VN', need, new Map())).toBeNull();
  // Blank-location node covers no named location (bughunt26 coverage rule).
  expect(shop.selectContainerNode([node('blank', '')], 'Singapore, SG', need, new Map())).toBeNull();
  // Matching location still places, case-insensitively.
  const picked = shop.selectContainerNode(
    [node('sg', 'Singapore, SG'), node('tokyo', 'Tokyo, JP')],
    'singapore, sg', need, new Map(),
  ) as { id: string } | null;
  expect(picked?.id).toBe('sg');
  // No location requested: any node may serve (legacy/manual flows).
  expect(shop.selectContainerNode([node('sg', 'Singapore, SG')], '', need, new Map())).not.toBeNull();
  // NAT auto-placement is location-strict too.
  expect(shop.selectBestNatNode('Hà Nội, VN')).toBeNull();
  expect(shop.selectBestNatNode('Singapore, SG')?.id).toBe('sg-nat');
  // An admin-pinned node in another location fails loudly instead of
  // silently overriding the sold location.
  const shopTs = read('server/shop.ts');
  expect(shopTs).toContain('khác khu vực đã bán');
});

test('H2 customer order does not invent a bandwidth spec', () => {
  const workspace = read('src/components/CustomerWorkspace.astro');
  expect(workspace).not.toContain('1 Gbps Shared');
  expect(workspace).not.toContain('DDR4 ECC');
  expect(workspace).toContain('specUnpublished');
  expect(read('src/lib/locales/customer-vi.ts')).toContain("specUnpublished: 'Chưa công bố'");
  expect(read('src/lib/locales/customer-en.ts')).toContain("specUnpublished: 'Not published'");
});

test('H3 DDoS non-promise is visible on the buying path, not only FAQ/terms', () => {
  const surfacesVi = read('src/lib/locales/surfaces-vi.ts');
  const surfacesEn = read('src/lib/locales/surfaces-en.ts');
  expect(surfacesVi).toContain('ddosShort:');
  expect(surfacesVi).toContain('Chưa gồm lớp chống DDoS riêng');
  expect(surfacesEn).toContain('ddosShort:');
  expect(surfacesEn).toContain('No dedicated DDoS-protection layer is included yet');
  for (const rel of [
    'src/pages/order/index.astro',
    'src/pages/games/index.astro',
    'src/components/PricingCompare.astro',
    'src/components/SessionRental.astro',
  ]) {
    expect(read(rel)).toContain('ddosShort');
  }
  // Ux14: the code page states it once via locationNote (which carries
  // the same non-promise plus the egress consequence) instead of
  // repeating ddosShort in the same paragraph.
  expect(read('src/pages/code/index.astro')).toContain('locationNote');
  expect(surfacesVi).toContain('Chưa gồm lớp chống DDoS riêng: lưu lượng trả lời');
});

test('H4 ping copy claims no current node, no unmeasured playability, and scopes to the sold location', () => {
  const surfacesVi = read('src/lib/locales/surfaces-vi.ts');
  const surfacesEn = read('src/lib/locales/surfaces-en.ts');
  expect(surfacesVi).not.toContain('Node hiện tại ở Singapore');
  expect(surfacesVi).not.toContain('chơi ổn');
  expect(surfacesEn).not.toContain('The current node is in Singapore');
  expect(surfacesEn).not.toContain('plays fine');
  // Singapore estimate is scoped: the location printed on the plan/order
  // is the provisioned location; other locations have their own ping.
  expect(surfacesVi).toContain('Khu vực ghi trên gói');
  expect(surfacesEn).toContain('location printed on the plan');
  expect(read('src/lib/locales/vi.ts')).toContain('Khu vực ghi trên gói');
  expect(read('src/lib/locales/legal-vi.ts')).toContain('Khu vực ghi trên gói');
  expect(read('src/lib/locales/en.ts')).toContain('location printed on the plan');
  expect(read('src/lib/locales/legal-en.ts')).toContain('location printed on the plan');
});

test('H5 attack guidance names the SLA claim window and SLA states how attacks count', () => {
  const vi = read('src/lib/locales/vi.ts');
  expect(vi).toContain('trong vòng 30 ngày sau tháng bị ảnh hưởng');
  const en = read('src/lib/locales/en.ts');
  expect(en).toContain('within 30 days after the affected month');
  const legalVi = read('src/lib/locales/legal-vi.ts');
  expect(legalVi).toContain('Tấn công từ bên thứ ba không tự động bị loại trừ');
  const legalEn = read('src/lib/locales/legal-en.ts');
  expect(legalEn).toContain('Third-party attacks are not automatically excluded');
});
