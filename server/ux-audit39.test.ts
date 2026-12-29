import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isPerformanceTicketSubject } from './support-notifications';
import { en } from '../src/lib/locales/en';
import { vi } from '../src/lib/locales/vi';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// UX39 (2026-12-28): mobile comprehension of charts/metrics, after
// comp39 (FAQ q30 truth: in-page ~5m samples, RRD 36 points) and
// hunt72 (unknown stats are null, gap breaks, disk —/cap). Friction
// measured in Chrome at 390px: chart meta read "TB 120% · Đỉnh 156%"
// (unexplained abbreviation), axis "-5m…nay" with no unit, network
// rates were bare arrows with no in/out words, SSR meta showed
// "TB 0%"/"0 MB" for unknown readings, an unknown/stale poll left the
// previous current value standing with only the state label changed,
// disk "— / cap" never said unmeasured ≠ empty, FAQ a30 was 4 wall
// paragraphs (longest 1,003 chars / 537px) whose ticket link rendered
// as the generic "trang tạo ticket", and the [Hiệu năng]/[Performance]
// prefill had none of the point-of-writing guidance security (ux35),
// accessibility (ux36) and data (ux38) get. Truth unchanged: no
// server-side history, no disk measurement, no attachments.
describe('ux39 charts/metrics comprehension', () => {
  test('performance subject detection follows the published tag, not bare lag', () => {
    expect(isPerformanceTicketSubject('[Hiệu năng] Server Minecraft lag buổi tối')).toBe(true);
    expect(isPerformanceTicketSubject('[Performance] Minecraft server lags')).toBe(true);
    expect(isPerformanceTicketSubject('[Lag] TPS thấp')).toBe(true);
    expect(isPerformanceTicketSubject('Hiệu năng server kém buổi tối')).toBe(true);
    expect(isPerformanceTicketSubject('performance issue on my VPS')).toBe(true);
    // A bare generic opener is a normal support subject, not the
    // published format; it must not hijack the form guide.
    expect(isPerformanceTicketSubject('Server bị lag khi đông người')).toBe(false);
    expect(isPerformanceTicketSubject('Lag spikes every evening')).toBe(false);
    expect(isPerformanceTicketSubject('[Bảo mật] Khu vực khách hàng')).toBe(false);
    expect(isPerformanceTicketSubject('[Dữ liệu] Server Minecraft')).toBe(false);
  });

  test('game panel chart labels spell out average, axis unit and net direction', () => {
    const game = read('src/components/GameServerPanel.astro');
    expect(game).toContain("const chartAvgLabel = lang === 'en' ? 'Average' : 'Trung bình';");
    expect(game).toContain("const chartAxisStart = lang === 'en' ? '-5 min' : '-5 phút';");
    expect(game).toContain("editorIsEn() ? 'Average' : 'Trung bình'");
    expect(game).not.toContain("'TB'");
    expect(game).not.toContain("'Avg'");
    expect(game).not.toContain('<span>-5m</span>');
    // Network rates carry in/out words, not bare arrows.
    expect(game).toContain("{lang === 'en' ? 'In' : 'Vào'}");
    expect(game).toContain("{lang === 'en' ? 'Out' : 'Ra'}");
    // VI preview decimals use the comma the live formatter prints.
    expect(game).toContain("'Trung bình 3,2 GiB · Đỉnh 3,6 GiB'");
    expect(game).toContain("'18,4 KiB/s'");
    // Landing console demo removed 2026-12-29; panel axis asserted above.
  });

  test('unknown/stale readings never stand as live zeros or stale currents', () => {
    const game = read('src/components/GameServerPanel.astro');
    // SSR meta: unknown is —, never 0% / 0 MB.
    expect(game).not.toContain(": '0%'}");
    expect(game).not.toContain(": '0 MB'}");
    expect(game).toContain('data-chart-stale-note');
    expect(game).toContain('Số trên biểu đồ có thể đã cũ');
    expect(game).toContain('The chart numbers may be out of date');
    // Client: unknown drops the current value and shows the note;
    // a failed poll shows it too.
    expect(game).toContain('const statsUnknown = !Number.isFinite(input.cpu)');
    expect(game).toContain('staleNote.hidden = !statsUnknown');
    expect(game).toContain('staleNote.hidden = false');
    // Disk — explains itself at the stat and in the files note.
    expect(game).toContain('data-disk-unknown-note');
    expect(game).toContain('chưa đo dung lượng đang dùng, không phải đĩa trống');
    expect(game).toContain('usage not measured yet, not an empty disk');
    // Panel links to the explanation and (for owners) the lag ticket.
    expect(game).toContain('href="/faq/#faq-q30"');
    expect(game).toContain('Giải thích biểu đồ & lịch sử tài nguyên');
    expect(game).toContain('Báo lag kèm số biểu đồ');
    expect(game).toContain('[Hiệu năng] ');
  });

  test('VPS docker charts get an axis and plain live wording VI+EN', () => {
    const vps = read('src/components/ServerControlPanel.astro');
    expect(vps).toContain('pv.chartAxisOldest');
    expect(vps).toContain('pv.chartAxisNewest');
    const panelVi = read('src/lib/locales/panel-vi.ts');
    const panelEn = read('src/lib/locales/panel-en.ts');
    expect(panelVi).toContain("chartAxisOldest: 'mẫu cũ nhất'");
    expect(panelVi).toContain('trực tiếp');
    expect(panelVi).not.toContain('· Realtime');
    expect(panelEn).toContain("chartAxisOldest: 'oldest sample'");
    expect(panelEn).toContain('· Live');
  });

  test('FAQ a30 scans as short paragraphs and names its ticket link', () => {
    for (const faq of [vi.landing.faq, en.landing.faq]) {
      const paras = faq.a30.split(/\n\n+/);
      expect(paras.length).toBeGreaterThanOrEqual(10);
      for (const para of paras) expect(para.length).toBeLessThan(500);
    }
    expect(vi.landing.faq.a30).toContain('khớp trục -5 phút đến nay');
    expect(en.landing.faq.a30).toContain('matching the -5 min to now axis');
    // No attachment promise the ticket form cannot keep.
    expect(vi.landing.faq.a30).toContain('chưa đính kèm ảnh chụp biểu đồ được');
    expect(en.landing.faq.a30).toContain('cannot attach chart screenshots yet');
    // Tagged prefill links render with their tag, not a generic label.
    const legalVi = read('src/lib/locales/legal-vi.ts');
    const legalEn = read('src/lib/locales/legal-en.ts');
    expect(legalVi).toContain('"trang tạo ticket [Hiệu năng]"');
    expect(legalVi).toContain('"/faq/#faq-q30": "câu hỏi biểu đồ và lịch sử tài nguyên ở trang hỏi đáp"');
    expect(legalEn).toContain('"the [Performance] ticket form"');
    expect(legalEn).toContain('"/faq/#faq-q30": "the charts and resource-history question on the FAQ page"');
    expect((read('src/pages/index.astro') + read('src/components/FaqSection.astro'))).toContain('[part.href] ||');
    expect(read('src/components/LegalPage.astro')).toContain('legalLinkLabels[part.href] ||');
  });

  test('[Performance] guide/placeholder/hint wiring matches the other tags VI+EN', () => {
    const workspace = read('src/components/CustomerWorkspace.astro');
    expect(workspace).toContain('isPerformanceTicketSubject(ticketSubjectPrefill)');
    expect(workspace).toContain('data-ticket-performance-guide');
    expect(workspace).toContain('c.support.performanceGuideBody');
    expect(workspace).toContain('c.support.performanceSubjectPlaceholder');
    expect(workspace).toContain('c.support.performanceBodyPlaceholder');
    // Fourth tagged flow is grouped, not stacked loose (ux38 backlog).
    expect(workspace).toContain('data-ticket-prefill-group');
    expect(workspace).toContain('c.support.prefillGroupTitle');
    expect(workspace).toContain('c.support.performancePrefillLink');
    const thread = read('src/components/TicketThread.astro');
    expect(thread).toContain('data-ticket-performance-reply-hint');
    expect(thread).toContain('t.performanceReplyHint');
    expect(thread).toContain("'[Performance] ' : '[Hiệu năng] '");
    for (const rel of ['src/lib/locales/customer-vi.ts', 'src/lib/locales/customer-en.ts']) {
      const copy = read(rel);
      expect(copy).toContain('performanceGuideTitle');
      expect(copy).toContain('performancePrefillLink');
      expect(copy).toContain('prefillGroupTitle');
    }
    expect(read('src/lib/locales/customer-vi.ts')).toContain('chưa đính kèm ảnh chụp biểu đồ được');
    expect(read('src/lib/locales/customer-en.ts')).toContain('chart screenshots cannot be attached yet');
    expect(vi.ticketThread.performanceReplyHint).toContain('giờ lag theo giờ Việt Nam');
    expect(en.ticketThread.performanceReplyHint).toContain('lag time in Vietnam time');
  });
});
