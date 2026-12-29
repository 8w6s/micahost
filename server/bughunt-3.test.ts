import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * Regression tests for bug-hunt round 3 (bughunt3-2026-12-26.md):
 * H1-H4, M1-M13, L1-L11. One shared DB, tests run in order; quota is the
 * default publish config (node 32GB, reserve 4GB, 30% => 8.4GB quota).
 */

const dir = mkdtempSync(join(tmpdir(), 'micahost-bughunt3-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const pub = await import('./publish');
const payments = await import('./payments');
const pricing = await import('./pricing');
const secretBox = await import('./secret-box');
const envValidation = await import('./env-validation');
const idem = await import('./idempotency');
const health = await import('./health');
const wakeLink = await import('./shop/wake-link');
const readiness = await import('./payment-readiness');
const sessionRental = await import('./session-rental');
const reconciliation = await import('./payment-reconciliation');
let db = accounts.database();

let adminId = 0;
let staffPublishId = 0; // bit 0 only
let staffPricingId = 0; // bit 5 only
const location = shop.listLocations()[0];

function insertAccount(email: string, role = 'customer', balance = 0) {
  return Number(db.query(
    'INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, ?, ?, ?)',
  ).run(email, 'test', role, balance).lastInsertRowid);
}

function insertStaff(email: string, bit: number) {
  const id = insertAccount(email, 'admin');
  const roleId = randomUUID();
  db.query('INSERT INTO staff_roles (id, name, permissions_mask, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(roleId, `bit${bit}`, String(1 << bit), Date.now(), Date.now());
  db.query('UPDATE accounts SET staff_role_id = ? WHERE id = ?').run(roleId, id);
  return id;
}

function insertProduct(id: string, ram: string, price: number, enabled = 1, panelType = 'game') {
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations,
     enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', ?, ?, '2 vCPU', ?, '40 GB NVMe', 'Gói kiểm thử bughunt3', ?, ?, ?, 0, ?, ?)`)
    .run(id, panelType, `Gói ${id}`, ram, price,
      enabled ? JSON.stringify([location]) : '[]', enabled,
      JSON.stringify({ eggId: 'minecraft-paper', dockerImage: 'itzg/minecraft-server' }),
      Date.now());
}

function balanceOf(accountId: number) {
  return db.query<{ balance: number }, [number]>(
    'SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?',
  ).get(accountId)!.balance;
}

beforeAll(() => {
  accounts.closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'bughunt3.sqlite');
  db = accounts.database();
  shop.seedGameDraftProducts();
  shop.seedCodeCatalogDrafts(db);
  adminId = insertAccount('admin@bughunt3.test', 'admin', 10_000_000);
  staffPublishId = insertStaff('staff-publish@bughunt3.test', 0);
  staffPricingId = insertStaff('staff-pricing@bughunt3.test', 5);
  shop.savePaymentSettings({
    bank_name: 'Example Bank', bank_bin: '', account_number: '12345678',
    account_name: 'Example Account', note: '',
  });
  insertProduct('bh3-game-4g', '4 GB', 100_000);
  insertProduct('bh3-game-2g', '2 GB', 60_000);
}, 60_000); // seeds full game+code catalogs; slow under CPU load

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

/* ---------------- M11 secret-box ---------------- */

test('M11: enc:v1:-looking plaintext round-trips, empty round-trips', () => {
  const tricky = 'enc:v1:not-actually-ciphertext';
  const stored = secretBox.encryptSecret(tricky, 'aad-test');
  expect(stored).not.toBe(tricky);
  expect(secretBox.decryptSecret(stored, 'aad-test')).toBe(tricky);
  expect(secretBox.decryptSecret(secretBox.encryptSecret('', 'aad-test'), 'aad-test')).toBe('');
});

test('M11: malformed encryption key fails closed, previous key decrypts + rotates', () => {
  const prev = process.env.MICAHOST_CONFIG_ENCRYPTION_KEY;
  const prevOld = process.env.MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS;
  try {
    process.env.MICAHOST_CONFIG_ENCRYPTION_KEY = 'not-a-valid-key!!';
    expect(() => secretBox.encryptSecret('x', 'aad')).toThrow();
    // Rotate: encrypt under old key, then switch current + previous.
    const oldKey = Buffer.alloc(32, 7).toString('hex');
    const newKey = Buffer.alloc(32, 9).toString('hex');
    process.env.MICAHOST_CONFIG_ENCRYPTION_KEY = oldKey;
    delete process.env.MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS;
    const stored = secretBox.encryptSecret('rotate-me', 'aad');
    process.env.MICAHOST_CONFIG_ENCRYPTION_KEY = newKey;
    process.env.MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS = oldKey;
    expect(secretBox.decryptSecret(stored, 'aad')).toBe('rotate-me');
    const rotated = secretBox.rotateSecretValue(stored, 'aad');
    delete process.env.MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS;
    expect(secretBox.decryptSecret(rotated, 'aad')).toBe('rotate-me');
  } finally {
    if (prev === undefined) delete process.env.MICAHOST_CONFIG_ENCRYPTION_KEY;
    else process.env.MICAHOST_CONFIG_ENCRYPTION_KEY = prev;
    if (prevOld === undefined) delete process.env.MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS;
    else process.env.MICAHOST_CONFIG_ENCRYPTION_KEY_PREVIOUS = prevOld;
  }
});

test('M11: settings secrets stored encrypted, read back plaintext', () => {
  payments.saveSepaySettings({
    enabled: true, bank_code: 'MB', account_number: '1234567890',
    account_name: 'Example Account', webhook_token: 'sepay-secret-token-123-0123456789',
  } as never);
  const raw = db.query<{ value: string }, []>(
    "SELECT value FROM shop_settings WHERE key = 'sepay_settings'",
  ).get()!.value;
  expect(raw).not.toContain('sepay-secret-token-123-0123456789');
  expect(raw).toContain('enc:v1:');
  expect(payments.getSepaySettings().webhook_token).toBe('sepay-secret-token-123-0123456789');
});

/* ---------------- M12 / H4 env + PayPal ---------------- */

test('M12: production detection, origin strictness, api host, weak secrets', () => {
  const good = {
    NODE_ENV: 'production',
    MICAHOST_ORIGIN: 'https://micahost.vn',
    MICAHOST_SESSION_SECRET: 'a'.repeat(40) + 'B3!',
    MICAHOST_CONFIG_ENCRYPTION_KEY: '9f2c41a8b7e03d5f1a6c8e2b4d7093f5a1c6e8b2d4f7093a5c1e6b8d2f4a7093',
    MICAHOST_WAKE_LINK_SECRET: 'wake-secret-value-0123456789abcdef',
  };
  expect(envValidation.isProductionEnv({ MICAHOST_ENV: 'production' })).toBe(true);
  expect(envValidation.isProductionEnv({ NODE_ENV: 'development' })).toBe(false);
  const errors = (env: Record<string, string>) =>
    envValidation.validateProductionEnv(env).errors.join(' ');
  expect(errors(good)).toBe('');
  expect(errors({ ...good, MICAHOST_ORIGIN: 'https://user:pass@micahost.vn' })).toContain('ORIGIN');
  expect(errors({ ...good, MICAHOST_ORIGIN: 'https://micahost.vn/' })).toContain('ORIGIN');
  expect(errors({ ...good, MICAHOST_API_HOST: '0.0.0.0' })).toContain('API_HOST');
  expect(errors({ ...good, MICAHOST_SESSION_SECRET: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' })).not.toBe('');
  // bughunt11 M4: 'prod' is recognized as production (fail-safe), a
  // near-miss spelling still errors instead of silently skipping.
  expect(errors({ ...good, MICAHOST_ENV: 'prod' })).toBe('');
  expect(errors({ ...good, MICAHOST_ENV: 'productionn' })).toContain('MICAHOST_ENV');
  expect(errors({ ...good, MICAHOST_PROXMOX_URL: 'http://pve.example.com:8006', MICAHOST_PROXMOX_TOKEN_ID: 'root@pam!x', MICAHOST_PROXMOX_TOKEN_SECRET: 's' })).toContain('https');
});

test('H4: PayPal sandbox blocked in production, explicit live required', () => {
  const errors = (env: Record<string, string>) =>
    envValidation.validateProductionEnv(env).errors.join(' ');
  const base = {
    NODE_ENV: 'production',
    MICAHOST_ORIGIN: 'https://micahost.vn',
    MICAHOST_SESSION_SECRET: 'a'.repeat(40) + 'B3!',
    MICAHOST_CONFIG_ENCRYPTION_KEY: '9f2c41a8b7e03d5f1a6c8e2b4d7093f5a1c6e8b2d4f7093a5c1e6b8d2f4a7093',
  };
  expect(errors({ ...base, PAYPAL_MODE: 'sandbox' })).toContain('PAYPAL');
  expect(errors({ ...base, PAYPAL_CLIENT_ID: 'x', PAYPAL_CLIENT_SECRET: 'y' })).toContain('PAYPAL');
  expect(errors({ ...base, PAYPAL_MODE: 'live', PAYPAL_CLIENT_ID: 'x', PAYPAL_CLIENT_SECRET: 'y' })).not.toContain('PayPal');
  const settings = {
    enabled: true, client_id: 'id', client_secret: 'secret', mode: 'sandbox',
    currency: 'USD', fx_rates: { USD: 25_000 },
  };
  expect(readiness.isPaypalPaymentReady(settings as never, { NODE_ENV: 'production' })).toBe(false);
  expect(readiness.isPaypalPaymentReady({ ...settings, mode: 'live' } as never, { NODE_ENV: 'production' })).toBe(true);
});

/* ---------------- L10 health ---------------- */

test('L10: public health hides sizes/topology, mode is development outside prod', () => {
  const report = health.collectHealth({ heartbeats: null, env: {} });
  expect(report.mode).toBe('development');
  const pubReport = health.publicHealthReport(report);
  const serialized = JSON.stringify(pubReport);
  expect(serialized).not.toContain('sizeBytes');
  expect(serialized).not.toContain('freeBytes');
  expect(serialized).not.toContain('byDriver');
  expect(serialized).not.toContain('journalMode');
});

/* ---------------- L11 pricing parse/merge ---------------- */

test('L11: parseRamGb multipliers, ladder monotonic + invalid entry ignored', () => {
  expect(pricing.parseRamGb('2x4 GB')).toBe(8);
  expect(pricing.parseRamGb('4 GB x2')).toBe(8);
  expect(pricing.parseRamGb('4 GB')).toBe(4);
  const cfg = pricing.mergePricingConfig({
    monthlyLadderVnd: { '2': 100_000, '4': 50_000, '8': 'junk', '16': 300_000 },
  } as never);
  expect(cfg.monthlyLadderVnd['4']).toBeGreaterThanOrEqual(cfg.monthlyLadderVnd['2']);
  expect(Number.isFinite(cfg.monthlyLadderVnd['8'])).toBe(true);
  expect(cfg.topupBonusBps).toBeLessThanOrEqual(1000);
});

/* ---------------- M8/M9 idempotency ---------------- */

test('M8: transient failure not cached, same key retry succeeds', async () => {
  const accountId = insertAccount('idem1@bughunt3.test');
  let calls = 0;
  await expect(idem.runIdempotent(
    { accountId, action: 'test-transient', key: 'key-transient-1', fingerprint: 'f' },
    async () => { calls += 1; throw new Error('insufficient balance'); },
  )).rejects.toThrow('insufficient balance');
  const result = await idem.runIdempotent(
    { accountId, action: 'test-transient', key: 'key-transient-1', fingerprint: 'f' },
    async () => { calls += 1; return { ok: true }; },
  );
  expect(result).toEqual({ ok: true });
  expect(calls).toBe(2);
  // Completed outcome replays without re-running.
  const replay = await idem.runIdempotent(
    { accountId, action: 'test-transient', key: 'key-transient-1', fingerprint: 'f' },
    async () => { calls += 1; return { ok: false }; },
  );
  expect(replay).toEqual({ ok: true });
  expect(calls).toBe(2);
});

test('M8: fresh pending lease blocks, expired lease is taken over', async () => {
  const accountId = insertAccount('idem2@bughunt3.test');
  const now = Date.now();
  idem.ensureIdempotencySchema(db);
  db.query(`INSERT INTO money_idempotency
    (account_id, action, idempotency_key, fingerprint, status, result_json, created_at, updated_at)
    VALUES (?, 'test-lease', 'key-lease-1', 'f', 'pending', NULL, ?, ?)`)
    .run(accountId, now, now);
  await expect(idem.runIdempotent(
    { accountId, action: 'test-lease', key: 'key-lease-1', fingerprint: 'f' },
    async () => ({ ok: true }),
  )).rejects.toThrow(/in progress/);
  db.query('UPDATE money_idempotency SET updated_at = ? WHERE account_id = ?')
    .run(now - 10 * 60_000, accountId);
  const result = await idem.runIdempotent(
    { accountId, action: 'test-lease', key: 'key-lease-1', fingerprint: 'f' },
    async () => ({ ok: true }),
  );
  expect(result).toEqual({ ok: true });
});

test('M9: requireIdempotencyKey rejects missing/invalid keys', () => {
  expect(() => idem.requireIdempotencyKey({}, new Request('http://x/'))).toThrow();
  expect(idem.requireIdempotencyKey(
    { idempotency_key: 'abc-def-123' }, new Request('http://x/'),
  )).toBe('abc-def-123');
});

/* ---------------- M7 / M10 / L5 pricing + staff scope ---------------- */

test('M7: pricing config syncs seeded promo coupons, preserves disabled', () => {
  shop.seedPromoCoupons(db);
  db.query("UPDATE coupons SET enabled = 0 WHERE code = 'CODEMINI50'").run();
  const cfg = pricing.getPricingConfig();
  pricing.savePricingConfig({
    ...cfg,
    promo: { ...cfg.promo, firstMonthDiscountPercent: 40, codeMiniFirstMonthVnd: 2_700 },
  }, adminId);
  const thangDau = db.query<{ discount_value: number; description: string; enabled: number }, []>(
    "SELECT discount_value, description, enabled FROM coupons WHERE code = 'THANGDAU25'",
  ).get()!;
  expect(thangDau.discount_value).toBe(40);
  expect(thangDau.description).toContain('40%');
  const codeMini = db.query<{ discount_value: number; enabled: number }, []>(
    "SELECT discount_value, enabled FROM coupons WHERE code = 'CODEMINI50'",
  ).get()!;
  expect(codeMini.discount_value).toBe(6_300); // fixed: Mini 9.000 -> 2.700 exactly
  expect(codeMini.enabled).toBe(0);
  // Restore defaults for later tests.
  pricing.savePricingConfig(cfg, adminId);
});

test('M10: staff bits cannot save pricing/quota config or deep-discount', () => {
  const cfg = pricing.getPricingConfig();
  expect(() => pricing.savePricingConfig(cfg, staffPricingId)).toThrow(/quản trị tối cao/);
  expect(() => pricing.savePricingConfig(
    { ...cfg, topupBonusBps: 5_000 }, adminId,
  )).toThrow();
  expect(() => pub.savePublishConfig(staffPublishId, { quotaPercent: 90 })).toThrow();
  // Deep discount below half suggested/current needs full admin.
  expect(() => pub.bulkUpdatePrices(staffPublishId, [{ id: 'bh3-game-4g', priceVnd: 1_000 }]))
    .toThrow(/sàn|quản trị tối cao/);
  const ok = pub.bulkUpdatePrices(staffPublishId, [{ id: 'bh3-game-4g', priceVnd: 90_000 }]);
  expect(ok.priceUpdated).toContain('bh3-game-4g');
  pub.bulkUpdatePrices(adminId, [{ id: 'bh3-game-4g', priceVnd: 100_000 }]);
});

test('L5: invalid publish/pricing config rejected, not silently reset', () => {
  expect(() => pub.savePublishConfig(adminId, { quotaPercent: 0 })).toThrow();
  expect(() => pub.savePublishConfig(adminId, { nodeRamGb: Number.NaN })).toThrow();
  const cfg = pricing.getPricingConfig();
  expect(() => pricing.savePricingConfig(
    { ...cfg, session3hVnd: { ...cfg.session3hVnd, le4Gb: 'junk' } }, adminId,
  )).toThrow();
  expect(pub.getPublishConfig().quotaPercent).toBe(30);
});

/* ---------------- M6 session promo + create idempotency ---------------- */

test('M6: only first collecting session gets promo price; create idempotent', () => {
  const hostId = insertAccount('host@bughunt3.test');
  const sessions = sessionRental;
  const first = sessions.createRentalSession({
    hostAccountId: hostId, productId: 'bh3-game-4g', durationHours: 3, splitCount: 2,
    idempotencyKey: 'bh3-session-create-1',
  });
  const replay = sessions.createRentalSession({
    hostAccountId: hostId, productId: 'bh3-game-4g', durationHours: 3, splitCount: 2,
    idempotencyKey: 'bh3-session-create-1',
  });
  expect(replay.id).toBe(first.id);
  const promoPrice = pricing.getPricingConfig().promo.firstSessionVnd;
  expect(first.total_amount).toBe(promoPrice);
  for (let i = 0; i < 4; i += 1) {
    const extra = sessions.createRentalSession({
      hostAccountId: hostId, productId: 'bh3-game-4g', durationHours: 3, splitCount: 2,
    });
    expect(extra.total_amount).toBeGreaterThan(promoPrice);
  }
  const promoCount = db.query<{ n: number }, [number]>(
    "SELECT COUNT(*) AS n FROM rental_sessions WHERE host_account_id = ? AND is_promo = 1 AND status = 'collecting'",
  ).get(hostId)!.n;
  expect(promoCount).toBe(1);
});

/* ---------------- H3 SePay unmatched holds + L2 ---------------- */

test('H3: unmatched SePay transfers create reconciliation holds', () => {
  reconciliation.ensurePaymentReconciliationSchema(db);
  const holdsBefore = db.query<{ n: number }, []>(
    'SELECT COUNT(*) AS n FROM payment_reconciliation_holds',
  ).get()!.n;
  const empty = payments.processSepayWebhook({
    id: 'bh3-sepay-empty', transferType: 'in', transferAmount: 50_000,
    accountNumber: '1234567890', content: '',
  });
  expect(empty.ignored).toBe('empty_content');
  const notFound = payments.processSepayWebhook({
    id: 'bh3-sepay-notfound', transferType: 'in', transferAmount: 50_000,
    accountNumber: '1234567890', content: 'MICA-20261226-ZZZZ99',
  });
  expect(notFound.ignored).toBe('invoice_not_found');
  const mismatchAccount = insertAccount('mismatch@bughunt3.test');
  const mismatchOrder = shop.createOrder(mismatchAccount, 'bh3-game-2g', location, 1);
  const mismatch = payments.processSepayWebhook({
    id: 'bh3-sepay-mismatch', transferType: 'in', transferAmount: 50_000,
    accountNumber: '9999999999', content: mismatchOrder.number,
  });
  expect(mismatch.ignored).toBe('account_mismatch');
  // Missing tx id: still held, distinct payloads get distinct holds (L2).
  const noId1 = payments.processSepayWebhook({
    transferType: 'in', transferAmount: 11_000, accountNumber: '1234567890', content: 'hello',
  });
  const noId2 = payments.processSepayWebhook({
    transferType: 'in', transferAmount: 12_000, accountNumber: '1234567890', content: 'hello',
  });
  expect(noId1.reconciliationHoldId).toBeTruthy();
  expect(noId2.reconciliationHoldId).toBeTruthy();
  expect(noId1.reconciliationHoldId).not.toBe(noId2.reconciliationHoldId);
  const holdsAfter = db.query<{ n: number }, []>(
    'SELECT COUNT(*) AS n FROM payment_reconciliation_holds',
  ).get()!.n;
  expect(holdsAfter - holdsBefore).toBe(5);
  // Redelivery of same tx id dedupes.
  payments.processSepayWebhook({
    id: 'bh3-sepay-empty', transferType: 'in', transferAmount: 50_000,
    accountNumber: '1234567890', content: '',
  });
  expect(db.query<{ n: number }, []>(
    'SELECT COUNT(*) AS n FROM payment_reconciliation_holds',
  ).get()!.n).toBe(holdsAfter);
});

test('L2: resolving a reconciliation hold scrubs raw payload', () => {
  const hold = db.query<{ id: string }, []>(
    "SELECT id FROM payment_reconciliation_holds WHERE external_id = 'bh3-sepay-notfound'",
  ).get()!;
  reconciliation.resolvePaymentReconciliationHold(hold.id, adminId, 'bh3 test');
  const after = db.query<{ payload: string; status: string }, [string]>(
    'SELECT payload, status FROM payment_reconciliation_holds WHERE id = ?',
  ).get(hold.id)!;
  expect(after.payload).toBe('');
  expect(after.status).not.toBe('pending');
});

/* ---------------- H1 quota recheck at payment ---------------- */

const h1Buyers: number[] = [];

test('H1: sequential unpaid orders cannot oversell quota at payment', () => {
  const orders = [];
  for (let i = 0; i < 5; i += 1) {
    const accountId = insertAccount(`h1-${i}@bughunt3.test`, 'customer', 500_000);
    h1Buyers.push(accountId);
    orders.push({ accountId, order: shop.createOrder(accountId, 'bh3-game-4g', location, 1) });
  }
  const outcomes = orders.map(({ accountId, order }) => {
    const outcome = shop.payInvoiceWithBalance(order.invoiceId, accountId);
    // Provision async không có node thật trong test: ổn định active để
    // RAM đã bán được tính cho lần thanh toán kế tiếp.
    if (outcome.serviceId) {
      db.query("UPDATE services SET status = 'active' WHERE id = ?").run(outcome.serviceId);
    }
    return outcome;
  });
  const granted = outcomes.filter((o) => !('quotaBlocked' in o && o.quotaBlocked));
  const blocked = outcomes.filter((o) => 'quotaBlocked' in o && o.quotaBlocked);
  // Quota 8.4GB, each service 4GB => exactly 2 granted.
  expect(granted).toHaveLength(2);
  expect(blocked).toHaveLength(3);
  const state = pub.quotaState();
  expect(state.soldRamGb).toBeLessThanOrEqual(state.quotaRamGb);
  // Blocked buyers got their money back and a waitlist slot.
  for (const { accountId } of orders.slice(2)) {
    expect(balanceOf(accountId)).toBe(500_000);
    const entry = pub.myWaitlist(accountId).find((e) => e.product_id === 'bh3-game-4g');
    expect(entry).toBeTruthy();
    expect(['waiting', 'notified']).toContain(entry!.status);
  }
});

test('M3: notified hold only subsidises the same product', () => {
  const accountId = insertAccount('m3@bughunt3.test');
  const now = Date.now();
  // Free one sold slot so the hold is realistic (sold 4 + reserved 4 <= 8.4).
  const soldService = db.query<{ id: string }, []>(
    "SELECT id FROM services WHERE panel_type = 'game' AND status = 'active' ORDER BY created_at LIMIT 1",
  ).get()!;
  db.query("UPDATE services SET status = 'terminated' WHERE id = ?").run(soldService.id);
  const id = randomUUID();
  db.query(`INSERT INTO plan_waitlist
    (id, account_id, product_id, product_name, ram_gb, status, hold_until, created_at, updated_at)
    VALUES (?, ?, 'bh3-game-4g', 'Gói bh3-game-4g', 4, 'notified', ?, ?, ?)`)
    .run(id, accountId, now + 3_600_000, now, now);
  try {
    expect(pub.monthlySlotFits(4, accountId, now, 'bh3-game-4g')).toBe(true);
    expect(pub.monthlySlotFits(4, accountId, now, 'bh3-game-8g')).toBe(false);
    expect(pub.monthlySlotFits(4, accountId, now)).toBe(false);
  } finally {
    db.query('DELETE FROM plan_waitlist WHERE id = ?').run(id);
    db.query("UPDATE services SET status = 'active' WHERE id = ?").run(soldService.id);
  }
});

test('L6: waitlist cap per account + duplicate join returns existing', () => {
  insertProduct('bh3-game-1g', '1 GB', 40_000);
  insertProduct('bh3-game-8g', '8 GB', 200_000);
  const accountId = insertAccount('l6@bughunt3.test');
  const first = pub.joinWaitlist(accountId, 'bh3-game-4g');
  const dup = pub.joinWaitlist(accountId, 'bh3-game-4g');
  expect(dup.id).toBe(first.id);
  pub.joinWaitlist(accountId, 'bh3-game-2g');
  pub.joinWaitlist(accountId, 'bh3-game-1g');
  expect(() => pub.joinWaitlist(accountId, 'bh3-game-8g')).toThrow();
});

test('M5: unpaid order does not fulfil waitlist entry', () => {
  const accountId = db.query<{ id: number }, []>(
    "SELECT id FROM accounts WHERE email = 'mismatch@bughunt3.test'",
  ).get()!.id;
  const entry = pub.joinWaitlist(accountId, 'bh3-game-2g');
  expect(entry.status).toBe('waiting');
  const invoice = db.query<{ id: string }, [number]>(
    `SELECT i.id FROM invoices i JOIN orders o ON o.id = i.order_id
     WHERE i.account_id = ? AND o.status = 'pending_payment'`,
  ).get(accountId)!;
  shop.cancelUnpaidOrder(invoice.id, accountId);
  const after = pub.myWaitlist(accountId).find((e) => e.id === entry.id);
  expect(after?.status).toBe('waiting');
});

/* ---------------- H2 upgrade / admin-direct quota ---------------- */

test('H2: upgrade delta and admin-direct creation respect quota', () => {
  const service = db.query<{ id: string }, [number]>(
    "SELECT id FROM services WHERE account_id = ? AND status IN ('pending','provisioning','active')",
  ).get(h1Buyers[0])!;
  expect(() => shop.createPlanUpgradeInvoice(service.id, h1Buyers[0], 'bh3-game-8g'))
    .toThrow(/quota|slot|đầy/i);
  expect(() => shop.adminCreateDirectService({
    accountId: h1Buyers[1],
    productId: 'bh3-game-4g',
    location,
    termMonths: 1,
    billingMode: 'paid_free',
    provisionMode: 'pending',
  }, adminId)).toThrow(/quota|slot|đầy/i);
});

/* ---------------- M1 / L1 guest refund holds ---------------- */

test('L1: second late guest transfer accumulates into pending hold', async () => {
  const holds = await import('./guest-refund-holds');
  holds.ensureGuestRefundHoldSchema(db);
  const paymentId = randomUUID();
  const first = holds.recordGuestRefundHold(db, {
    paymentId, amount: 10_000, reason: 'bh3-late', displayName: 'Khách mời',
  });
  const second = holds.recordGuestRefundHold(db, {
    paymentId, amount: 15_000, reason: 'bh3-late', displayName: 'Khách mời',
  });
  expect(second).toBe(first);
  const row = db.query<{ amount: number }, [string]>(
    'SELECT amount FROM rental_guest_refund_holds WHERE id = ?',
  ).get(first!)!;
  expect(row.amount).toBe(25_000);
  expect(holds.resolveGuestRefundHold(first!, adminId, 'đã hoàn')).toBe(true);
  const third = holds.recordGuestRefundHold(db, {
    paymentId, amount: 5_000, reason: 'bh3-late', displayName: 'Khách mời',
  });
  expect(third).not.toBe(first);
});

test('M1: stranded guest partial swept to refund hold, not host wallet', () => {
  const hostId = insertAccount('m1-host@bughunt3.test', 'customer', 7_000);
  const invoice = shop.createWalletTopupInvoice(hostId, 100_000);
  const session = db.query<{ id: string }, []>(
    'SELECT id FROM rental_sessions ORDER BY created_at LIMIT 1',
  ).get()!;
  const paymentId = randomUUID();
  db.query(`INSERT INTO rental_session_payments
    (id, session_id, kind, display_name, amount, invoice_id, status, created_at)
    VALUES (?, ?, 'guest_share', 'Bạn của host', 40000, ?, 'pending', ?)`)
    .run(paymentId, session.id, invoice.invoiceId, Date.now());
  const outcome = shop.settleInvoiceAutomatically({
    invoiceId: invoice.invoiceId, provider: 'sepay', externalId: 'bh3-m1-partial',
    reference: 'SEPAY-bh3-m1', amountVnd: 40_000, currency: 'VND', amountDisplay: '40.000 ₫',
  });
  expect(outcome.reason).toBe('underpaid');
  db.query("UPDATE invoices SET status = 'cancelled' WHERE id = ?").run(invoice.invoiceId);
  expect(shop.sweepStrandedPartialPayments()).toBeGreaterThanOrEqual(1);
  expect(balanceOf(hostId)).toBe(7_000);
  const hold = db.query<{ amount: number; status: string }, [string]>(
    'SELECT amount, status FROM rental_guest_refund_holds WHERE payment_id = ?',
  ).get(paymentId)!;
  expect(hold.amount).toBe(40_000);
  expect(hold.status).toBe('pending_refund');
});

/* ---------------- L3 coupon reservation / L4 bonus snapshot ---------------- */

test('L3: coupon order due in 2h and stale sweep releases coupon', () => {
  insertProduct('bh3-code-1', '1 GB', 50_000, 1, 'code');
  db.query('UPDATE catalog_products SET provision_config = ? WHERE id = ?')
    .run(JSON.stringify({ codeEggId: 'node-bot', dockerImage: 'node:22' }), 'bh3-code-1');
  db.query(`INSERT OR REPLACE INTO coupons
    (code, description, discount_type, discount_value, max_discount, min_amount,
     applies_to, max_uses, used_count, expires_at, enabled, created_at)
    VALUES ('BH3TEST', 'bh3', 'percent', 10, 0, 0, 'all', 0, 0, NULL, 1, ?)`)
    .run(Date.now());
  const accountId = insertAccount('l3@bughunt3.test');
  const before = Date.now();
  const order = shop.createOrder(accountId, 'bh3-code-1', location, 1, '', '', 'BH3TEST');
  const invoice = db.query<{ due_at: number }, [string]>(
    'SELECT due_at FROM invoices WHERE id = ?',
  ).get(order.invoiceId)!;
  expect(invoice.due_at - before).toBeLessThanOrEqual(2 * 3_600_000 + 5_000);
  expect(db.query<{ used_count: number }, []>(
    "SELECT used_count FROM coupons WHERE code = 'BH3TEST'",
  ).get()!.used_count).toBe(1);
  db.query('UPDATE invoices SET due_at = ? WHERE id = ?').run(Date.now() - 1_000, order.invoiceId);
  shop.cancelStaleInvoices(Date.now());
  expect(db.query<{ status: string }, [string]>(
    'SELECT status FROM invoices WHERE id = ?',
  ).get(order.invoiceId)!.status).toBe('cancelled');
  expect(db.query<{ used_count: number }, []>(
    "SELECT used_count FROM coupons WHERE code = 'BH3TEST'",
  ).get()!.used_count).toBe(0);
});

test('L4: top-up bonus snapshotted at invoice creation', () => {
  const cfg = pricing.getPricingConfig();
  const accountId = insertAccount('l4@bughunt3.test');
  const invoice = shop.createWalletTopupInvoice(accountId, 200_000);
  const row = db.query<{ topup_bonus_vnd: number | null }, [string]>(
    'SELECT topup_bonus_vnd FROM invoices WHERE id = ?',
  ).get(invoice.invoiceId)!;
  const expectedBonus = row.topup_bonus_vnd ?? 0;
  // Admin changes bonus after invoice creation; settle must use snapshot.
  pricing.savePricingConfig({ ...cfg, topupBonusBps: 1_000, topupBonusMinVnd: 1_000 }, adminId);
  try {
    const outcome = shop.settleInvoiceAutomatically({
      invoiceId: invoice.invoiceId, provider: 'sepay', externalId: 'bh3-l4-topup',
      reference: 'SEPAY-bh3-l4', amountVnd: 200_000, currency: 'VND', amountDisplay: '200.000 ₫',
    });
    expect(outcome.settled).toBe(true);
    expect(balanceOf(accountId)).toBe(200_000 + expectedBonus);
  } finally {
    pricing.savePricingConfig(cfg, adminId);
  }
});

/* ---------------- M13 domains ---------------- */

test('M13: verify race keeps competitors; stale verified re-checked', async () => {
  const domains = await import('./shop/domains');
  const serviceA = db.query<{ id: string }, [number]>(
    "SELECT id FROM services WHERE account_id = ? AND status = 'active'",
  ).get(h1Buyers[0])!;
  const serviceB = db.query<{ id: string }, [number]>(
    "SELECT id FROM services WHERE account_id = ? AND status = 'active'",
  ).get(h1Buyers[1])!;
  // Hunt74: custom HTTPS domains target web/app services, not game.
  db.query("UPDATE services SET panel_type = 'web' WHERE id IN (?, ?)").run(serviceA.id, serviceB.id);
  const claimA = domains.addServiceDomain({
    accountId: h1Buyers[0], serviceId: serviceA.id, domain: 'bh3.khachhang.vn', targetPort: 8080,
  });
  const claimB = domains.addServiceDomain({
    accountId: h1Buyers[1], serviceId: serviceB.id, domain: 'bh3.khachhang.vn', targetPort: 8080,
  });
  // Claim A deleted while DNS resolves: competitor B must survive.
  await expect(domains.verifyServiceDomain(
    { id: claimA.id, accountId: h1Buyers[0] },
    async () => {
      db.query('DELETE FROM service_domains WHERE id = ?').run(claimA.id);
      return [[claimA.verification_token!]];
    },
  )).rejects.toThrow(/không còn tồn tại|Không tìm thấy/);
  expect(db.query<{ id: string }, [string]>(
    'SELECT id FROM service_domains WHERE id = ?',
  ).get(claimB.id)).toBeTruthy();
  // B verifies normally, then TXT disappears after 31 days -> downgraded.
  const verified = await domains.verifyServiceDomain(
    { id: claimB.id, accountId: h1Buyers[1] },
    async () => [[claimB.verification_token!]],
  );
  expect(verified.verification_status).toBe('verified');
  db.query('UPDATE service_domains SET verified_at = ? WHERE id = ?')
    .run(Date.now() - 31 * 86_400_000, claimB.id);
  const downgraded = await domains.reverifyStaleServiceDomains(
    Date.now(), async () => [],
  );
  expect(downgraded).toBeGreaterThanOrEqual(1);
  expect(db.query<{ verification_status: string }, [string]>(
    'SELECT verification_status FROM service_domains WHERE id = ?',
  ).get(claimB.id)!.verification_status).toBe('pending');
  // Restore fixture panel type for later tests that need a game service.
  db.query("UPDATE services SET panel_type = 'game' WHERE id IN (?, ?)").run(serviceA.id, serviceB.id);
});

/* ---------------- L7 wake link ---------------- */

test('L7: wake link mint is stable, revoke does not silently remint', () => {
  const serviceId = randomUUID();
  const env = { MICAHOST_WAKE_LINK_SECRET: 'bh3-wake-secret-0123456789abcdef' };
  const now = Date.now();
  const first = wakeLink.wakeLinkPath(serviceId, env, now, db);
  expect(first).toBeTruthy();
  expect(wakeLink.wakeLinkPath(serviceId, env, now + 1_000, db)).toBe(first);
  wakeLink.revokeWakeLinks(serviceId, now + 2_000, db);
  expect(wakeLink.wakeLinkPath(serviceId, env, now + 3_000, db)).toBeNull();
  const rotated = wakeLink.rotateWakeLink(serviceId, env, now + 4_000, db);
  expect(rotated).toBeTruthy();
  expect(rotated).not.toBe(first);
});

/* ---------------- M4 waitlist notify race ---------------- */

test('M4: concurrent notify claims one slot once', async () => {
  const soldService = db.query<{ id: string }, []>(
    "SELECT id FROM services WHERE panel_type = 'game' AND status = 'active' ORDER BY created_at LIMIT 1",
  ).get()!;
  db.query("UPDATE services SET status = 'terminated' WHERE id = ?").run(soldService.id);
  const slowNotifier = async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
    return true;
  };
  try {
    const [a, b] = await Promise.all([
      pub.notifyWaitlistIfSlotFree({ notifier: slowNotifier }),
      pub.notifyWaitlistIfSlotFree({ notifier: slowNotifier }),
    ]);
    const notifiedIds = [...a, ...b].map((e) => e.id);
    expect(new Set(notifiedIds).size).toBe(notifiedIds.length);
    expect(notifiedIds.length).toBeLessThanOrEqual(1);
    expect(pub.quotaState().usedRamGb).toBeLessThanOrEqual(pub.quotaState().quotaRamGb + 1e-9);
  } finally {
    db.query(
      "UPDATE plan_waitlist SET status = 'expired', hold_until = NULL WHERE status = 'notified'",
    ).run();
    db.query("UPDATE services SET status = 'active' WHERE id = ?").run(soldService.id);
  }
});

/* ---------------- H3 UPG memo / H2 recipe quota ---------------- */

test('H3: SePay memo with UPG- invoice number settles upgrade invoice', () => {
  const service = db.query<{ id: string; order_id: string }, [number]>(
    "SELECT id, order_id FROM services WHERE account_id = ? AND status = 'active'",
  ).get(h1Buyers[0])!;
  const invoiceId = randomUUID();
  const now = Date.now();
  db.query(`INSERT INTO invoices
    (id, order_id, account_id, number, amount, status, due_at, period_start, period_end,
     invoice_type, upgrade_target_product_id)
    VALUES (?, ?, ?, 'UPG-20261226-ABC123', 50000, 'unpaid', ?, ?, ?, 'upgrade', 'bh3-game-4g')`)
    .run(invoiceId, service.order_id, h1Buyers[0], now + 86_400_000, now, now + 30 * 86_400_000);
  const outcome = payments.processSepayWebhook({
    id: 'bh3-sepay-upg', transferType: 'in', transferAmount: 50_000,
    accountNumber: '1234567890', content: 'UPG-20261226-ABC123',
  });
  expect(outcome.ignored).toBeUndefined();
  expect(db.query<{ status: string }, [string]>(
    'SELECT status FROM invoices WHERE id = ?',
  ).get(invoiceId)!.status).toBe('paid');
});

test('H2: recipe use blocked by monthly quota, wallet untouched', async () => {
  const recipes = await import('./egg-recipes');
  const authorId = insertAccount('recipe-author@bughunt3.test', 'customer', 500_000);
  const view = recipes.publishRecipe({
    ownerAccountId: authorId,
    payload: {
      schema: 'mica-recipe/1',
      name: 'BH3 quota recipe',
      description: 'Kiểm tra quota khi dùng công thức.',
      baseEggId: 'minecraft-paper',
      runtimeVersion: '26.3',
      tags: ['bh3'],
      artifacts: [],
      configOverrides: {},
      variables: {},
    } as never,
  });
  const before = balanceOf(authorId);
  await expect(recipes.useRecipe({
    recipeId: view.recipe.id, accountId: authorId, productId: 'bh3-game-4g',
  })).rejects.toThrow(/quota/i);
  expect(balanceOf(authorId)).toBe(before);
});
