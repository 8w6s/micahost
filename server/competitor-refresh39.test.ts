import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

// Comp39 (2026-12-28): resource graphs / history.
// Absence verified first: FAQ q1-q29, legal and public copy had no
// resource-history answer (a18 only says the panel shows current
// CPU/RAM/disk/uptime), no chargeback or age/minor wording, no server
// clone/template surface beyond .micasnap, custom-domain/SSL already
// surfaces in the panel, scheduled-backup choice is already answered
// in a18 (auto 24h, keep 3, no customer schedule). Age/minor and
// chargeback need a policy decision; resource history is publishable
// from code truth alone.
// Competitors: BisectHosting Starbase stats panel shows CPU, memory,
// network, disk, TPS, chunks, entities (help article, crawl 22h);
// Pterodactyl stock charts start drawing when the page opens with no
// earlier history, while addons sell 24h/7d/30d history graphs
// (texus Usage Statistics, crawl 1d); Minepanel samples every minute
// with 1h-168h graphs, 7-day retention and threshold alerts (features
// page, crawl 2h).
// Micahost truth: game/code charts are in-page samples only (comp39
// fixed the window to 120 samples at the 2.5s poll so the -5m axis is
// honest; before that 30 samples over a 29s window wore a -5m axis).
// No server-side sample store, range picker, CSV export or threshold
// alerts for game/code. Proxmox VPS analytics reads RRD hour/day/week
// but draws only the latest 36 points; Docker-container VPS charts are
// 30 in-page samples at 4.5s and the timeframe tabs do not apply.
describe('comp39 resource graphs/history truth anchored to code', () => {
  test('game/code samples are in-page only; VPS RRD is capped at 36 points', () => {
    const game = read('src/components/GameServerPanel.astro');
    expect(game).toContain('const CHART_POINTS = 120;');
    expect(game).toContain('const CHART_WINDOW_MS = (CHART_POINTS - 1) * 2500;');
    expect(game).toContain('window.setInterval(() => { if (!document.hidden) void refreshResources(); }, 2500)');
    expect(game).toContain('Biểu đồ chỉ giữ khoảng 5 phút gần nhất');
    expect(game).toContain('no longer CPU/RAM history is stored');
    // No customer metrics-history store/export surface in server code.
    const proxmox = read('server/proxmox.ts');
    expect(proxmox).toContain("timeframe === 'day' || timeframe === 'week' ? timeframe : 'hour'");
    expect(proxmox).toContain('.slice(-36)');
    const vps = read('src/components/ServerControlPanel.astro');
    // Timeframe tabs only where RRD backs them, not Docker realtime.
    expect(vps).toContain('{(preview || hasProxmoxVm) && <div class="panel-timeframe-tabs"'); // hunt72: proxmoxReady also covers Docker
    expect(vps).toContain('pv.chartLiveNote');
    expect(vps).toContain('const windowMs = 29 * 4500;');
    expect(read('src/lib/locales/panel-vi.ts')).toContain('khung 1 giờ/24 giờ/7 ngày không áp dụng');
    expect(read('src/lib/locales/panel-en.ts')).toContain('the 1-hour/24-hour/7-day ranges do not apply');
  });

  test('FAQ q30 publishes the truth VI+EN with chip and count', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('Panel có biểu đồ CPU/RAM và xem lại lịch sử tài nguyên');
    expect(vi).toContain('chưa lưu lịch sử CPU/RAM/mạng của server game/code');
    expect(vi).toContain('giữ tối đa 120 mẫu trong chính trang đó (khoảng 5 phút');
    expect(vi).toContain('chỉ vẽ tối đa 36 điểm gần nhất của khung đã chọn');
    expect(vi).toContain('tối đa 30 mẫu, lấy khoảng mỗi 4,5 giây (khoảng 2 phút)');
    expect(vi).toContain('link đã điền sẵn thẻ [Hiệu năng] ở tiêu đề');
    expect(en).toContain('can I look back at resource history for 1 hour, 24 hours or 7 days?');
    expect(en).toContain('does not yet store CPU/RAM/network history for game/code servers');
    expect(en).toContain('keeping at most 120 samples inside that page (about 5 minutes');
    expect(en).toContain('draws at most the latest 36 points of the chosen range');
    expect(en).toContain('at most 30 samples, taken about every 4.5 seconds (about 2 minutes)');
    expect(en).toContain('pre-fills the [Performance] subject tag');
    expect(vi).toContain('chỉ lọc 35 câu hiện có');
    expect(en).toContain('only filters these 35 questions');
    const index = (read('src/pages/index.astro') + read('src/components/FaqSection.astro'));
    expect(index).toContain('[m.landing.faq.q30, m.landing.faq.a30]');
    expect(index).toContain('href="#faq-q30"');
  });
});
