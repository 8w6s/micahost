import { afterAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { LaunchSnapshot } from './launch-readiness';
import type { EmailBudgetConfig, EmailBudgetUsage } from './notifications';

/* Round12 launch-readiness blockers: admin OTP enrollment truth,
   commitment-gate collected/tax/config, age-gate wiring safety,
   Resend cap budget with critical reserve. */

const dir = mkdtempSync(join(tmpdir(), 'micahost-round12-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
delete process.env.MICAHOST_ADMIN_OTP_EMERGENCY_DISABLE;
delete process.env.MICAHOST_EMAIL_DAILY_LIMIT;
delete process.env.MICAHOST_EMAIL_MONTHLY_LIMIT;
const accounts = await import('./accounts');
const pub = await import('./publish');
const mail = await import('./notifications');
const age = await import('./age-gate');
const launch = await import('./launch-readiness');
const envVal = await import('./env-validation');
const sessionRental = await import('./session-rental');
const db = accounts.database();
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

const pw = 'password-12345';
const now = Date.now();

test('age-gate wiring safety: ack cannot fake-green, strict parse, planted attestation refused', () => {
  expect(age.AGE_GATE_WIRED).toBe(false);
  // Ack while unwired = invalid, even with both ages decided.
  const acked = age.readAgeGateConfig({
    MICAHOST_MIN_AGE_REGISTER: '13', MICAHOST_MIN_AGE_PURCHASE: '18',
    MICAHOST_AGE_POLICY_ENFORCED: '1',
  });
  expect(acked.invalid.length).toBeGreaterThan(0);
  expect(age.agePolicyDecided(acked)).toBe(false);
  // Typo ack and non-decimal ages are invalid, never silently off/decided.
  for (const env of [
    { MICAHOST_MIN_AGE_REGISTER: '13', MICAHOST_MIN_AGE_PURCHASE: '18', MICAHOST_AGE_POLICY_ENFORCED: 'ture' },
    { MICAHOST_MIN_AGE_REGISTER: '0xD', MICAHOST_MIN_AGE_PURCHASE: '18' },
    { MICAHOST_MIN_AGE_REGISTER: '1e1', MICAHOST_MIN_AGE_PURCHASE: '18' },
  ]) {
    expect(age.readAgeGateConfig(env).invalid.length).toBeGreaterThan(0);
  }
  // Explicit off ack stays valid (undecided, gate off).
  expect(age.readAgeGateConfig({ MICAHOST_AGE_POLICY_ENFORCED: '0' }).invalid).toEqual([]);
  // Planted epoch attestation does not satisfy a decided gate.
  const decided = age.readAgeGateConfig({
    MICAHOST_MIN_AGE_REGISTER: '13', MICAHOST_MIN_AGE_PURCHASE: '18',
  });
  expect(age.evaluateAgeGate(decided, 'register', { attestedMinAge: 18, attestedAt: 0 }, now).allowed).toBe(false);
  // env:check names the unwired ack as an error.
  const prod = envVal.validateProductionEnv({
    NODE_ENV: 'production',
    MICAHOST_ORIGIN: 'https://micahost.space',
    MICAHOST_CONFIG_ENCRYPTION_KEY: 'a1'.repeat(32),
    MICAHOST_MIN_AGE_REGISTER: '13', MICAHOST_MIN_AGE_PURCHASE: '18',
    MICAHOST_AGE_POLICY_ENFORCED: '1',
  });
  expect(prod.errors.some((e) => e.includes('Minimum-age config invalid'))).toBe(true);
});

test('admin OTP enrollment: mailbox proof alone does not enroll; OTP proof does; promotion/reset clear it', async () => {
  const full = (await accounts.createAccount('r12-full@test.local', pw, 'admin'))!;
  const staff = (await accounts.createAccount('r12-staff@test.local', pw, 'admin'))!;
  const before = accounts.countUnenrolledAdmins();
  expect(before).toBeGreaterThanOrEqual(2);
  // OAuth/password-reset style mailbox proof must not fake enrollment.
  db.query('UPDATE accounts SET email_verified_at = ? WHERE id = ?').run(now, staff.id);
  expect(accounts.countUnenrolledAdmins()).toBe(before);
  expect(accounts.listStaffMembers().find((m) => m.id === staff.id)?.otp_enrolled_at).toBeNull();
  // Real OTP proof enrolls.
  const ch = accounts.createLoginOtpChallenge(staff.id);
  expect(accounts.verifyLoginOtpChallenge(ch.challengeId, ch.code, staff.id)).not.toBeNull();
  expect(accounts.countUnenrolledAdmins()).toBe(before - 1);
  expect(accounts.listStaffMembers().find((m) => m.id === staff.id)?.otp_enrolled_at).toBeGreaterThan(0);
  // Reset by another full admin un-enrolls again.
  accounts.resetStaffOtpEnrollment({ actorAccountId: full.id, targetAccountId: staff.id });
  expect(accounts.countUnenrolledAdmins()).toBe(before);
  // A customer who passed OTP, then is promoted, must enroll as admin.
  const cust = (await accounts.createAccount('r12-cust@test.local', pw, 'customer'))!;
  const cch = accounts.createLoginOtpChallenge(cust.id);
  accounts.verifyLoginOtpChallenge(cch.challengeId, cch.code, cust.id);
  accounts.assignStaffMember({ email: cust.email, staffRoleId: null, actorAccountId: full.id });
  expect(accounts.listStaffMembers().find((m) => m.id === cust.id)?.otp_enrolled_at).toBeNull();
});

function insertInvoice(opts: {
  amount: number; type?: string; productId?: string; productName?: string;
  panelType?: string; diffCredited?: number; paidAt?: number;
}): { orderId: string; invoiceId: string } {
  const orderId = randomUUID();
  const invoiceId = randomUUID();
  const cust = db.query<{ id: number }, []>(
    "SELECT id FROM accounts WHERE email = 'r12-full@test.local'").get()!;
  db.query(`INSERT INTO orders
    (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk,
     term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, ?, 'hosting', ?, 'Singapore, SG', '2 vCPU', '4 GB', '40 GB', 1, ?, ?, 'active', ?)`)
    .run(orderId, cust.id, opts.productId ?? 'r12-plan', opts.productName ?? 'R12 plan',
      opts.panelType ?? 'game', opts.amount, opts.amount, now);
  db.query(`INSERT INTO invoices
    (id, order_id, account_id, number, amount, status, invoice_type, due_at, paid_at,
     period_start, period_end, diff_credited_amount)
    VALUES (?, ?, ?, ?, ?, 'paid', ?, ?, ?, ?, ?, ?)`)
    .run(invoiceId, orderId, cust.id, `R12-${randomUUID().slice(0, 8)}`, opts.amount,
      opts.type ?? 'service', now, opts.paidAt ?? now, now, now + 30 * 86_400_000,
      opts.diffCredited ?? 0);
  return { orderId, invoiceId };
}

test('commitment gate: tax unknown blocks, corrupt config blocks, invalid tax reads unknown', () => {
  const cfg = pub.mergeCommitmentGateConfig(null);
  const rich = pub.computeHardGate(cfg, 99_000_000, 9, 0);
  expect(rich.taxIncluded).toBe(false);
  expect(rich.moneyGateReached).toBe(false);
  expect(rich.taxUnknownBlocksGate).toBe(true);
  const taxed = pub.computeHardGate(pub.mergeCommitmentGateConfig({ taxPercent: 9 }), 99_000_000, 9, 0);
  expect(taxed.moneyGateReached).toBe(true);
  const corrupt = pub.computeHardGate(
    pub.mergeCommitmentGateConfig({ taxPercent: 9 }), 99_000_000, 9, 0, true);
  expect(corrupt.moneyGateReached).toBe(false);
  expect(corrupt.configCorrupt).toBe(true);
  // Unparseable tax is unknown, never 0%-included.
  expect(pub.mergeCommitmentGateConfig({ taxPercent: 'abc' }).taxPercent).toBeNull();
  expect(pub.mergeCommitmentGateConfig({ taxPercent: 900 }).taxPercent).toBeNull();
  // Corrupt DB row: defaults for display, flagged corrupt.
  db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run(pub.COMMITMENT_GATE_CONFIG_KEY, '{not json', now);
  expect(pub.readCommitmentGateConfig().configCorrupt).toBe(true);
  expect(pub.precommitGateState().hardGate.moneyGateReached).toBe(false);
  db.query('DELETE FROM shop_settings WHERE key = ?').run(pub.COMMITMENT_GATE_CONFIG_KEY);
  expect(pub.readCommitmentGateConfig().configCorrupt).toBe(false);
});

test('commitment gate: save config is full-admin only and validates', async () => {
  const full = db.query<{ id: number }, []>(
    "SELECT id FROM accounts WHERE email = 'r12-full@test.local'").get()!;
  const cust = (await accounts.createAccount('r12-saver@test.local', pw, 'customer'))!;
  expect(() => pub.saveCommitmentGateConfig(cust.id, { taxPercent: 9 })).toThrow();
  expect(() => pub.saveCommitmentGateConfig(full.id, { taxPercent: 900 })).toThrow();
  expect(() => pub.saveCommitmentGateConfig(full.id, { monthlyUsd: 0, setupUsd: 0 })).toThrow();
  expect(() => pub.saveCommitmentGateConfig(full.id, { hostReserveRamGb: 64, nodeRamGb: 32 })).toThrow();
  const saved = pub.saveCommitmentGateConfig(full.id, { taxPercent: 9, thresholdPercent: 100 });
  expect(saved.taxPercent).toBe(9);
  expect(pub.getCommitmentGateConfig().taxPercent).toBe(9);
  // Restore undecided-tax default for later tests.
  pub.saveCommitmentGateConfig(full.id, { taxPercent: null });
});

test('commitment gate collected: demo/admin-direct/escrow/double-counted guest excluded, diff-credit subtracted', () => {
  sessionRental.ensureSessionRentalTables();
  pub.ensurePublishSchema(db);
  const cust = db.query<{ id: number }, []>(
    "SELECT id FROM accounts WHERE email = 'r12-full@test.local'").get()!;
  for (const [id, name, panel] of [
    ['r12-plan', 'R12 plan', 'game'],
    ['micahost-demo-vps', 'DEMO VPS', 'vps'],
    ['__wallet_topup__', 'Wallet top-up', 'wallet'],
  ] as const) {
    db.query(`INSERT OR IGNORE INTO catalog_products
      (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations,
       enabled, is_template, provision_config, updated_at)
      VALUES (?, 'hosting', ?, ?, '2 vCPU', '4 GB', '40 GB',
       'R12 test', 95000, '[]', 1, 0, '{}', ?)`).run(id, panel, name, now);
  }

  insertInvoice({ amount: 100_000 }); // real service cash: counts
  insertInvoice({ amount: 50_000, diffCredited: 20_000 }); // counts 30k net
  insertInvoice({ amount: 900_000, productId: 'micahost-demo-vps', productName: 'DEMO VPS' });
  const direct = insertInvoice({ amount: 800_000 });
  db.query(`INSERT INTO payments (id, invoice_id, account_id, reference, method, status, created_at)
    VALUES (?, ?, ?, 'ADMIN-DIRECT-R12', 'admin_direct', 'confirmed', ?)`)
    .run(randomUUID(), direct.invoiceId, cust.id, now);
  insertInvoice({ amount: 700_000, type: 'topup', productId: '__wallet_topup__', panelType: 'wallet' });

  // Session: activation invoice 60k includes guest 25k credited before
  // activation; the guest share invoice must not count again. A guest
  // credited after activation (10k) and an extend QR credited (15k)
  // count once via their share invoices. Refunded (escrow) and
  // wallet-credited shares never count.
  const sessionOrder = insertInvoice({ amount: 60_000, type: 'session', paidAt: now });
  const sessionId = randomUUID();
  db.query(`INSERT INTO rental_sessions
    (id, host_account_id, product_id, product_name, cpu, ram, disk, location,
     duration_hours, split_count, monthly_price, total_amount, status, invite_code,
     order_id, collect_deadline_at, created_at, updated_at)
    VALUES (?, ?, 'r12-plan', 'R12 plan', '2 vCPU', '4 GB', '40 GB', 'Singapore, SG',
     3, 2, 95000, 60000, 'active', ?, ?, ?, ?, ?)`)
    .run(sessionId, cust.id, `R12-${randomUUID().slice(0, 8)}`, sessionOrder.orderId, now, now, now);
  const share = (amount: number, kind: string, status: string, creditedAt: number) => {
    const inv = insertInvoice({ amount, type: 'session_share' });
    db.query(`INSERT INTO rental_session_payments
      (id, session_id, kind, account_id, amount, invoice_id, status, created_at, credited_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), sessionId, kind, cust.id, amount, inv.invoiceId, status, now, creditedAt);
  };
  share(25_000, 'guest_share', 'credited', now - 1_000); // inside session invoice: excluded
  share(10_000, 'guest_share', 'credited', now + 1_000); // after activation: counts
  share(15_000, 'extend', 'credited', now + 1_000); // extend QR: counts
  share(40_000, 'guest_share', 'refunded', now); // escrow hold: excluded
  share(30_000, 'extend', 'wallet_credited', now); // back in wallet: excluded

  const gate = pub.precommitGateState();
  // 100k + 30k net + 60k session + 10k guest-after + 15k extend = 215k.
  expect(gate.hardGate.collectedVnd).toBe(215_000);
  expect(gate.hardGate.collectedInvoiceCount).toBe(5);
});

test('email budget: Resend defaults, critical reserve, refund frees a claim', () => {
  const resend = mail.readEmailBudgetConfig({}, 'smtp.resend.com');
  expect(resend.dailyLimit).toBe(100);
  expect(resend.monthlyLimit).toBe(3_000);
  expect(resend.criticalReserveDaily).toBe(20);
  expect(resend.source).toBe('resend-free-default');
  const other = mail.readEmailBudgetConfig({}, 'smtp.example.com');
  expect(other.dailyLimit).toBe(0);
  expect(mail.readEmailBudgetConfig({ MICAHOST_EMAIL_DAILY_LIMIT: '0' }, 'smtp.resend.com').dailyLimit).toBe(0);

  const cfg: EmailBudgetConfig = {
    dailyLimit: 5, monthlyLimit: 0, criticalReserveDaily: 2,
    criticalReserveMonthly: 0, source: 'env',
  };
  mail.ensureEmailBudgetSchema().run('DELETE FROM email_budget_claims');
  // Normal/bulk stop at 5-2=3; critical may use the reserve to 5.
  expect(mail.claimEmailBudget('normal', now, cfg)).toBeGreaterThan(0);
  expect(mail.claimEmailBudget('bulk', now, cfg)).toBeGreaterThan(0);
  expect(mail.claimEmailBudget('normal', now, cfg)).toBeGreaterThan(0);
  expect(mail.claimEmailBudget('normal', now, cfg)).toBeNull();
  expect(mail.claimEmailBudget('bulk', now, cfg)).toBeNull();
  // Reset tier may use half the reserve (cap 5-1=4), then stops.
  expect(mail.claimEmailBudget('reset', now, cfg)).toBeGreaterThan(0);
  expect(mail.claimEmailBudget('reset', now, cfg)).toBeNull();
  const critical = mail.claimEmailBudget('critical', now, cfg);
  expect(critical).toBeGreaterThan(0);
  expect(mail.claimEmailBudget('critical', now, cfg)).toBeNull();
  const usage = mail.emailBudgetUsage(now, cfg);
  expect(usage.criticalExhausted).toBe(true);
  expect(usage.nonCriticalExhausted).toBe(true);
  // A provider-rejected send refunds its claim.
  mail.refundEmailBudgetClaim(critical);
  expect(mail.claimEmailBudget('critical', now, cfg)).toBeGreaterThan(0);
  mail.ensureEmailBudgetSchema().run('DELETE FROM email_budget_claims');
  expect(mail.isEmailQuotaError('429 daily limit exceeded')).toBe(true);
  expect(mail.isEmailQuotaError('mailbox full')).toBe(false);
});

test('email budget: queued bulk mail waits instead of dropping when budget is spent', async () => {
  const cust = (await accounts.createAccount('r12-queue@test.local', pw, 'customer'))!;
  process.env.MICAHOST_EMAIL_DAILY_LIMIT = '1';
  process.env.MICAHOST_EMAIL_CRITICAL_RESERVE_DAILY = '1';
  try {
    // Spend the only slot on critical mail: bulk cap is 1-1=0.
    const cfg = mail.readEmailBudgetConfig(process.env, '');
    expect(cfg.dailyLimit).toBe(1);
    expect(mail.claimEmailBudget('critical', Date.now(), cfg)).toBeGreaterThan(0);
    mail.enqueueCustomerEmailBilingual(cust.id, 'Hóa đơn', 'Invoice', 'nội dung', 'body', '/customer/');
    await new Promise((r) => setTimeout(r, 600));
    const pending = mail.ensureEmailOutboxSchema().query<{ n: number }, [number]>(
      'SELECT COUNT(*) AS n FROM pending_customer_emails WHERE account_id = ?',
    ).get(cust.id)?.n ?? 0;
    expect(pending).toBe(1); // held, not claim-deleted/dropped
  } finally {
    delete process.env.MICAHOST_EMAIL_DAILY_LIMIT;
    delete process.env.MICAHOST_EMAIL_CRITICAL_RESERVE_DAILY;
    mail.ensureEmailBudgetSchema().run('DELETE FROM email_budget_claims');
    mail.ensureEmailOutboxSchema().query(
      'DELETE FROM pending_customer_emails WHERE account_id = ?').run(cust.id);
  }
  // Regression (CI main 52609400802): the budget pause must not stay
  // sticky after the budget frees — the next enqueue persists and
  // drains immediately, not after the >=60s budget retry timer, and
  // must not poison later test files sharing this process.
  mail.enqueueCustomerEmailBilingual(cust.id, 'Hóa đơn 2', 'Invoice 2', 'nội dung', 'body', '/customer/');
  await mail.customerEmailQueueDrained();
  expect(mail.customerEmailQueueDepth()).toBe(0);
});

test('launch checklist: spent email budget blocks, near-cap warns; env typo errors', () => {
  const snapshot = (overrides: Partial<LaunchSnapshot> = {}): LaunchSnapshot => ({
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
    backupOffsiteConfigured: true, smtpReady: true, smtpVerifiedAt: now,
    metricsTokenSet: true, turnstileConfigured: true, now,
    ...overrides,
  });
  const budget = (sentToday: number): EmailBudgetUsage => ({
    config: {
      dailyLimit: 100, monthlyLimit: 3_000, criticalReserveDaily: 20,
      criticalReserveMonthly: 300, source: 'resend-free-default',
    },
    sentToday, sentThisMonth: sentToday,
    nonCriticalRemainingToday: Math.max(0, 80 - sentToday),
    criticalRemainingToday: Math.max(0, 100 - sentToday),
    criticalExhausted: sentToday >= 100,
    resetExhausted: sentToday >= 90,
    nonCriticalExhausted: sentToday >= 80,
  });
  const smtpCheck = (s: LaunchSnapshot) =>
    launch.buildLaunchChecks(s).find((c) => c.id === 'smtp')!;
  expect(smtpCheck(snapshot({ emailBudget: budget(100) })).status).toBe('block');
  expect(smtpCheck(snapshot({ emailBudget: budget(85) })).status).toBe('warn');
  expect(smtpCheck(snapshot({ emailBudget: budget(10) })).status).toBe('ok');

  const prod = envVal.validateProductionEnv({
    NODE_ENV: 'production',
    MICAHOST_ORIGIN: 'https://micahost.space',
    MICAHOST_CONFIG_ENCRYPTION_KEY: 'a1'.repeat(32),
    MICAHOST_EMAIL_DAILY_LIMIT: 'one-hundred',
  });
  expect(prod.errors.some((e) => e.includes('MICAHOST_EMAIL_DAILY_LIMIT'))).toBe(true);
});
