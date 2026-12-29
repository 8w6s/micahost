import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

// Comp40 (2026-12-28): server cloning / split / templates.
// Absence verified first: FAQ q1-q30 + legal + public copy never answer
// clone/split/template (a21 covers transfer + .micasnap handover to
// another account, a8 covers version change); no chargeback or
// age/minor wording either, but those need a policy decision, while
// clone truth is publishable from code alone. Custom-domain/SSL
// already surfaces in the customer panel; scheduled-backup choice is
// answered in a18.
// Competitors (public, crawl dates from search index): uniz.host
// "Clone server" copies world/files/settings into a new separately
// charged server with a new address (help article, crawl 5h);
// Minepanel lists templates (Survival/Creative/SkyBlock/PvP presets)
// and clone-server copying configuration only, not world/files
// (features page, crawl 22h); texus Server Cloner for Pterodactyl is
// an admin extension copying settings + current files or a backup,
// not databases/subusers/schedules/backups (crawl 1d); HostLab Server
// Templates saves a set-up server (files, egg, image, startup,
// variables) for one-click install (BuiltByBit, crawl 2d).
// Micahost truth: no customer clone/split/template button; a second
// server is a separate paid service. Manual copy = .micasnap export
// + same-egg second service + import (secrets/manual jars excluded,
// import overwrites target). Recipes are setup-only templates (egg +
// pinned artifacts + config, no world/data). Backup restore and VM
// snapshot only overwrite/roll back the same service/VM; Proxmox
// template clone is admin provisioning.
describe('comp40 clone/split/template truth anchored to code', () => {
  test('no customer clone surface; .micasnap + recipe copy states limits', () => {
    const game = read('src/components/GameServerPanel.astro');
    expect(game).toContain('data-msnap-clone-note');
    expect(game).toContain('href="/faq/#faq-q31"');
    expect(read('src/lib/locales/panel-vi.ts')).toContain(
      'Chưa có nút nhân bản server hay chia gói',
    );
    expect(read('src/lib/locales/panel-en.ts')).toContain(
      'There is no clone-server or split-plan button yet',
    );
    // Recipe copy no longer promises an identical server.
    expect(read('src/lib/locales/surfaces-vi.ts')).toContain(
      'không gồm world/dữ liệu của server gốc',
    );
    expect(read('src/lib/locales/surfaces-en.ts')).toContain(
      'without world/data from the original server',
    );
    expect(read('src/lib/locales/surfaces-vi.ts')).not.toContain('dựng server giống hệt');
    expect(read('src/lib/locales/surfaces-en.ts')).not.toContain('rebuild the exact server');
  });

  test('FAQ q31 publishes the truth VI+EN with chip and count', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('Nhân bản (clone) server, chia gói thành nhiều server');
    expect(vi).toContain('chưa có nút nhân bản (clone/duplicate) server');
    expect(vi).toContain('mua một dịch vụ riêng, trả tiền riêng');
    expect(vi).toContain('Cách sao chép dữ liệu hiện có là thủ công bằng file .micasnap, 3 bước');
    expect(vi).toContain('khôi phục một bản sao lưu chỉ ghi đè chính dịch vụ đó');
    expect(vi).toContain('link đã điền sẵn thẻ [Nhân bản] ở tiêu đề');
    expect(en).toContain('Can I clone a server, split one plan into several servers');
    expect(en).toContain('Micahost has no clone/duplicate-server button');
    expect(en).toContain('a separate service you buy and pay for separately');
    expect(en).toContain('Copying data today is manual, with a .micasnap file, in 3 steps');
    expect(en).toContain('restoring a backup only overwrites that same service');
    expect(en).toContain('pre-fills the [Clone] subject tag');
    expect(vi).toContain('chỉ lọc 35 câu hiện có');
    expect(en).toContain('only filters these 35 questions');
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('[m.landing.faq.q31, m.landing.faq.a31]');
    expect(index).toContain('href="#faq-q31"');
    expect(read('src/lib/locales/legal-vi.ts')).toContain('"/faq/#faq-q31"');
    expect(read('src/lib/locales/legal-en.ts')).toContain('"/faq/#faq-q31"');
  });
});
