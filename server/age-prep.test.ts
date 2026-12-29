import { expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { readFileSync } from 'node:fs';
import { agePolicyDecided, evaluateAgeGate, readAgeGateConfig } from './age-gate';
import { buildLaunchChecks, type LaunchSnapshot } from './launch-readiness';
import { validateProductionEnv } from './env-validation';

/* Minimum-age launch blocker prep (comp43 gate): policy undecided,
 * gate off by default, checklist must never fake-green. */

test('age-prep: unset env = undecided, gate off, current behaviour unchanged', () => {
  const config = readAgeGateConfig({});
  expect(config).toEqual({
    registerMinAge: null, purchaseMinAge: null, enforcedAck: false, invalid: [],
  });
  expect(agePolicyDecided(config)).toBe(false);
  // No attestation needed while undecided — exactly today's register/buy.
  expect(evaluateAgeGate(config, 'register')).toEqual({ allowed: true, reason: 'gate-off' });
  expect(evaluateAgeGate(config, 'purchase')).toEqual({ allowed: true, reason: 'gate-off' });
});

test('age-prep: decided thresholds fail closed without attestation, flag-only attestation passes', () => {
  const config = readAgeGateConfig({
    MICAHOST_MIN_AGE_REGISTER: '13', MICAHOST_MIN_AGE_PURCHASE: '18',
  });
  expect(agePolicyDecided(config)).toBe(true);
  expect(evaluateAgeGate(config, 'register')).toEqual({
    allowed: false, reason: 'attestation-required',
  });
  const attested13 = { attestedMinAge: 13, attestedAt: 1_700_000_000_000 };
  expect(evaluateAgeGate(config, 'register', attested13)).toEqual({
    allowed: true, reason: 'attested',
  });
  // A 13+ attestation does not satisfy an 18+ purchase gate.
  expect(evaluateAgeGate(config, 'purchase', attested13)).toEqual({
    allowed: false, reason: 'below-minimum',
  });
});

test('age-prep: typo config is invalid, never silently decided or off', () => {
  for (const env of [
    { MICAHOST_MIN_AGE_REGISTER: 'thirteen' },
    { MICAHOST_MIN_AGE_REGISTER: '13.5' },
    { MICAHOST_MIN_AGE_REGISTER: '99' },
    { MICAHOST_MIN_AGE_REGISTER: '18', MICAHOST_MIN_AGE_PURCHASE: '13' },
    { MICAHOST_AGE_POLICY_ENFORCED: '1' },
  ]) {
    const config = readAgeGateConfig(env);
    expect(config.invalid.length).toBeGreaterThan(0);
    expect(agePolicyDecided(config)).toBe(false);
  }
  const prod = validateProductionEnv({
    NODE_ENV: 'production',
    MICAHOST_ORIGIN: 'https://micahost.space',
    MICAHOST_CONFIG_ENCRYPTION_KEY: 'a1'.repeat(32),
    MICAHOST_MIN_AGE_REGISTER: 'thirteen',
  });
  expect(prod.errors.some((e) => e.includes('Minimum-age config invalid'))).toBe(true);
});

function snapshot(overrides: Partial<LaunchSnapshot> = {}): LaunchSnapshot {
  return {
    production: true,
    snapshotErrors: [], envErrors: [], envWarnings: [], demoFlagsOn: [],
    adminCount: 1, adminPasswordEnvSet: false,
    demoAccountCount: 0, demoProductEnabledCount: 0, legacyDemoOrderCount: 0,
    payments: { sepay: true, vietqr: true, wallet: true, crypto: false, paypal: false, cardKind: null },
    pricingConfigSaved: true, publishConfigSaved: true,
    quota: {
      config: { nodeRamGb: 32, hostReserveRamGb: 4, quotaPercent: 30, waitlistHoldHours: 48, waitlistNotifyMode: 'auto', freePoolPercentOfNode: 5 },
      quotaRamGb: 8.4, remainingRamGb: 8.4, full: false,
    },
    gameLine: { published: 12, drafts: 40, blocked: 1 },
    codeLine: { published: 3, drafts: 20, blocked: 0 },
    publishedUnpinnedImages: [], draftUnpinnedImageCount: 0,
    infraEnabled: true, ovhConfigured: true, ovhAllowOrder: false,
    enabledNodeCount: 1,
    agents: { total: 1, up: 1, degraded: 0, down: 0, unknown: 0, stale: 0 },
    backupDir: '/var/lib/micahost/backups', backupDirWritable: true,
    backupOffsiteConfigured: true, smtpReady: true,
    metricsTokenSet: true, turnstileConfigured: true,
    ...overrides,
  };
}
const ageCheck = (s: LaunchSnapshot) =>
  buildLaunchChecks(s).find((c) => c.id === 'age-policy')!;

test('age-prep: checklist blocks undecided in production, warns in dev', () => {
  expect(ageCheck(snapshot()).status).toBe('block');
  expect(ageCheck(snapshot({ agePolicy: readAgeGateConfig({}) })).status).toBe('block');
  expect(ageCheck(snapshot({ production: false })).status).toBe('warn');
  expect(ageCheck(snapshot()).detailVi).toContain('Chưa mở bán rộng');
});

test('age-prep: configured ages alone only warn; ack cannot fake-green while gate unwired', () => {
  const decided = readAgeGateConfig({
    MICAHOST_MIN_AGE_REGISTER: '13', MICAHOST_MIN_AGE_PURCHASE: '18',
  });
  const warn = ageCheck(snapshot({ agePolicy: decided }));
  expect(warn.status).toBe('warn');
  expect(warn.detailVi).toContain('cấu hình chưa phải thực thi');
  // Round12: the ack alone must not verdict ok while no live path
  // calls the gate — it is invalid config and blocks in production.
  const acked = readAgeGateConfig({
    MICAHOST_MIN_AGE_REGISTER: '13', MICAHOST_MIN_AGE_PURCHASE: '18',
    MICAHOST_AGE_POLICY_ENFORCED: '1',
  });
  expect(acked.invalid.length).toBeGreaterThan(0);
  expect(ageCheck(snapshot({ agePolicy: acked })).status).toBe('block');
  const invalid = readAgeGateConfig({ MICAHOST_MIN_AGE_REGISTER: 'x' });
  expect(ageCheck(snapshot({ agePolicy: invalid })).status).toBe('block');
});

test('age-prep: decision brief exists and public copy still promises no new policy', () => {
  const brief = readFileSync(new URL('../docs/launch-checklist.md', import.meta.url), 'utf8');
  expect(brief).toContain('13+ dùng, 18+ mua');
  expect(brief).toContain('18+ cả đăng ký lẫn mua');
  expect(brief).toContain('16+ đăng ký, 18+ mua');
  expect(brief).toContain('chưa phải policy');
  expect(brief).toContain('Câu hỏi cụ thể cho legal VN');
  // Gate prep must not add a DOB/age field to registration before the
  // decision (comp43 anchors the copy side; this anchors the form).
  const authForm = readFileSync(new URL('../src/components/AuthForm.astro', import.meta.url), 'utf8');
  expect(authForm.toLowerCase()).not.toContain('date-of-birth');
  expect(authForm.toLowerCase()).not.toContain('type="date"');
});
