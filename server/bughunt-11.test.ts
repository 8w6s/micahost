import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/** Bughunt11 regression tests (admin/money/auth/scheduler/env). */
const dir = mkdtempSync(join(tmpdir(), 'micahost-bughunt11-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
let db = accounts.database();
const location = shop.listLocations()[0];

let adminId = 0;
let staffBit0Id = 0;
let customerId = 0;

function insertAccount(email: string, role: string, staffRoleId: string | null = null) {
  return Number(db.query(
    'INSERT INTO accounts (email, password_hash, role, staff_role_id, balance) VALUES (?, ?, ?, ?, 0)',
  ).run(email, 'test', role, staffRoleId).lastInsertRowid);
}
const balance = (id: number) => db.query<{ balance: number }, [number]>(
  'SELECT balance FROM accounts WHERE id = ?').get(id)!.balance;

beforeAll(() => {
  accounts.closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'bughunt11.sqlite');
  db = accounts.database();
  shop.seedCatalog();
  adminId = insertAccount('admin11@test.local', 'admin');
  db.query("INSERT OR IGNORE INTO staff_roles (id, name, permissions_mask, created_at, updated_at) VALUES ('bh11-bit0', 'Bit0', '1', ?, ?)")
    .run(Date.now(), Date.now());
  staffBit0Id = insertAccount('staff11@test.local', 'admin', 'bh11-bit0');
  customerId = insertAccount('cust11@test.local', 'customer');
});
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

const pinned = { image: 'example/image:1.0' };

test('H1: catalog editor cannot publish 32GB at 1 VND (staff bit 0 or no actor)', () => {
  for (const actorId of [staffBit0Id, null, adminId]) {
    expect(() => shop.saveCatalogProduct({
      id: `bh11-huge-${actorId ?? 'none'}`, kind: 'hosting', panelType: 'game',
      name: 'BH11 Huge', cpu: '8 vCPU', ram: '32 GB', disk: '100 GB',
      useCase: 'regression test plan', price: 1, enabled: true,
      selectedLocations: [location], provisionConfig: pinned, actorId,
    })).toThrow();
    const row = db.query<{ enabled: number }, [string]>(
      'SELECT enabled FROM catalog_products WHERE id = ?').get(`bh11-huge-${actorId ?? 'none'}`);
    expect(row?.enabled ?? 0).toBe(0);
  }
});

test('H1: deep discount via editor needs full admin; audit records price/RAM diff', () => {
  const base = {
    id: 'bh11-plan', kind: 'hosting', panelType: 'game', name: 'BH11 Plan',
    cpu: '2 vCPU', ram: '4 GB', disk: '40 GB', useCase: 'regression test plan',
    enabled: true, selectedLocations: [location], provisionConfig: pinned,
  };
  shop.saveCatalogProduct({ ...base, price: 200_000, actorId: adminId });
  // Halving below floor by limited staff is refused and price unchanged.
  expect(() => shop.saveCatalogProduct({ ...base, price: 50_000, actorId: staffBit0Id })).toThrow();
  expect(db.query<{ monthly_price: number }, []>(
    "SELECT monthly_price FROM catalog_products WHERE id = 'bh11-plan'").get()!.monthly_price).toBe(200_000);
  // Full admin may, and audit carries the diff.
  shop.saveCatalogProduct({ ...base, price: 50_000, ram: '6 GB', actorId: adminId });
  const audit = db.query<{ detail: string }, []>(
    "SELECT detail FROM admin_audit_logs WHERE target_id = 'bh11-plan' ORDER BY id DESC LIMIT 1").get()!;
  expect(audit.detail).toContain('200000 → 50000');
  expect(audit.detail).toContain('4 GB → 6 GB');
});

test('M2: stale custom-* product is not directly orderable', () => {
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, provision_config, updated_at)
    VALUES ('custom-game-8c-32g-100d', 'hosting', 'game', 'Custom stale', '8 vCPU', '32 GB', '100 GB', 'stale custom', 1000, ?, 1, 0, ?, ?)
    ON CONFLICT(id) DO UPDATE SET monthly_price = 1000, enabled = 1, locations = excluded.locations`)
    .run(JSON.stringify([location]), JSON.stringify(pinned), Date.now());
  expect(() => shop.createOrder(customerId, 'custom-game-8c-32g-100d', location, 1)).toThrow('product unavailable');
});

function insertOrderInvoice(opts: {
  productId: string; amount: number; invoiceType?: string; status?: string;
  serviceStatus?: string; expiresAt?: number; monthlyPrice?: number;
  upgradeFrom?: Record<string, unknown>; upgradeTarget?: string;
}) {
  const orderId = randomUUID(); const invoiceId = randomUUID(); const serviceId = randomUUID();
  const now = Date.now();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, 'BH11 svc', 'hosting', 'game', ?, '4 vCPU', '8 GB', '80 GB', 1, ?, ?, 'active', ?)`)
    .run(orderId, customerId, opts.productId, location, opts.monthlyPrice ?? 200_000, opts.amount, now);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at)
    VALUES (?, ?, ?, 'BH11 svc', 'hosting', 'game', ?, '4 vCPU', '8 GB', '80 GB', ?, ?, ?)`)
    .run(serviceId, orderId, customerId, location, opts.serviceStatus ?? 'active', now, opts.expiresAt ?? now + 30 * 86_400_000);
  const from = opts.upgradeFrom ?? {};
  db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, upgrade_target_product_id,
      upgrade_from_product_id, upgrade_from_product_name, upgrade_from_cpu, upgrade_from_ram, upgrade_from_disk, upgrade_from_monthly_price,
      due_at, period_start, period_end)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(invoiceId, orderId, customerId, `BH11-${invoiceId.slice(0, 8)}`, opts.amount, opts.status ?? 'unpaid',
      opts.invoiceType ?? 'service', opts.upgradeTarget ?? null,
      (from.productId as string) ?? null, (from.name as string) ?? null, (from.cpu as string) ?? null,
      (from.ram as string) ?? null, (from.disk as string) ?? null, (from.monthlyPrice as number) ?? null,
      now + 86_400_000, now, now + 30 * 86_400_000);
  return { orderId, invoiceId, serviceId };
}

test('M1: quota-blocked invoice credits wallet exactly once; admin refund refused', () => {
  // Fill monthly quota: publish config default quota = 30% of 28GB = 8.4GB.
  // Existing bh11-plan is catalog only; add a sold 8GB monthly game service.
  const sold = insertOrderInvoice({ productId: 'bh11-plan', amount: 1, status: 'paid' });
  void sold;
  const before = balance(customerId);
  const { invoiceId, orderId } = insertOrderInvoice({ productId: 'bh11-plan', amount: 100_000 });
  // Renewal of expired service re-checks quota: expire its service.
  db.query("UPDATE services SET expires_at = ? WHERE order_id = ?").run(Date.now() - 1000, orderId);
  const run = db.transaction(() => shop.applyInvoicePaidTransition(db, {
    invoiceId, orderId, actorId: adminId, now: Date.now(),
  }));
  const outcome = run.immediate() as { quotaBlocked?: boolean; creditedAmount: number };
  expect(outcome.quotaBlocked).toBe(true);
  expect(balance(customerId)).toBe(before + 100_000);
  const inv = db.query<{ refunded_at: number | null }, [string]>(
    'SELECT refunded_at FROM invoices WHERE id = ?').get(invoiceId)!;
  expect(inv.refunded_at).not.toBeNull();
  expect(() => shop.adminRefundInvoiceToWallet(invoiceId, adminId, 'double credit attempt')).toThrow();
  expect(balance(customerId)).toBe(before + 100_000);
});

test('M1+M8: dead-service upgrade credits once; live upgrade refund downgrades specs', () => {
  const before = balance(customerId);
  const dead = insertOrderInvoice({
    productId: 'bh11-plan', amount: 40_000, invoiceType: 'upgrade',
    upgradeTarget: 'bh11-plan', serviceStatus: 'suspended',
  });
  const run = db.transaction(() => shop.applyInvoicePaidTransition(db, {
    invoiceId: dead.invoiceId, orderId: dead.orderId, actorId: adminId, now: Date.now(),
  }));
  run.immediate();
  expect(balance(customerId)).toBe(before + 40_000);
  expect(() => shop.adminRefundInvoiceToWallet(dead.invoiceId, adminId, 'double credit attempt')).toThrow();
  expect(balance(customerId)).toBe(before + 40_000);

  // Paid upgrade with snapshot: refund restores order/service specs + price.
  db.query(`INSERT OR IGNORE INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('bh11-big', 'hosting', 'game', 'BH11 Big', '8 vCPU', '16 GB', '160 GB', 'regression', 400000, ?, 0, 0, ?)`)
    .run(JSON.stringify([location]), Date.now());
  const up = insertOrderInvoice({
    productId: 'bh11-big', amount: 60_000, invoiceType: 'upgrade', status: 'paid', monthlyPrice: 400_000,
    upgradeFrom: { productId: 'bh11-plan', name: 'BH11 Plan', cpu: '2 vCPU', ram: '4 GB', disk: '40 GB', monthlyPrice: 200_000 },
  });
  db.query("UPDATE orders SET cpu = '8 vCPU', ram = '16 GB', disk = '160 GB' WHERE id = ?").run(up.orderId);
  db.query("UPDATE services SET cpu = '8 vCPU', ram = '16 GB', disk = '160 GB' WHERE id = ?").run(up.serviceId);
  const outcome = shop.adminRefundInvoiceToWallet(up.invoiceId, adminId, 'customer changed mind', false);
  expect(outcome.downgradedServiceId).toBe(up.serviceId);
  const order = db.query<{ product_id: string; ram: string; monthly_price: number }, [string]>(
    'SELECT product_id, ram, monthly_price FROM orders WHERE id = ?').get(up.orderId)!;
  expect(order).toEqual({ product_id: 'bh11-plan', ram: '4 GB', monthly_price: 200_000 });
  const svc = db.query<{ ram: string; status: string }, [string]>(
    'SELECT ram, status FROM services WHERE id = ?').get(up.serviceId)!;
  expect(svc.ram).toBe('4 GB');
  expect(svc.status).toBe('active');
});

test('M3: stale abuse re-resolve cannot reactivate a later suspension', () => {
  const { serviceId } = insertOrderInvoice({ productId: 'bh11-plan', amount: 1, status: 'paid' });
  const report = shop.createAbuseReport({
    serviceId, category: 'spam', severity: 'high', summary: 'bh11 abuse case',
    suspendNow: true, adminId, adminEmail: 'admin11@test.local',
  });
  const status = () => db.query<{ status: string }, [string]>(
    'SELECT status FROM services WHERE id = ?').get(serviceId)!.status;
  expect(status()).toBe('suspended');
  shop.actOnAbuseReport({ id: report.id, action: 'resolve', note: 'cleaned up', adminId, adminEmail: 'a@test.local' });
  expect(status()).toBe('active');
  // Unrelated suspension afterwards.
  shop.setServiceStatus(serviceId, 'suspended', adminId, 'Unrelated admin suspension');
  expect(() => shop.actOnAbuseReport({
    id: report.id, action: 'resolve', note: 'again', adminId, adminEmail: 'a@test.local',
  })).toThrow();
  expect(status()).toBe('suspended');
  expect(() => shop.actOnAbuseReport({
    id: report.id, action: 'suspend', note: 'again', adminId, adminEmail: 'a@test.local',
  })).toThrow();
  const row = db.query<{ suspended_service: number; status: string }, [string]>(
    'SELECT suspended_service, status FROM abuse_reports WHERE id = ?').get(report.id)!;
  expect(row).toEqual({ suspended_service: 0, status: 'resolved' });
});

test('M4/L8: Production/prod are production; near-miss fails loud; flags unified', async () => {
  const env = await import('./env-validation');
  expect(env.isProductionEnv({ NODE_ENV: 'Production' })).toBe(true);
  expect(env.isProductionEnv({ NODE_ENV: 'prod' })).toBe(true);
  expect(env.isProductionEnv({ MICAHOST_ENV: 'PRODUCTION' })).toBe(true);
  expect(env.isProductionEnv({ NODE_ENV: 'development' })).toBe(false);
  const typo = env.validateProductionEnv({ NODE_ENV: 'productionn' });
  expect(typo.errors.some((e) => e.includes('NODE_ENV'))).toBe(true);
  const prod = env.validateProductionEnv({ NODE_ENV: 'Production' });
  expect(prod.production).toBe(true);
  expect(prod.errors.length).toBeGreaterThan(0);
  expect(env.envFlagOn({ X: 'yes' }, 'X')).toBe(true);
  expect(env.envFlagOn({ X: 'TRUE' }, 'X')).toBe(true);
  expect(env.envFlagOn({ X: '0' }, 'X')).toBe(false);
  // API host public bind variants
  const base = { NODE_ENV: 'production', MICAHOST_ORIGIN: 'https://example.com', MICAHOST_CONFIG_ENCRYPTION_KEY: 'a'.repeat(64) };
  expect(env.validateProductionEnv({ ...base, MICAHOST_API_HOST: '[::]' }).errors.some((e) => e.includes('MICAHOST_API_HOST'))).toBe(true);
  expect(env.validateProductionEnv({ ...base, MICAHOST_API_HOST: '203.0.113.9' }).errors.some((e) => e.includes('MICAHOST_API_HOST'))).toBe(true);
  expect(env.validateProductionEnv({ ...base, MICAHOST_API_HOST: '127.0.0.1' }).errors.some((e) => e.includes('MICAHOST_API_HOST'))).toBe(false);
  expect(env.validateProductionEnv({ ...base, MICAHOST_CARD_PROVIDER_URL: 'http://cards.example.com' }).errors.some((e) => e.includes('MICAHOST_CARD_PROVIDER_URL'))).toBe(true);
});

test('M9: promotion/password/email/ban revoke sessions + reset + OTP artifacts', async () => {
  const victim = insertAccount('victim11@test.local', 'customer');
  const seedArtifacts = () => {
    db.query("INSERT INTO sessions (token_hash, account_id, expires_at) VALUES (?, ?, ?)")
      .run(`hash-${randomUUID()}`, victim, Date.now() + 3_600_000);
    db.query("INSERT INTO password_reset_tokens (token_hash, account_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
      .run(`reset-${randomUUID()}`, victim, Date.now() + 3_600_000, Date.now());
    db.query("INSERT INTO login_otp_challenges (challenge_id, account_id, code_hash, next_path, expires_at, attempts, created_at) VALUES (?, ?, 'x', '', ?, 0, ?)")
      .run(randomUUID(), victim, Date.now() + 3_600_000, Date.now());
  };
  const counts = () => ({
    sessions: db.query<{ n: number }, [number]>('SELECT COUNT(*) AS n FROM sessions WHERE account_id = ?').get(victim)!.n,
    resets: db.query<{ n: number }, [number]>('SELECT COUNT(*) AS n FROM password_reset_tokens WHERE account_id = ?').get(victim)!.n,
    otps: db.query<{ n: number }, [number]>('SELECT COUNT(*) AS n FROM login_otp_challenges WHERE account_id = ?').get(victim)!.n,
  });
  seedArtifacts();
  accounts.assignStaffMember({ email: 'victim11@test.local', staffRoleId: 'bh11-bit0', actorAccountId: adminId });
  expect(counts()).toEqual({ sessions: 0, resets: 0, otps: 0 });
  seedArtifacts();
  await accounts.adminUpdateCustomerAccount(victim, adminId, { email: 'victim11b@test.local', fullName: '' });
  expect(counts()).toEqual({ sessions: 0, resets: 0, otps: 0 });
  seedArtifacts();
  accounts.setAccountBanStatus(victim, adminId, true, 'bh11 test ban');
  expect(counts()).toEqual({ sessions: 0, resets: 0, otps: 0 });
  accounts.setAccountBanStatus(victim, adminId, false);
  // Reset-token cooldown (L7): second request keeps first link valid.
  const first = accounts.createPasswordReset('victim11b@test.local');
  expect(first).not.toBeNull();
  expect(accounts.createPasswordReset('victim11b@test.local')).toBeNull();
  expect(db.query<{ n: number }, [number]>(
    'SELECT COUNT(*) AS n FROM password_reset_tokens WHERE account_id = ?').get(victim)!.n).toBe(1);
});

test('L9: dangerous env keys blocked in panel editor', async () => {
  // Query suffix: do not pin env-store's cwd-resolved .env path before
  // env-store.test.ts imports it from its temp dir in the full suite.
  const store = await import('./env-store?bughunt11=1' as string) as typeof import('./env-store');
  for (const key of ['MICAHOST_BACKUP_OFFSITE_CMD', 'NODE_ENV', 'MICAHOST_DB', 'MICAHOST_SESSION_SECRET', 'MICAHOST_CONFIG_ENCRYPTION_KEY']) {
    expect(store.isBlockedEnvKey(key)).toBe(true);
  }
  expect(store.isBlockedEnvKey('MICAHOST_ORIGIN')).toBe(false);
});

function insertSession(hostId: number, status: string, code: string) {
  const id = randomUUID(); const now = Date.now();
  db.query(`INSERT INTO rental_sessions (id, host_account_id, product_id, product_name, cpu, ram, disk, location,
      duration_hours, split_count, monthly_price, total_amount, status, invite_code, collect_deadline_at, created_at, updated_at)
    VALUES (?, ?, 'bh11-plan', 'BH11 Plan', '2 vCPU', '4 GB', '40 GB', ?, 3, 2, 200000, 30000, ?, ?, ?, ?, ?)`)
    .run(id, hostId, location, status, code, now + 3_600_000, now, now);
  return id;
}
function insertPaidGuestPayment(sessionId: string, amount: number) {
  const orderId = randomUUID(); const invoiceId = randomUUID(); const paymentId = randomUUID();
  const now = Date.now();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'bh11-plan', 'BH11', 'hosting', 'game', ?, '2 vCPU', '4 GB', '40 GB', 1, 200000, ?, 'active', ?)`)
    .run(orderId, customerId, location, amount, now);
  db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status, invoice_type, due_at, paid_at, period_start, period_end)
    VALUES (?, ?, ?, ?, ?, 'paid', 'session_share', ?, ?, ?, ?)`)
    .run(invoiceId, orderId, customerId, `BH11G-${invoiceId.slice(0, 8)}`, amount, now, now, now, now + 3_600_000);
  // Round6 sync escrows guest payments whose link is missing/revoked,
  // so the fixture needs a live guest link like real guest QRs have.
  const jti = randomUUID();
  db.query(`INSERT INTO rental_guest_links (jti, session_id, created_by, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?)`).run(jti, sessionId, customerId, now + 3_600_000, now);
  db.query(`INSERT INTO rental_session_payments (id, session_id, kind, display_name, amount, invoice_id, link_jti, status, created_at)
    VALUES (?, ?, 'guest_share', 'Guest', ?, ?, ?, 'pending', ?)`)
    .run(paymentId, sessionId, amount, invoiceId, jti, now);
  return paymentId;
}

test('M5: cap-blocked guest payment escrows and does not block later syncs', async () => {
  const rental = await import('./session-rental');
  rental.syncSessionPayments(); // ensure tables
  const host = insertAccount('host11@test.local', 'customer');
  for (let i = 0; i < 10; i++) insertSession(host, 'active', `BH11ACT${i}`);
  const capped = insertSession(host, 'collecting', 'BH11CAP1');
  db.query(`INSERT INTO rental_session_members (id, session_id, account_id, is_host, share_amount, paid_amount, status, joined_at)
    VALUES (?, ?, ?, 1, 15000, 15000, 'paid', ?)`).run(randomUUID(), capped, host, Date.now());
  const cappedPayment = insertPaidGuestPayment(capped, 15_000);
  // A second, unrelated guest payment (session closed -> escrow path).
  const other = insertSession(customerId, 'cancelled', 'BH11OTH1');
  const otherPayment = insertPaidGuestPayment(other, 5_000);
  const synced = rental.syncSessionPayments();
  expect(synced).toBeGreaterThanOrEqual(2);
  const statuses = db.query<{ id: string; status: string }, [string, string]>(
    'SELECT id, status FROM rental_session_payments WHERE id IN (?, ?)').all(cappedPayment, otherPayment);
  expect(statuses.every((r) => r.status === 'refunded')).toBe(true);
  const holds = db.query<{ n: number }, []>(
    "SELECT COUNT(*) AS n FROM rental_guest_refund_holds WHERE reason = 'host_active_session_cap'").get()!.n;
  expect(holds).toBe(1);
});

test('M6: card poll is fair, polls needs_review, queue oldest-first', async () => {
  const card = await import('./card-topup');
  card.ensureCardTopupSchema(db);
  const now = Date.now();
  const insertCard = (status: string, reason: string, created: number, updated: number) => {
    const id = randomUUID();
    db.query(`INSERT INTO card_topups (id, account_id, provider, card_type, denomination_vnd, credit_bps, credit_vnd,
        serial_hash, serial_last4, pin_hash, pin_last4, status, reject_reason, created_at, updated_at)
      VALUES (?, ?, 'http', 'viettel', 100000, 8200, 82000, ?, '1111', ?, '2222', ?, ?, ?, ?)`)
      .run(id, customerId, `s-${id}`, `p-${id}`, status, reason, created, updated);
    return id;
  };
  const stuck = insertCard('pending', '', now - 10_000, now - 10_000);
  const review = insertCard('needs_review', 'amount_missing', now - 5_000, now - 5_000);
  const fresh = insertCard('pending', '', now - 1_000, now - 1_000);
  const provider = {
    kind: 'http' as const,
    submit: async () => ({ status: 'pending' as const, providerRef: 'x' }),
    check: async ({ requestId }: { requestId: string }) => {
      if (requestId === stuck) throw new Error('provider down');
      return { status: 'credited' as const, providerRef: 'x', actualDenominationVnd: 100_000 };
    },
  };
  const before = balance(customerId);
  const summary = await card.reconcilePendingCardTopups(50, { provider: provider as never });
  expect(summary.checked).toBeGreaterThanOrEqual(3);
  expect(summary.credited).toBeGreaterThanOrEqual(2);
  expect(balance(customerId)).toBe(before + 164_000);
  const stuckRow = db.query<{ attempts: number; updated_at: number; status: string }, [string]>(
    'SELECT attempts, updated_at, status FROM card_topups WHERE id = ?').get(stuck)!;
  expect(stuckRow.attempts).toBeGreaterThanOrEqual(1);
  expect(stuckRow.updated_at).toBeGreaterThan(now - 10_000);
  expect(db.query<{ status: string }, [string]>('SELECT status FROM card_topups WHERE id = ?').get(review)!.status).toBe('credited');
  expect(db.query<{ status: string }, [string]>('SELECT status FROM card_topups WHERE id = ?').get(fresh)!.status).toBe('credited');
  // Admin open queue oldest first: stuck (oldest open) leads.
  const queue = card.listAdminCardTopups('open', 100);
  expect(queue[0]?.id).toBe(stuck);
  // Bulk credit is the audited full-admin manual reconciliation path:
  // it may credit the stuck pending card at snapshot amount.
  const bulk = card.resolveCardTopupsBulkByAdmin({ topupIds: [stuck], adminId, note: 'bulk test credit' });
  expect(bulk.credited).toBe(1);
  expect(balance(customerId)).toBe(before + 164_000 + 82_000);
});

test('M7: infra auth_token encrypted at rest; rotation sweep re-encrypts; decrypt failure never blanks', async () => {
  const secretBox = await import('./secret-box');
  const node = shop.saveInfraNode({
    name: 'BH11 Node', driver: 'mica-agent', endpoint: 'https://10.0.0.9:8443',
    authToken: 'bh11-agent-token-0123456789abcdef', location, actorId: 'system',
  });
  const raw = db.query<{ auth_token: string }, [string]>(
    'SELECT auth_token FROM infra_nodes WHERE id = ?').get(node.id)!.auth_token;
  expect(raw.startsWith('enc:v1:')).toBe(true);
  expect(raw).not.toContain('bh11-agent-token');
  expect(shop.getInfraNodeWithToken(node.id)!.auth_token).toBe('bh11-agent-token-0123456789abcdef');
  // Legacy plaintext row migrates on read.
  db.query('UPDATE infra_nodes SET auth_token = ? WHERE id = ?').run('legacy-plain-token-0123456789abcd', node.id);
  expect(shop.getInfraNodeWithToken(node.id)!.auth_token).toBe('legacy-plain-token-0123456789abcd');
  expect(db.query<{ auth_token: string }, [string]>(
    'SELECT auth_token FROM infra_nodes WHERE id = ?').get(node.id)!.auth_token.startsWith('enc:v1:')).toBe(true);

  const oldKey = '11'.repeat(32); const newKey = '22'.repeat(32);
  const prevEnv = { ...process.env };
  try {
    process.env.MICAHOST_CONFIG_ENCRYPTION_KEY = oldKey;
    delete process.env.MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS;
    // Re-encrypt the infra token under the old key too (it was created
    // under the dev fallback key above).
    db.query('UPDATE infra_nodes SET auth_token = ? WHERE id = ?')
      .run(secretBox.encryptInfraNodeToken(node.id, 'legacy-plain-token-0123456789abcd'), node.id);
    const stored = secretBox.encryptSettingSecrets('bh11_setting', { api_key: 's3cret-value' }, ['api_key']);
    db.query('INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('bh11_setting', JSON.stringify(stored), Date.now());
    // Rotate: new current + old previous, sweep, then drop previous.
    process.env.MICAHOST_CONFIG_ENCRYPTION_KEY = newKey;
    process.env.MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS = oldKey;
    const report = secretBox.rotateAllStoredSecrets();
    expect(report.failed).toBe(0);
    expect(report.rotated).toBeGreaterThanOrEqual(1);
    delete process.env.MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS;
    const row = db.query<{ value: string }, []>(
      "SELECT value FROM shop_settings WHERE key = 'bh11_setting'").get()!;
    const parsed = JSON.parse(row.value) as Record<string, unknown>;
    expect(secretBox.decryptSettingSecrets('bh11_setting', parsed, ['api_key']).value.api_key).toBe('s3cret-value');
    // Wrong key: decrypt throws (no blanking) and blank overwrite refused.
    process.env.MICAHOST_CONFIG_ENCRYPTION_KEY = '33'.repeat(32);
    expect(() => secretBox.decryptSettingSecrets('bh11_setting', parsed, ['api_key'])).toThrow();
    expect(() => secretBox.encryptSettingSecrets('bh11_setting', { api_key: '' }, ['api_key'])).toThrow();
    const after = db.query<{ value: string }, []>(
      "SELECT value FROM shop_settings WHERE key = 'bh11_setting'").get()!;
    expect(after.value).toBe(row.value);
  } finally {
    process.env = prevEnv;
  }
});

test('L3: pricing save rejects out-of-range values instead of silently resetting', async () => {
  const pricing = await import('./pricing');
  const cfg = pricing.getPricingConfig();
  expect(() => pricing.savePricingConfig(
    { ...cfg, bundleDiscountBps: { ...cfg.bundleDiscountBps, sessions5: 99_999 } }, adminId)).toThrow();
  expect(() => pricing.savePricingConfig(
    { ...cfg, sessionExtendHourlyVnd: { ...cfg.sessionExtendHourlyVnd, le4Gb: Number.NaN } }, adminId)).toThrow();
  expect(() => pricing.savePricingConfig(
    { ...cfg, promo: { ...cfg.promo, firstMonthDiscountPercent: 95 } }, adminId)).toThrow();
  expect(() => pricing.savePricingConfig(
    { ...cfg, session3hVnd: { ...cfg.session3hVnd, le4Gb: 0 } }, adminId)).toThrow();
  // Unchanged config still saves.
  expect(pricing.savePricingConfig(cfg, adminId).promo.firstMonthDiscountPercent)
    .toBe(cfg.promo.firstMonthDiscountPercent);
});

test('L4: deleted promo coupon does not resurrect on reseed', () => {
  db.query("DELETE FROM coupons WHERE code = 'CODEMINI9K'").run();
  // seedCatalog is process-guarded; simulate restart via the marker path:
  // catalogSeededOnce must report seeded and seedPromoCoupons is gated by it.
  expect(shop.catalogSeededOnce(db)).toBe(true);
  const row = db.query<{ n: number }, []>(
    "SELECT COUNT(*) AS n FROM coupons WHERE code = 'CODEMINI9K'").get()!;
  expect(row.n).toBe(0);
});

test('L5: launch snapshot counts only full admins; OVH mock is a demo flag', async () => {
  const launch = await import('./launch-readiness');
  const snap = launch.collectLaunchSnapshot({ ...process.env, MICAHOST_OVH_MOCK: '1' });
  // adminId is full admin; staffBit0Id is limited staff and must not count.
  const fullAdmins = db.query<{ n: number }, []>(
    "SELECT COUNT(*) AS n FROM accounts WHERE role = 'admin' AND staff_role_id IS NULL AND banned_at IS NULL",
  ).get()!.n;
  expect(snap.adminCount).toBe(fullAdmins);
  expect(snap.demoFlagsOn).toContain('MICAHOST_OVH_MOCK');
});

test('L10: DB enforces one running backup per service', async () => {
  const backups = await import('./service-backups');
  backups.ensureBackupSchema(db);
  const svcId = `bh11-svc-${randomUUID().slice(0, 8)}`;
  // Minimal service row for FK.
  const orderId = randomUUID();
  db.query(`INSERT INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
    VALUES ('bh11-backup-plan', 'hosting', 'game', 'BH11 Backup', '1', '2 GB', '10 GB', 'test', 50000, '[]', 0, 0, ?)
    ON CONFLICT(id) DO NOTHING`).run(Date.now());
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'bh11-backup-plan', 'BH11 Backup', 'hosting', 'game', ?, '1', '2 GB', '10 GB', 1, 50000, 50000, 'active', ?)`)
    .run(orderId, customerId, location, Date.now());
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, expires_at, created_at)
    VALUES (?, ?, ?, 'BH11 Backup', 'hosting', 'game', ?, '1', '2 GB', '10 GB', 'active', ?, ?)`)
    .run(svcId, orderId, customerId, location, Date.now() + 86_400_000, Date.now());
  const insert = db.query(`INSERT INTO service_backups
    (id, service_id, account_id, kind, status, paths_json, created_at)
    VALUES (?, ?, ?, 'manual', 'running', '[]', ?)`);
  insert.run(randomUUID(), svcId, customerId, Date.now());
  expect(() => insert.run(randomUUID(), svcId, customerId, Date.now())).toThrow();
});
