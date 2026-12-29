import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { DEFAULT_PRICING_CONFIG, diskFeeMonthlyForRamVnd, mergePricingConfig } from './pricing';
import { legalVi } from '../src/lib/locales/legal-vi';
import { legalEn } from '../src/lib/locales/legal-en';
import { vi } from '../src/lib/locales/vi';
import { en } from '../src/lib/locales/en';
import { surfacesVi } from '../src/lib/locales/surfaces-vi';
import { surfacesEn } from '../src/lib/locales/surfaces-en';
import { siteConfig } from '../src/lib/site-config';

const read = (rel: string) => readFileSync(rel, 'utf8');

// Round 12: documentation truth vs code. Each assertion pins a claim that
// had drifted from the code (hero/demo pricing, terms metering, crash
// restart, dead pricing knob, old node gate, stale docs/env list).

test('hero sleep claim is play-hours only; disk fee still named', () => {
  const src = read('src/pages/index.astro');
  expect(src).toContain('world-keeping fee by the day');
  expect(src).toContain('phí giữ world tính theo ngày');
  expect(src).not.toContain('sleep hours ${fmtVnd(siteConfig.landing.sleepHourlyVnd)}');
  expect(src).not.toContain('giờ ngủ ${fmtVnd(siteConfig.landing.sleepHourlyVnd)}');
});

test('demo panel sample is one coherent 4GB tier', () => {
  const cfg = DEFAULT_PRICING_CONFIG;
  expect(cfg.hourlyLadderVnd['4']).toBe(360);
  expect(diskFeeMonthlyForRamVnd(4, cfg)).toBe(5_000);
  expect(siteConfig.sleepPreview.diskFeeMonthlyCapVnd).toBe(5_000);
  expect(Number(siteConfig.sleepPreview.diskFeePerDayVnd)).toBe(Math.ceil(5_000 / 30));
  const panel = read('src/components/GameServerPanel.astro');
  // 1h12m = 5 started blocks x 90; 18h30m = 74 blocks x 90; disk 12 x 167.
  expect(panel).toContain('360 ₫/hour · 90 ₫/15 min');
  expect(panel).toContain('1h 12m · 450 ₫');
  expect(panel).toContain('18h 30m · 6,660 ₫');
  expect(panel).toContain('2,004 ₫');
  expect(panel).not.toContain('100 ₫/hour · 25 ₫/15 min');
});

test('terms sleep metering: 15-minute minimum, disk grace + waiver', () => {
  const viText = [...legalVi.terms.sections[5].paragraphs, ...legalVi.terms.sections[5].bullets].join('\n');
  const enText = [...legalEn.terms.sections[5].paragraphs, ...legalEn.terms.sections[5].bullets].join('\n');
  expect(viText).toContain('tối thiểu 15 phút');
  expect(enText).toContain('minimum of 15 minutes');
  expect(viText).not.toContain('tối thiểu một block');
  expect(enText).not.toContain('minimum of one block');
  expect(viText).toContain('ngủ ngắn không mất phí');
  expect(enText).toContain('short naps cost no disk fee');
  expect(viText).toContain('không hoàn lại');
  expect(enText).toContain('not refunded');
});

test('crash restart copy excludes sleeping/stopped/session-ended', () => {
  expect(vi.landing.faq.a12).toContain('đang ngủ, đang dừng, hết buổi');
  expect(en.landing.faq.a12).toContain('sleeping, stopped, session-ended');
  expect(vi.landing.faq.a18).toContain('đang ngủ/dừng/hết buổi không tự thức');
  expect(en.landing.faq.a18).toContain('sleeping/stopped/session-ended servers do not wake');
});

test('dead Code Mini trial knob is gone; stored value is ignored', () => {
  for (const rel of [
    'server/pricing.ts',
    'src/components/AdminCoupons.astro',
    'src/pages/admin/[...section].astro',
    'src/lib/locales/surfaces-vi.ts',
    'src/lib/locales/surfaces-en.ts',
  ]) {
    expect(read(rel)).not.toContain('codeMiniTrialDays');
    expect(read(rel)).not.toContain('promo_code_trial_days');
  }
  const merged = mergePricingConfig({ promo: { codeMiniTrialDays: 30 } }) as unknown as Record<string, unknown>;
  expect((merged.promo as Record<string, unknown>).codeMiniTrialDays).toBeUndefined();
});

test('admin pricing form ranges match code caps; preset fills all', () => {
  const form = read('src/components/AdminCoupons.astro');
  expect(form).toContain('name="topup_bonus_percent" type="number" min="0" max="10"');
  expect(form).not.toContain('name="topup_bonus_percent" type="number" min="0" max="50"');
  expect(form).toContain('monthly_quota_percent: approved.monthlyQuotaPercentOfNode');
  expect(form).toContain('topup_bonus_min: approved.topupBonusMinVnd');
  expect(form).toContain('card_credit_percent: approved.cardTopupCreditBps / 100');
});

test('old 60-70% node readout is reference only everywhere', () => {
  expect(surfacesVi.adminPublish.gateLead).toContain('không còn là cổng đặt node');
  expect(surfacesEn.adminPublish.gateLead).toContain('no longer the ordering gate');
  expect(surfacesVi.adminPublish.gateReached).not.toContain('đủ điều kiện cân nhắc đặt node');
  expect(surfacesEn.adminPublish.gateReached).not.toContain('can be considered');
  const deploy = read('docs/production-deploy.md');
  expect(deploy).not.toContain('chạm 60–70% mới đặt node');
  expect(deploy).toContain('stock Singapore orderable mới đặt node');
});

test('README + env list match seed and operator variables', () => {
  const readme = read('README.md');
  expect(readme).not.toContain('Starter catalog templates have no price');
  expect(readme).toContain('game/code drafts carry suggested prices');
  expect(readme).not.toContain('SYS-GAME node provisioning');
  const env = read('.env.example');
  expect(env).not.toContain('every variable the code reads');
  for (const key of [
    'MICAHOST_DOMAIN', 'MICAHOST_TRUSTED_PROXY_IPS', 'MICAHOST_SNAP_WINDOW_DAYS',
    'MICAHOST_SNAP_WINDOW_DELETE', 'MICAHOST_ADMIN_OTP_EMERGENCY_DISABLE',
    'MICAHOST_WAKE_PROXY_EMBEDDED', 'MICAHOST_ENABLE_WEB_PANEL_PROTOTYPE',
    'MICAHOST_ENV_FILE', 'MICAHOST_CARD_ENABLED',
  ]) {
    expect(env).toContain(key);
  }
});

test('code billing note numbers come from live pricing config', () => {
  expect(surfacesVi.code.billingNote).toContain('{miniFirst}');
  expect(surfacesEn.code.billingNote).toContain('{miniFirst}');
  expect(surfacesVi.code.billingNote).not.toContain('4.500');
  const page = read('src/pages/code/index.astro');
  expect(page).toContain('getPricingConfig().promo.codeMiniFirstMonthVnd');
  expect(page).toContain('CODE_TIER_HOURLY_VND.mini');
});

test('stale docs no longer present superseded prices/status as current', () => {
  const roadmap = read('docs/unique-roadmap.md');
  expect(roadmap).not.toContain('20.000 ₫ sàn');
  expect(roadmap).toContain('8.000 ₫ / 6–8GB 14.000');
  const sleep = read('docs/auto-sleep.md');
  expect(sleep).not.toContain('chỉ áp cho giờ chơi, không áp phí đĩa');
  expect(sleep).toContain('tổng giờ chơi + phí đĩa');
  expect(sleep).not.toContain('Chưa làm: checkout 0 ₫');
  const ovh = read('docs/ovh-source.md');
  expect(ovh).not.toContain('**Chưa xác nhận**');
  expect(ovh).toContain('Không có variant Singapore');
  const pricing = read('docs/pricing.md');
  expect(pricing).toContain('S$96,24');
  // Session price comments in code match the approved ladder.
  expect(read('server/pricing.ts')).not.toContain('sàn 20k');
  expect(read('server/session-rental.ts')).not.toContain('20k sàn');
  expect(DEFAULT_PRICING_CONFIG.session3hVnd).toEqual({
    le4Gb: 8_000, gb6To8: 14_000, gb12: 20_000, gb16: 26_000,
  });
});
