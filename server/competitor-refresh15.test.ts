import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp15 (2026-12-27): network location, ping and DDoS protection.
// Competitors publish this as a headline: KingHost (crawl 1 day)
// advertises in-Vietnam hosting behind an always-on anti-DDoS layer
// at no extra cost; Curt Creation's Vietnam page (crawl 2 days)
// publishes per-city Singapore ping estimates labelled as estimates,
// not guarantees, plus inline anti-DDoS filtering; PlaySafe
// (updated 45 days, crawl 10h), Hostd (crawl 4h) and MagicHosting
// (updated 3 days, crawl 5h) all state DDoS protection included on
// every plan, MagicHosting adding it does not guarantee an attack
// will never be noticeable. Micahost truth today: Singapore location
// and an estimated, not-yet-measured 30-50ms ping are already
// disclosed on games/pricing/order surfaces, but public copy said
// nothing at all about DDoS protection — the only mention was the
// ban on launching attacks. Internally, protection is a deploy-time
// provider configuration per node IP and game/port (docs/deploy.md,
// docs/ovh-source.md), to be confirmed on the provider console once
// a real node exists, so no included-protection promise can be made
// yet. Copy-only fix, feature freeze; no protection promised, SLA
// and prices unchanged.
describe('competitor-refresh15 network/ping/DDoS truth is public and true', () => {
  test('logic behind the published network model exists', () => {
    // Singapore + estimated ping already disclosed on buying surfaces.
    const surfacesVi = read('src/lib/locales/surfaces-vi.ts');
    expect(surfacesVi).toContain('Gói ghi khu vực Singapore thì máy đặt ở Singapore, ping từ Việt Nam ước tính khoảng 30–50ms (ước tính, chưa đo trên node thật; chỉ bán khi đã có node/stock Singapore thật).');
    const surfacesEn = read('src/lib/locales/surfaces-en.ts');
    expect(surfacesEn).toContain('not yet measured on the real node');
    expect(read('src/pages/games/index.astro')).toContain('pingShort');
    expect(read('src/pages/order/index.astro')).toContain('pc.pingShort');
    // DDoS filtering is provider/node configuration per game/port at
    // deploy time, confirmed on the console with a real node — not a
    // built-in panel feature that could be promised per plan today.
    expect(read('docs/deploy.md')).toContain('Bật Game DDoS Protection của OVH');
    expect(read('docs/deploy.md')).toContain('theo từng game/port bán ra (console OVH)');
    expect(read('docs/ovh-source.md')).toContain('cấu hình theo từng IP + port/game');
    expect(read('docs/ovh-source.md')).toContain('xác nhận lại trên console khi có máy');
    // SLA compensation/exclusion text the copy points at exists.
    const legalVi = read('src/lib/locales/legal-vi.ts');
    expect(legalVi).toContain('sự cố bất khả kháng từ nhà mạng tuyến quốc tế');
    // No public surface claims included/always-on DDoS protection.
    for (const rel of ['src/lib/locales/vi.ts', 'src/lib/locales/en.ts', 'src/lib/locales/legal-vi.ts', 'src/lib/locales/legal-en.ts', 'src/lib/locales/surfaces-vi.ts', 'src/lib/locales/surfaces-en.ts']) {
      const text = read(rel);
      expect(text).not.toContain('chống DDoS bật sẵn');
      expect(text).not.toContain('DDoS protection is included');
      expect(text).not.toContain('DDoS protection on every plan');
      expect(text).not.toContain('always-on DDoS');
    }
  });

  test('VI copy: FAQ and terms state Singapore ping estimate and no promised DDoS layer', () => {
    const vi = read('src/lib/locales/vi.ts');
    expect(vi).toContain("q6: 'Máy đặt ở đâu, ping thế nào và có chống DDoS không?'");
    expect(vi).toContain('ping từ Việt Nam ước tính khoảng 30–50ms, chưa đo trên node thật');
    expect(vi).toContain('Micahost chưa công bố hay cam kết một lớp chống DDoS riêng gồm sẵn cho mọi gói, mọi game và mọi cổng');
    expect(vi).toContain('trang gói hoặc panel không ghi rõ thì đừng hiểu là đã gồm');
    expect(vi).toContain('không có cam kết riêng cho trường hợp bị tấn công');
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('[m.landing.faq.q6, m.landing.faq.a6],');
    const legal = read('src/lib/locales/legal-vi.ts');
    expect(legal).toContain('Mạng, ping và tấn công từ bên thứ ba: gói ghi khu vực Singapore thì máy đặt ở Singapore');
    expect(legal).toContain('Micahost chưa công bố hay cam kết lớp chống DDoS riêng gồm sẵn cho mọi gói/game/cổng');
    expect(legal).toContain('bồi thường gián đoạn (nếu có) xét theo trang SLA hiện hành');
  });

  test('EN copy mirrors VI', () => {
    const en = read('src/lib/locales/en.ts');
    expect(en).toContain("q6: 'Where are servers hosted, what is the ping, and is DDoS protection included?'");
    expect(en).toContain('ping from Vietnam is estimated around 30–50ms, not yet measured on the real node');
    expect(en).toContain('Micahost has not published or promised a dedicated DDoS-protection layer included with every plan, game and port');
    expect(en).toContain('do not assume it is included');
    expect(en).toContain('with no separate promise for attack cases');
    const legal = read('src/lib/locales/legal-en.ts');
    expect(legal).toContain('Network, ping and third-party attacks: plans listing Singapore run in Singapore');
    expect(legal).toContain('Micahost has not published or promised a dedicated DDoS-protection layer included with every plan, game and port');
    expect(legal).toContain('interruption compensation, if any, follows the current SLA page');
  });
});
