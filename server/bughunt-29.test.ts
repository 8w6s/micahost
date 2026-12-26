import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Bughunt29 (2026-12-27): adversarial pass over the ux7 sleep/quota/
// order/wake surfaces.
//  1. Ux7 added !quotaFull to presetBuyable, which BOTH the pay fact
//     and the session fact use. Sessions are quota-exempt, so a
//     quota-full 4GB preset that is session-bookable (promo-eligible)
//     was skipped for a larger fitting preset — the session fact then
//     contradicted the hero "buổi 3h từ …" and lost the promo. And
//     when every preset was quota-full, both facts fell back to the
//     entry preset even if it was disabled (bughunt28 bait, back).
//  2. Ux7 fixed quota truth on the detail page but not the games
//     index: cards still said "Đang mở bán / Đặt gói" (and the hero
//     counted them open) into a waitlist-only order page.
//  3. Ux7's order deep-link scroll also fired after waitlist/interest
//     POST redirects and for substituted plans, scrolling the
//     confirmation / "we selected X instead" banner off screen and
//     centring a plan the buyer never picked.
//  4. A monthly game plan with unreadable RAM was "orderable" on
//     every surface, but createOrder fail-closes on quota
//     (assertMonthlyQuotaForOrder) and joinWaitlist rejects it —
//     "Đang mở bán" into a checkout that can only fail.
//  5. Panel sleep:none copy leftovers: convert confirm, toggle
//     success, disk-fee stat label and card aria-label still promised
//     auto-sleep / disk fee while asleep for Rust.

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const dbPath = join(tmpdir(), `micahost-bughunt29-${crypto.randomUUID()}.sqlite`);
const originalDbPath = process.env.MICAHOST_DB;
let shop: typeof import('./shop');
let closeDatabase: typeof import('./accounts').closeDatabase;

beforeAll(async () => {
  process.env.MICAHOST_DB = dbPath;
  ({ closeDatabase } = await import('./accounts'));
  shop = await import('./shop');
});

afterAll(() => {
  closeDatabase();
  for (const suffix of ['', '-shm', '-wal']) rmSync(`${dbPath}${suffix}`, { force: true });
  if (originalDbPath === undefined) delete process.env.MICAHOST_DB;
  else process.env.MICAHOST_DB = originalDbPath;
});

test('detail facts: session preset is quota-exempt, pay fact falls back to waitlistable', () => {
  const page = read('src/pages/games/[slug].astro');
  // Session-bookable predicate must not consult the monthly quota.
  expect(page).toContain('presetOrderable');
  const sessionLine = page.split('\n').find((l) => l.includes('const sessionFactPreset')) ?? '';
  expect(sessionLine).toContain('presetOrderable');
  expect(sessionLine).not.toContain('presetBuyable');
  // Pay fact: smallest fitting, else smallest orderable (waitlistable),
  // never straight back to a possibly-disabled entry preset.
  const payLine = page.split('\n').find((l) => l.includes('const payFactPreset')) ?? '';
  expect(payLine).toContain('presetBuyable');
  expect(payLine).toContain('presetOrderable');
});

test('games index: quota-full games are not sold as open', () => {
  const index = read('src/pages/games/index.astro');
  expect(index).toContain('monthlySlotFits');
  expect(index).toContain("'quota'");
  expect(index).toContain('stateQuotaFull');
  const vi = read('src/lib/locales/surfaces-vi.ts');
  const en = read('src/lib/locales/surfaces-en.ts');
  // games section (first occurrence) carries the quota badge + CTA.
  expect(vi.indexOf('stateQuotaFull')).toBeLessThan(vi.indexOf('gameDetail:'));
  expect(en.indexOf('stateQuotaFull')).toBeLessThan(en.indexOf('gameDetail:'));
});

test('order scroll: never hides flash/substitution banners or centres a substitute', () => {
  const order = read('src/pages/order/index.astro');
  expect(order).toContain('data-selection-notice');
  const scrollBlock = order.slice(order.indexOf('Ux7: a deep-linked plan'));
  expect(scrollBlock).toContain("params.get('waitlist')");
  expect(scrollBlock).toContain("params.get('interest')");
  expect(scrollBlock).toContain('plan-unavailable');
  expect(scrollBlock).toContain('selected.dataset.id === planParam');
});

test('orderable: monthly game plan with unreadable RAM is not orderable', () => {
  const base = {
    panel_type: 'game', locations: ['Singapore, SG'], ram: '8 GB',
    provision_config: { eggId: 'factorio', dockerImage: 'example/factorio@sha256:abc' },
  };
  expect(shop.isCatalogProductOrderable(base as never)).toBe(true);
  expect(shop.isCatalogProductOrderable({ ...base, ram: '—' } as never)).toBe(false);
  expect(shop.isCatalogProductOrderable({ ...base, ram: '' } as never)).toBe(false);
});

test('panel: sleep:none copy leftovers (convert confirm, toggle, disk label, aria)', () => {
  const panel = read('src/components/GameServerPanel.astro');
  expect(panel).toContain('data-sleep-disk-label');
  // Convert confirm + toggle success branch on autoSleepDisabled.
  expect(panel).toContain('sleepState?.autoSleepDisabled');
  expect(panel).toContain('ph\\u00ed \\u0111\\u0129a khi t\\u1eafc m\\u00e1y');
});
