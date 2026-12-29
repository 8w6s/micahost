import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');
const serverSrc = () => readdirSync(join(import.meta.dir), { recursive: true })
  .filter((f) => String(f).endsWith('.ts') && !String(f).endsWith('.test.ts'))
  .map((f) => readFileSync(join(import.meta.dir, String(f)), 'utf8'))
  .join('\n');

// Comp31 (2026-12-28): status page / uptime / incident communication.
// Competitors publish it: AZDIGI SLA (VN, crawl 13 hours) 99.9% uptime
// commitment, maintenance email >=24h before (emergency >=10 min),
// automatic monitoring alerts, NOC response within 15 min, incident
// email if it persists, ticket within 7 days for compensation.
// Shockbyte (crawl 3 hours / 14 days) public status page with 26
// components, incident + scheduled-maintenance history. BisectHosting
// (crawl 16 hours) server-status page with open/resolved network
// issues and maintenance notices. Nodecraft (crawl 2 days) incident
// timeline with component states. OVHcloud (crawl 4 days) status
// history + scheduled maintenance calendar; Hetzner (crawl 3 hours)
// incident/maintenance history.
// Micahost truth: /status/ is configuration readiness only (published
// plans, saved payment config, enabled/paused node counts from the
// enabled flag; hunt64 added counts-only agent-probe warnings). Internal agent
// probe (60s default) + coarse public /api/health + gated /metrics
// exist for operators/external monitors (docs only, no monitor
// configured in code), but there is no measured uptime %, incident
// history, subscribe/RSS/webhook, announcement system (only a
// 280-char login banner), maintenance calendar/advance-notice promise,
// or automated SLA credit — SLA is a 99.5% target reviewed manually
// by ticket against operating logs.
describe('comp31 status/uptime/incident truth anchored to code', () => {
  test('status page reads config counts only, never live probe state', () => {
    const page = read('src/pages/status/index.astro');
    // Hunt64 superseded the config-only rule: the page now also reads
    // counts-only agent probe summaries so an enabled-but-dead agent
    // cannot show green, and it loads driver/location/enabled only
    // (no node names/endpoints/tokens in public scope).
    expect(page).toContain('listPublicInfraNodes()');
    expect(page).toContain('node.enabled === 1');
    expect(page).not.toContain('agent_status');
    expect(page).not.toContain('agent_last_seen');
    expect(page).toContain('summarizeAgentHealth');
    expect(page).not.toContain('node.name');
    expect(page).toContain('data-status-truth');
    // No incident/announcement/subscription tables or systems.
    const src = serverSrc();
    expect(src).not.toMatch(/CREATE TABLE[^;]*(incident|announcement|status_subscri)/i);
    expect(src.toLowerCase()).not.toContain('incident_history');
    expect(src.toLowerCase()).not.toContain('status_subscribers');
    // Only announcement-like surface is the login banner (auth form).
    expect(src).toContain('login_banner_text');
    expect(read('src/components/AuthForm.astro')).toContain('login_banner_enabled');
  });

  test('health/metrics are operator surfaces; agent probe is internal', () => {
    expect(read('src/pages/api/health.ts')).toContain('public health is a coarse status only');
    expect(read('server/health.ts')).toContain('publicHealthReport');
    expect(read('server/metrics.ts')).toContain('never public');
    const probe = read('server/agent-health.ts');
    expect(probe).toContain('60_000');
    expect(probe).toContain('probeDueAgentNodes');
    // External monitor/alerting is documented, not configured in code.
    expect(read('docs/production-deploy.md')).toContain('Uptime monitor');
    expect(read('server/launch-readiness.ts')).toContain('external monitors can read detailed /health');
  });

  test('FAQ q22, status labels, order/panel notes and SLA copy say the truth', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    for (const [copy, needles] of [
      [vi, ['q22:', 'không phải giám sát uptime theo thời gian thực', 'lịch sử sự cố', 'đăng ký nhận thông báo sự cố/bảo trì', 'node đang bật', 'xét thủ công qua ticket', 'Có node bật (cấu hình)']],
      [en, ['q22:', 'not real-time uptime monitoring', 'incident history', 'subscribe button for incident/maintenance', 'node enabled', 'reviewed manually via a ticket', 'Node enabled (config)']],
    ] as const) {
      for (const needle of needles) expect(copy).toContain(needle);
    }
    expect((read('src/pages/index.astro') + read('src/components/FaqSection.astro'))).toContain('[m.landing.faq.q22, m.landing.faq.a22]');
    expect(read('src/lib/locales/surfaces-vi.ts')).toContain('statusShort:');
    expect(read('src/lib/locales/surfaces-en.ts')).toContain('statusStickyTag:');
    expect(read('src/components/CustomerWorkspace.astro')).toContain('data-order-status-note');
    expect(read('src/components/CustomerWorkspace.astro')).toContain('data-mobile-status-tag');
    expect(read('src/pages/order/index.astro')).toContain('data-order-status-note');
    expect(read('src/components/GameServerPanel.astro')).toContain('data-panel-status-note');
    expect(read('src/lib/locales/legal-vi.ts')).toContain('không tự động theo số đo uptime công khai');
    expect(read('src/lib/locales/legal-en.ts')).toContain('not credited automatically from a public uptime measurement');
    // No public copy claims a measured uptime figure.
    for (const copy of [vi, en]) {
      expect(copy).not.toMatch(/uptime (đã đo|thật)[: ]+\d/i);
      expect(copy).not.toContain('99,9%');
      expect(copy).not.toContain('99.9%');
    }
  });
});
