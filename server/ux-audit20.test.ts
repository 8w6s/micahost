import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getMessages } from '../src/lib/i18n';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Ux20 (2026-12-27): update/maintenance truth at choice points + panel.
// Comp21/hunt54 published it (server frozen at provisioned version, no
// auto game update, no panel self-update button, support-confirmed
// change only, Rust force wipe / Bedrock client update can lock out,
// addon one-click update real, no maintenance window/notice commitment/
// scheduled restart, crash/node-restart auto-restart) at FAQ q12, terms,
// customer order, matrix, games, session, recipes and the panel version
// card — but the public order page (the direct VietQR pay point), the
// guest split-bill pay page, plan cards, the custom builder, renewal and
// upgrade never repeated it, code tiers had no runtime-freeze/
// maintenance wording at all, and the panel support prefill did not name
// a game update.
describe('ux audit 20: update/maintenance truth at the choice point', () => {
  test('public order repeats update truth in the trust note and sticky bar', () => {
    const order = read('src/pages/order/index.astro');
    expect(order).toContain('data-order-update-note');
    expect(order).toContain('pc.updateShort');
    expect(order).toContain('pc.codeUpdateShort');
    expect(order).toContain('data-pub-sticky-update-tag');
    expect(order).toContain('pc.updateStickyTag');
    expect(order).toContain('pc.codeUpdateStickyTag');
  });

  test('guest split-bill pay page carries the update note', () => {
    const guest = read('src/pages/sessions/guest/[token]/index.astro');
    expect(guest).toContain('data-guest-update-note');
    expect(guest).toContain('messages.pricingCompare.updateShort');
  });

  test('plan cards: game update tag, code runtime-freeze note', () => {
    const card = read('src/components/PlanCard.astro');
    expect(card).toContain('pc.updateStickyTag');
    expect(card).toContain('pc.codeUpdateShort');
  });

  test('renewal, upgrade, custom builder and customer order repeat it', () => {
    const ws = read('src/components/CustomerWorkspace.astro');
    expect(ws).toContain('data-renewal-update-note');
    expect(ws).toContain('data-upgrade-update-note');
    expect(ws).toContain('data-custom-update-note');
    // game + code order summary notes and the mobile sticky tag
    expect(ws.split('data-order-update-note').length - 1).toBeGreaterThanOrEqual(2);
    expect(ws).toContain('pricingCompareCopy.codeUpdateStickyTag');
  });

  test('matrix and code page carry the code update note', () => {
    expect(read('src/components/CatalogCompareMatrix.astro')).toContain('data-matrix-code-update-note');
    expect(read('src/pages/code/index.astro')).toContain('data-code-update-note');
  });

  test('games detail aside and mobile sticky repeat update truth', () => {
    const detail = read('src/pages/games/[slug].astro');
    expect(detail).toContain('data-game-update-aside-note');
    expect(detail).toContain('data-sticky-update-tag');
  });

  test('panel version support prefill names a game update', () => {
    const panel = read('src/components/GameServerPanel.astro');
    expect(panel).toContain('Yêu cầu cập nhật game / phiên bản / loại server');
    expect(panel).toContain('Game update / version / server type request');
  });

  test('code update copy is plain, bilingual and promises nothing new', () => {
    const vi = getMessages('vi').surfaces.pricingCompare;
    const en = getMessages('en').surfaces.pricingCompare;
    expect(vi.codeUpdateShort).toContain('không tự nâng');
    expect(vi.codeUpdateShort).toContain('Chưa có khung giờ bảo trì cố định');
    expect(vi.codeUpdateShort).toContain('không lịch khởi động lại định kỳ');
    expect(en.codeUpdateShort).toContain('does not upgrade itself');
    expect(en.codeUpdateShort).toContain('no fixed maintenance window');
    expect(en.codeUpdateShort).toContain('no scheduled restart cycle');
    expect(vi.codeUpdateStickyTag.length).toBeGreaterThan(0);
    expect(en.codeUpdateStickyTag.length).toBeGreaterThan(0);
    for (const copy of [vi.codeUpdateShort, en.codeUpdateShort]) {
      expect(copy).not.toMatch(/24\s*(giờ|hours?)/i);
      expect(copy.toLowerCase()).not.toContain('luôn mới nhất');
      expect(copy.toLowerCase()).not.toContain('always up to date');
    }
  });
});
