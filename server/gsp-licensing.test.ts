import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GSP_POLICIES,
  GSP_REGISTRY,
  gspBlockReasonVi,
  gspStatusForEggId,
  gspStatusFromTags,
  gspWarningVi,
  isGspSellable,
} from './gsp-licensing';
import { gameBySlug, gameCatalog, gameDraftProducts } from './games-catalog';
import type { MicaEgg } from './mica-egg';

const dir = mkdtempSync(join(tmpdir(), 'micahost-gsp-'));
process.env.MICAHOST_DB = join(dir, 'gsp.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const pub = await import('./publish');
const sessions = await import('./session-rental');
let db = accounts.database();

let adminId = 0;
let customerId = 0;
let customer2Id = 0;
const location = shop.listLocations()[0];
const PINNED = 'ghcr.io/parkervcp/yolks:debian@sha256:' + 'b'.repeat(64);

function insertAccount(email: string, role = 'customer') {
  return Number(db.query(
    'INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, ?, ?, 1000000)',
  ).run(email, 'test', role).lastInsertRowid);
}

function insertProduct(id: string, eggId: string, opts: {
  enabled?: number; price?: number; ram?: string;
} = {}) {
  const enabled = opts.enabled ?? 0;
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations,
     enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', 'game', ?, '2 vCPU', ?, '40 GB NVMe', 'GSP test', ?, ?, ?, ?, ?, ?)`)
    .run(id, `Gói ${id}`, opts.ram ?? '4 GB', opts.price ?? 95_000,
      enabled ? JSON.stringify([location]) : '[]', enabled, enabled ? 0 : 1,
      JSON.stringify({ eggId, dockerImage: PINNED, startup: './server' }), Date.now());
}

beforeAll(() => {
  accounts.closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'gsp2.sqlite');
  db = accounts.database();
  shop.seedGameDraftProducts();
  adminId = insertAccount('admin@gsp.test', 'admin');
  customerId = insertAccount('khach@gsp.test');
  customer2Id = insertAccount('khach2@gsp.test');
}, 60_000);

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

test('registry: trạng thái từng game đúng quyết định 2026-12-27', () => {
  expect(gspStatusForEggId('factorio')).toBe('allowed');
  for (const id of ['minecraft-paper', 'minecraft-modded', 'minecraft-bedrock']) {
    expect(gspStatusForEggId(id), id).toBe('allowed-conditions');
  }
  expect(gspStatusForEggId('valheim')).toBe('consent-required');
  expect(gspStatusForEggId('terraria')).toBe('unverified');
  expect(gspStatusForEggId('core-keeper')).toBe('unverified');
  // Vòng 2: Facepunch/Indie Stone cho thu tiền theo điều kiện; Pocketpair/
  // Coffee Stain chưa xác nhận; Wildcard/Fun Pimps/Stunlock cần đồng ý.
  for (const id of ['rust', 'garrys-mod', 'project-zomboid']) {
    expect(gspStatusForEggId(id), id).toBe('allowed-conditions');
    expect(isGspSellable(id), id).toBe(true);
  }
  for (const id of ['palworld', 'satisfactory']) {
    expect(gspStatusForEggId(id), id).toBe('unverified');
    expect(isGspSellable(id), id).toBe(false);
  }
  for (const id of ['ark-evolved', '7-days-to-die', 'v-rising']) {
    expect(gspStatusForEggId(id), id).toBe('consent-required');
    expect(isGspSellable(id), id).toBe(false);
  }
  for (const id of ['fivem', 'cs2', 'dayz', 'sons-of-the-forest']) {
    expect(gspStatusForEggId(id), id).toBe('held');
  }
  // Chưa rà soát không được trình bày như đã sạch giấy phép.
  expect(gspStatusForEggId('khong-co-egg-nay')).toBe('unreviewed');
  expect(gspStatusForEggId(null)).toBe('unreviewed');
  for (const entry of Object.values(GSP_REGISTRY)) {
    expect(entry.checkedAt).toBe('2026-12-27');
    expect(entry.basis.length).toBeGreaterThan(20);
  }
  // Policy nhất quán: không bán được thì interest không bao giờ 'normal'.
  for (const policy of Object.values(GSP_POLICIES)) {
    if (!policy.sellable) expect(policy.interest).not.toBe('normal');
    if (policy.status === 'held') expect(policy.interest).toBe('closed');
  }
  expect(isGspSellable('factorio')).toBe(true);
  expect(isGspSellable('valheim')).toBe(false);
  expect(gspBlockReasonVi('factorio')).toBeNull();
  expect(gspBlockReasonVi('valheim', 'Valheim')).toContain('Không có override');
  expect(gspWarningVi('minecraft-paper')).toContain('Mojang');
  // Cảnh báo điều kiện theo từng hãng, không lẫn copy Mojang sang game khác.
  expect(gspWarningVi('rust')).toContain('Facepunch');
  expect(gspWarningVi('rust')).not.toContain('Mojang');
  expect(gspWarningVi('garrys-mod')).toContain('GSLT');
  expect(gspWarningVi('project-zomboid')).toContain('The Indie Stone');
  expect(gspWarningVi('khong-co-egg-nay')).toContain('Chưa rà soát');
  expect(gspWarningVi('factorio')).toBeNull();
});

test('tag gsp:* trong mọi egg game khớp registry (không lệch hai nguồn)', () => {
  const eggsDir = join(import.meta.dir, '..', 'eggs');
  const gameEggs = readdirSync(eggsDir)
    .filter((file) => file.endsWith('.mica.json'))
    .map((file) => JSON.parse(readFileSync(join(eggsDir, file), 'utf8')) as MicaEgg)
    .filter((egg) => egg.mica.category === 'game' || egg.mica.category === 'minecraft');
  expect(gameEggs.length).toBeGreaterThanOrEqual(19);
  for (const egg of gameEggs) {
    expect(gspStatusFromTags(egg.mica.tags), egg.id).toBe(gspStatusForEggId(egg.id));
    // license: (yêu cầu phía khách) vẫn còn, không bị gsp: thay thế.
    expect(egg.mica.tags.some((tag) => tag.startsWith('license:')), egg.id).toBe(true);
  }
});

test('catalog: entry mang trạng thái/nhãn/thông báo GSP, draft cảnh báo admin', () => {
  const valheim = gameBySlug('valheim')!;
  expect(valheim.gspStatus).toBe('consent-required');
  expect(valheim.gspSellable).toBe(false);
  expect(valheim.gspLabel).toContain('chờ đồng ý');
  expect(valheim.gspNotice).toContain('Chưa mở bán');
  const factorio = gameBySlug('factorio')!;
  expect(factorio.gspSellable).toBe(true);
  expect(factorio.gspLabel).toContain('cho phép bán hosting');
  const palworld = gameBySlug('palworld')!;
  expect(palworld.gspStatus).toBe('unverified');
  expect(palworld.gspSellable).toBe(false);
  expect(palworld.gspLabel).toContain('xác nhận quyền bán');
  expect(palworld.gspNotice).toContain('Chưa mở bán');
  const rust = gameBySlug('rust')!;
  expect(rust.gspStatus).toBe('allowed-conditions');
  expect(rust.gspSellable).toBe(true);
  expect(rust.gspNotice).not.toContain('online-mode'); // copy điều kiện chung
  const ark = gameBySlug('ark-evolved')!;
  expect(ark.gspStatus).toBe('consent-required');
  expect(ark.gspSellable).toBe(false);
  for (const game of gameCatalog()) {
    expect(game.gspSellable, game.slug)
      .toBe(GSP_POLICIES[game.gspStatus].sellable);
  }
  const drafts = gameDraftProducts();
  const valheimDraft = drafts.find((d) => d.provisionConfig.eggId === 'valheim')!;
  expect(valheimDraft.publishWarning).toContain('bị chặn giấy phép');
  const minecraftDraft = drafts.find((d) => d.provisionConfig.eggId === 'minecraft-paper')!;
  expect(minecraftDraft.publishWarning ?? '').toContain('Mojang');
  const palworldDraft = drafts.find((d) => d.provisionConfig.eggId === 'palworld')!;
  expect(palworldDraft.publishWarning ?? '').toContain('bị chặn giấy phép');
});

test('bulkPublish: chặn cứng game chưa bán được, override quota không mở được', () => {
  insertProduct('gsp-valheim', 'valheim');
  insertProduct('gsp-terraria', 'terraria');
  insertProduct('gsp-fivem', 'fivem');
  insertProduct('gsp-ark', 'ark-evolved');
  insertProduct('gsp-palworld', 'palworld');
  insertProduct('gsp-factorio', 'factorio');
  for (const id of ['gsp-valheim', 'gsp-terraria', 'gsp-fivem', 'gsp-ark', 'gsp-palworld']) {
    let error: { code?: string; details?: string[] } | null = null;
    try {
      pub.bulkPublish(adminId, [{ id }], {
        locations: [location], confirm: true,
        overrideReason: 'lý do override quota thật dài',
      });
    } catch (e) { error = e as { code?: string; details?: string[] }; }
    expect(error?.code, id).toBe('blocked');
    expect(error?.details?.join(' '), id).toContain('giấy phép');
    const row = db.query<{ enabled: number }, [string]>(
      'SELECT enabled FROM catalog_products WHERE id = ?').get(id)!;
    expect(row.enabled, id).toBe(0);
  }
  // Atomic: trộn gói tốt + gói bị chặn thì không gói nào xuất bản.
  expect(() => pub.bulkPublish(adminId, [{ id: 'gsp-factorio' }, { id: 'gsp-valheim' }],
    { locations: [location], confirm: true })).toThrow();
  expect(db.query<{ enabled: number }, []>(
    "SELECT enabled FROM catalog_products WHERE id = 'gsp-factorio'").get()!.enabled).toBe(0);
  // Game được phép bán thì xuất bản bình thường.
  const result = pub.bulkPublish(adminId, [{ id: 'gsp-factorio' }],
    { locations: [location], confirm: true });
  expect(result.published).toEqual(['gsp-factorio']);
  // Candidate admin: blockReason + nhãn GSP hiện rõ; factorio không bị chặn.
  const candidates = pub.listPublishCandidates();
  const valheimCandidate = candidates.find((c) => c.id === 'gsp-valheim')!;
  expect(valheimCandidate.gspStatus).toBe('consent-required');
  expect(valheimCandidate.gspLabel).toContain('chờ đồng ý');
  expect(valheimCandidate.blockReason).toContain('giấy phép');
  const factorioCandidate = candidates.find((c) => c.id === 'gsp-factorio')!;
  expect(factorioCandidate.gspStatus).toBe('allowed');
  expect(factorioCandidate.blockReason).toBeNull();
  const palworldCandidate = candidates.find((c) => c.group === 'palworld')!;
  expect(palworldCandidate.gspStatus).toBe('unverified');
  expect(palworldCandidate.blockReason).toContain('giấy phép');
});

test('catalog editor: lưu mở bán game bị chặn giấy phép bị từ chối, lưu nháp được', () => {
  expect(() => shop.saveCatalogProduct({
    id: 'gsp-valheim-editor', kind: 'hosting', panelType: 'game',
    name: 'Valheim editor', cpu: '2 vCPU', ram: '4 GB', disk: '40 GB NVMe',
    useCase: 'GSP editor test', price: 95_000, enabled: true,
    selectedLocations: [location], actorId: adminId,
    quotaOverrideReason: 'lý do override quota thật dài',
    provisionConfig: { eggId: 'valheim', dockerImage: PINNED, startup: './server' },
  })).toThrow(/giấy phép/);
  const draft = shop.saveCatalogProduct({
    id: 'gsp-valheim-editor', kind: 'hosting', panelType: 'game',
    name: 'Valheim editor', cpu: '2 vCPU', ram: '4 GB', disk: '40 GB NVMe',
    useCase: 'GSP editor test', price: 95_000, enabled: false,
    selectedLocations: [], actorId: adminId,
    provisionConfig: { eggId: 'valheim', dockerImage: PINNED, startup: './server' },
  });
  expect(draft.published).toBe(false);
});

test('interest: held không nhận, demand-only nhận nhưng không tính cổng pre-commit', () => {
  insertProduct('gsp-int-fivem', 'fivem');
  insertProduct('gsp-int-valheim', 'valheim');
  insertProduct('gsp-int-terraria', 'terraria');
  insertProduct('gsp-int-factorio', 'factorio');
  insertProduct('gsp-int-ark', 'ark-evolved');
  expect(() => pub.registerInterest(customerId, 'gsp-int-fivem', 'monthly'))
    .toThrow(/chưa nhận đăng ký quan tâm/);
  const valheim = pub.registerInterest(customerId, 'gsp-int-valheim', 'monthly');
  expect(valheim.gspStatus).toBe('consent-required');
  expect(valheim.demandOnly).toBe(true);
  expect(valheim.monthlyEquivVnd).toBe(95_000);
  const terraria = pub.registerInterest(customer2Id, 'gsp-int-terraria', 'monthly');
  expect(terraria.demandOnly).toBe(true);
  const ark = pub.registerInterest(customerId, 'gsp-int-ark', 'monthly');
  expect(ark.gspStatus).toBe('consent-required');
  expect(ark.demandOnly).toBe(true);
  const factorio = pub.registerInterest(customer2Id, 'gsp-int-factorio', 'monthly');
  expect(factorio.demandOnly).toBe(false);

  const gate = pub.precommitGateState();
  // Chỉ factorio (bán được) tính vào interest của cổng; valheim+terraria
  // nằm ở cột loại trừ, không thổi nhu cầu cho quyết định đặt node.
  expect(gate.interestMonthlyVnd).toBe(95_000);
  expect(gate.interestEntryCount).toBe(1);
  expect(gate.interestExcludedMonthlyVnd).toBe(285_000);
  expect(gate.interestExcludedEntryCount).toBe(3);
  expect(gate.committedPlusInterestMonthlyVnd)
    .toBe(gate.committedMonthlyVnd + 95_000);
  expect(gate.interestByPlan.map((row) => row.productId)).toEqual(['gsp-int-factorio']);
  // Admin queue vẫn thấy demand-only để đo nhu cầu.
  const queue = pub.listInterestQueue();
  expect(queue.find((e) => e.product_id === 'gsp-int-valheim')?.demandOnly).toBe(true);
  // Rút demand-only vẫn được.
  expect(pub.withdrawInterest(customerId, 'gsp-int-valheim')).toBe(true);
  pub.registerInterest(customerId, 'gsp-int-valheim', 'monthly');
});

test('notify interest/waitlist: không báo mở bán cho game chưa bán được dù gói legacy đã bật', async () => {
  // Mô phỏng gói legacy bật tay + node đã bật: guardrail phải tự chặn.
  db.query("UPDATE catalog_products SET enabled = 1, is_template = 0, locations = ? WHERE id IN ('gsp-int-valheim', 'gsp-int-factorio')")
    .run(JSON.stringify([location]));
  db.query(`INSERT INTO infra_nodes (id, name, driver, endpoint, enabled, created_at, updated_at)
    VALUES ('gsp-node', 'GSP node', 'docker', 'http://127.0.0.1:9', 1, ?, ?)`)
    .run(Date.now(), Date.now());
  const notified: string[] = [];
  const result = await pub.notifyInterestIfSalesOpen({
    notifier: async (entry) => { notified.push(entry.product_id); return true; },
  });
  expect(notified).toEqual(['gsp-int-factorio']);
  expect(result.map((e) => e.product_id)).toEqual(['gsp-int-factorio']);
  const valheimEntry = pub.myInterests(customerId)
    .find((e) => e.product_id === 'gsp-int-valheim')!;
  expect(valheimEntry.status).toBe('active'); // vẫn chờ, chưa bị báo
  // Waitlist cũng chặn game chưa bán được.
  expect(() => pub.joinWaitlist(customerId, 'gsp-int-valheim'))
    .toThrow(/chưa nhận danh sách chờ/);
});

test('đơn hàng + buổi chơi: gói legacy đã bật của game bị chặn vẫn không bán được', () => {
  insertProduct('gsp-legacy-valheim', 'valheim', { enabled: 1 });
  insertProduct('gsp-legacy-fivem', 'fivem', { enabled: 1 });
  insertProduct('gsp-legacy-ark', 'ark-evolved', { enabled: 1 });
  expect(() => shop.createOrder(customerId, 'gsp-legacy-valheim', location, 1))
    .toThrow('game licensing hold');
  expect(() => shop.createOrder(customerId, 'gsp-legacy-ark', location, 1))
    .toThrow('game licensing hold');
  expect(() => sessions.createRentalSession({
    hostAccountId: customerId, productId: 'gsp-legacy-valheim',
    durationHours: 3, splitCount: 2, location,
  })).toThrow('game licensing hold');
  expect(() => sessions.buySessionBundle({
    accountId: customerId, productId: 'gsp-legacy-fivem',
    sessionHours: 3, sessions: 2, location,
  })).toThrow('game licensing hold');
  const listed = sessions.listSessionProducts().map((p) => p.id);
  expect(listed).not.toContain('gsp-legacy-valheim');
  expect(listed).not.toContain('gsp-legacy-fivem');
  expect(listed).not.toContain('gsp-legacy-ark');
});
