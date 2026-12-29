import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getMessages } from '../src/lib/i18n';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Ux18 (2026-12-27): disk truth at choice points + panel.
// Comp19/hunt52 published the model (fixed cap, what counts, backups
// separate quota, full-disk consequences, drive type unpublished) in
// FAQ/terms, and disk size was already printed at most choice points —
// but the cap semantics lived only in FAQ/terms: plan cards, compare
// matrix, games, code tiers, order (public + customer, incl. sticky
// bars), custom slider, session create/join/guest/detail, recipe use
// and upgrade showed a bare GB figure a buyer could read as unlimited.
// Panel showed usage vs cap on overview only, a fake "0 Bytes / 20 GB"
// when disconnected, no what-counts/near-full guidance in files,
// backups or settings, and EN users got a generic action error instead
// of the localized panel.diskQuota message on editor/generic writes.
describe('ux audit 18: disk cap truth at the choice point', () => {
  test('disk copy exists VI+EN: fixed cap, counts, backups separate, unpublished drive', () => {
    for (const lang of ['vi', 'en'] as const) {
      const pc = getMessages(lang).surfaces.pricingCompare;
      for (const text of [pc.diskShort, pc.codeDiskShort]) {
        expect(text.length).toBeGreaterThan(80);
        expect(text).not.toContain('NVMe');
      }
      expect(pc.diskStickyTag.length).toBeGreaterThan(10);
    }
    const vi = getMessages('vi').surfaces.pricingCompare;
    expect(vi.diskShort).toContain('trần dung lượng cố định');
    expect(vi.diskShort).toContain('không phải không giới hạn');
    expect(vi.diskShort).toContain('hạn mức riêng');
    expect(vi.diskShort).toContain('Chưa công bố loại ổ');
    const en = getMessages('en').surfaces.pricingCompare;
    expect(en.diskShort).toContain('fixed capacity cap, not unlimited');
    expect(en.diskShort).toContain('separate quota');
    expect(en.diskShort).toContain('not published per plan');
  });

  test('buying surfaces carry the disk note/tag before money', () => {
    expect(read('src/components/PlanCard.astro')).toContain('pc.diskStickyTag');
    expect(read('src/components/PlanCard.astro')).toContain('pc.codeDiskShort');
    const matrix = read('src/components/CatalogCompareMatrix.astro');
    expect(matrix).toContain('data-matrix-disk-note');
    expect(matrix).toContain('data-matrix-code-disk-note');
    expect(read('src/pages/games/index.astro')).toContain('data-games-disk-note');
    expect(read('src/pages/games/[slug].astro')).toContain('data-game-disk-note');
    expect(read('src/pages/code/index.astro')).toContain('data-code-disk-note');
    const order = read('src/pages/order/index.astro');
    expect(order).toContain('data-order-disk-note');
    expect(order).toContain('data-pub-sticky-disk-tag');
    // Sticky disclosure must wrap on 390px instead of clipping.
    expect(order).not.toContain('.public-sticky-total { display: grid; white-space: nowrap; }');
    const customer = read('src/components/CustomerWorkspace.astro');
    expect(customer).toContain('data-order-disk-note');
    expect(customer).toContain('data-mobile-disk-tag');
    expect(customer).toContain('data-custom-disk-note');
    expect(customer).toContain('data-upgrade-disk-note');
    // Upgrade wording must not claim only CPU/RAM move.
    expect(customer).not.toContain('total RAM limit only');
    expect(read('src/components/HostingPanel.astro')).toContain('data-upgrade-disk-note');
    expect(read('src/components/InterestBox.astro')).toContain('data-interest-disk-tag');
    expect(read('src/pages/code/index.astro')).toContain('data-sticky-disk-tag');
    expect(read('src/pages/games/[slug].astro')).toContain('data-sticky-disk-tag');
  });

  test('session/recipe/guest payers see disk semantics', () => {
    const session = read('src/components/SessionRental.astro');
    expect(session.split('pricingCompare.diskShort').length - 1).toBeGreaterThanOrEqual(4);
    expect(read('src/pages/sessions/guest/[token]/index.astro')).toContain('data-guest-disk-note');
    expect(read('src/components/EggRecipes.astro')).toContain('data-er-disk-note');
  });

  test('panel: honest usage, what counts, near-full path, backup quota separate', () => {
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).not.toContain("`0 Bytes / ${service?.disk || '20 GB'}`");
    expect(panel).toContain('data-files-disk-note');
    expect(panel).toContain('data-files-disk-usage');
    expect(panel).toContain('data-backup-disk-note');
    expect(panel).toContain('managed backups have a separate quota');
    expect(panel).toContain('xóa log/world/plugin cũ hoặc nâng gói');
    // Files-tab usage follows the same live metric updates as overview.
    expect(panel).toContain("querySelector<HTMLElement>('[data-files-disk-usage]')");
  });

  test('over-cap write error is the localized actionable message in EN too', () => {
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).not.toContain("fileLocale === 'en-US' ? g.jsActionErr");
    expect(panel).not.toContain("fileLocale === 'en-US' ? g.jsFetchErr");
    const en = read('src/lib/locales/errors-en.ts');
    expect(en).toContain("'panel.diskQuota': 'Plan disk is full");
    expect(en).toContain('Delete old files or upgrade');
    const api = read('src/pages/api/panel/[id]/[action].ts');
    expect(api).toContain("errJson(m, 'diskQuota', 413)");
  });
});
