import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { smoothAreaPath } from '../src/lib/chart';

const root = join(import.meta.dir, '..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

// Hunt72 (2026-12-28): adversarial charts/metrics truth.
// Critical/high found: game disk was hardcoded 0 B (unmeasured, cap
// also 0); a failed Docker/agent stats read became charted zeros and
// the next real net counter read as a giant rate spike; one failed
// resources poll froze the game panel forever under a "-5m … now"
// axis; hidden-tab gaps were sine-bridged and avg/peak covered more
// than the axis; comp39's Docker timeframe-tab hide never fired
// because proxmoxReady includes dockerReady; Docker VPS CPU clamped
// at 100% on multi-core plans; RRD net/disk charts had no scale or
// time axis and mixed rate/cumulative net labels; demo charts drew
// curves inconsistent with their labelled scale/values (game preview,
// hero 1-hour axis, VPS demo range); revenue analytics clamped
// refund-negative days to zero and totals covered a wider window
// than the chart.
describe('hunt72 charts/metrics truth', () => {
  test('unknown stats and unmeasured disk are null, never charted zeros', () => {
    const api = read('src/pages/api/panel/[id]/[action].ts');
    expect(api).toContain('disk_bytes: null');
    expect(api).toContain('status.statsAvailable === false ? null : status.cpuPercent');
    expect(api).not.toContain('disk_bytes: 0');
    const page = read('src/pages/panel/[id].astro');
    expect(page).not.toContain('disk_bytes: 0');
    expect(page).toContain('disk: parseSpecMb(service.disk, 0)');
    const docker = read('server/docker.ts');
    expect(docker).toContain('statsAvailable = false');
    // RAM semantics match the agent: usage minus inactive cache.
    expect(docker).toContain('memDetail.inactive_file');
    const agent = read('server/mica-agent.ts');
    expect(agent).toContain('statsAvailable: !status.running || stats !== null');
    const game = read('src/components/GameServerPanel.astro');
    expect(game).toContain("v === null || v === undefined ? Number.NaN : Number(v)");
    expect(game).toContain('— / ${formatBytes(max)}');
    expect(game).not.toContain('12.4 GB / 80 GB');
    // SSR net counters are cumulative, not a rate.
    expect(game).not.toContain('formatBytes(usage.network_rx_bytes) : \'0 B\'');
  });

  test('poll failure retries; gaps break the line; avg/peak stay in-window', () => {
    const game = read('src/components/GameServerPanel.astro');
    expect(game).not.toContain('connected = false;');
    expect(game).toContain('now - arr[0].t > CHART_WINDOW_MS');
    expect(game).toContain('sample.t - arr[i - 1].t > 7500');
    expect(game).toContain('smoothSegmentedPath(segments.flatMap');
    expect(game).toContain('now - lastNetSample.at <= 10_000');
    const vps = read('src/components/ServerControlPanel.astro');
    expect(vps).toContain('sample.t - samples[i - 1].t > 13_500');
    expect(vps).toContain('st.statsAvailable !== false');
  });

  test('VPS ranges, CPU scale, RRD scale/axis and rate labels are honest', () => {
    const vps = read('src/components/ServerControlPanel.astro');
    expect(vps).toContain('{(preview || hasProxmoxVm) && <div class="panel-timeframe-tabs"');
    expect(vps).toContain('const dockerCpuMax = Math.max(100, Math.round(parseSpecCores(service.cpu) * 100));');
    expect(vps).not.toContain('v: Math.min(100, Math.max(0, st.cpuPercent))');
    expect(vps).toContain('0–{networkMaxLabel}');
    expect(vps).toContain('0–{diskMaxLabel}');
    expect(vps).toContain('panel-chart-axis');
    expect(vps).toContain('finiteCount(cpuSeries)');
    expect(vps).toContain('`${formatBytes(latestRrd.netin, dateLocale)}/s`');
    const demo = read('src/pages/panel/servers/demo/index.astro');
    expect(demo).toContain('demoStepSec');
    expect(demo).not.toContain('(17 - index) * 200');
  });

  test('demo curves match their labelled values and the 5-minute truth', () => {
    const game = read('src/components/GameServerPanel.astro');
    expect(game).toContain('${chartAvgLabel} 120% · ${chartPeakLabel} 156%'); // ux39: spelled out, no Avg/TB
    expect(game).toContain("{preview ? '148%'");
    // Last CPU point y for 148/400 on the live scale: 46-148/400*44=29.7.
    expect(game).toContain('240 29.7');
    // Landing console demo removed 2026-12-29; axis unit lives in panel.
    expect(game).toContain("const chartAxisStart = lang === 'en' ? '-5 min' : '-5 phút';");
    const vi = read('src/lib/locales/vi.ts');
    expect(vi).toContain('Đĩa chưa đo dung lượng đang dùng trong panel');
  });

  test('revenue chart shows refund-negative days; totals match chart window', () => {
    const chart = read('src/components/AnalyticsChart.astro');
    expect(chart).toContain('const scaleMin = rawMin < 0');
    expect(chart).toContain('smoothAreaPath(points, zeroY)');
    expect(chart).toContain('ac.netAfterRefund');
    const analytics = read('server/shop/analytics.ts');
    // Round9: VN-midnight startBound is day-index arithmetic now
    // (fixed +07 offset), not a Date.parse of T00:00:00+07:00.
    expect(analytics).toContain('const startBound = (todayIndex - (safeDays - 1)) * DAY_MS - VN_OFFSET_MS;');
    expect(analytics).not.toContain('const startBound = now - safeDays * 86_400_000;');
  });

  test('smoothAreaPath never leaks NaN from non-finite endpoints', () => {
    const d = smoothAreaPath([{ x: NaN, y: 1 }, { x: 0, y: 10 }, { x: 50, y: 20 }, { x: Infinity, y: 1 }], 100);
    expect(d).not.toContain('NaN');
    expect(d).not.toContain('Infinity');
    expect(d.endsWith('L 50 100 L 0 100 Z')).toBe(true);
  });
});
