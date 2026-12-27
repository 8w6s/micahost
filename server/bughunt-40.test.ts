import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * Bughunt40: adversarial comp13 renewal/expiry timeline vs logic.
 * Comp13 published: invoice 7d ahead + email, early renewal stacks,
 * never auto-charge, 24h grace then suspend, 7d renew/export
 * .micasnap, then terminate. Attacked against the billing core:
 * an admin/abuse suspension was silently lifted by paying a renewal
 * after expiry (restored ignored the suspension reason, and
 * setServiceStatus never stamped it), the payable renewal invoice
 * was stale-cancelled at expiry+3 inside the published 7-day
 * restore window (manual early invoices died 24h+3d after creation),
 * the FAQ/suspend email promised the game/code .micasnap window to
 * web/VPS and a blanket never-auto-charge that pay-by-play wallet
 * metering contradicts, and a suspend grace longer than the window
 * closed export while still active then suspended+terminated in
 * one tick.
 */
const dir = mkdtempSync(join(tmpdir(), 'micahost-hunt40-'));
process.env.MICAHOST_DB = join(dir, 'hunt40.sqlite');
delete process.env.MICAHOST_SNAP_WINDOW_DAYS;
delete process.env.MICAHOST_SNAP_WINDOW_DELETE;
const accounts = await import('./accounts');
const shop = await import('./shop');
const snap = await import('./micasnap');
let db = accounts.database();
const DAY = 86_400_000;
const now = Date.now();
const location = shop.listLocations()[0];
let customerId = 0;
let adminId = 0;
const EXPIRY_NOTE = 'Tự động tạm ngưng do quá hạn gia hạn';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

function insertAccount(email: string, role = 'customer') {
  return Number(db.query(
    'INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, ?, ?, ?)',
  ).run(email, 'test', role, 5_000_000).lastInsertRowid);
}

function product(id: string, panel: string, price: number, cfg: unknown = {}) {
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations,
     enabled, is_template, provision_config, updated_at)
    VALUES (?, 'hosting', ?, ?, '2 vCPU', '4 GB', '40 GB', '-', ?, ?, 1, 0, ?, ?)
    ON CONFLICT(id) DO UPDATE SET panel_type=excluded.panel_type,
      monthly_price=excluded.monthly_price, provision_config=excluded.provision_config,
      enabled=1`)
    .run(id, panel, id, price, JSON.stringify([location]), JSON.stringify(cfg), now);
}

function service(opts: {
  accountId?: number; productId?: string; panel?: string; price?: number;
  status?: string; statusNote?: string | null; expiresAt?: number;
} = {}) {
  const oid = randomUUID(); const sid = randomUUID();
  const acct = opts.accountId ?? customerId;
  const panel = opts.panel ?? 'code';
  const price = opts.price ?? 19_000;
  const pid = opts.productId ?? 'h40-code-1';
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type,
      location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, ?, 'hosting', ?, ?, '2 vCPU', '4 GB', '40 GB', 1, ?, ?, 'active', ?)`)
    .run(oid, acct, pid, pid, panel, location, price, price, now - 40 * DAY);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type,
      location, cpu, ram, disk, status, status_note, created_at, expires_at, ip_address)
    VALUES (?, ?, ?, ?, 'hosting', ?, ?, '2 vCPU', '4 GB', '40 GB', ?, ?, ?, ?, '127.0.0.1')`)
    .run(sid, oid, acct, pid, panel, location, opts.status ?? 'active',
      opts.statusNote ?? null, now - 40 * DAY, opts.expiresAt ?? now + 20 * DAY);
  return { oid, sid };
}

const svcRow = (sid: string) => db.query<{
  status: string; status_note: string | null; expires_at: number;
}, [string]>('SELECT status, status_note, expires_at FROM services WHERE id = ?').get(sid)!;

beforeAll(() => {
  accounts.closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'hunt40b.sqlite');
  db = accounts.database();
  shop.seedCatalog();
  shop.savePaymentSettings({
    bank_name: 'Test Bank', bank_bin: '', account_number: '1234567890',
    account_name: 'Test', note: '',
  });
  customerId = insertAccount('khach@hunt40.test');
  adminId = insertAccount('admin@hunt40.test', 'admin');
  product('h40-code-1', 'code', 19_000, { codeEggId: 'node' });
  product('h40-mc-4', 'game', 50_000, { eggId: 'minecraft-paper' });
  product('h40-web-1', 'web', 30_000, { dockerImage: 'web:1' });
});
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

test('H1: paying a renewal after expiry does not lift an admin/abuse suspension', () => {
  // Admin suspends in-term; term then expires; renewal payment must
  // extend the paid term but keep the suspension (legal: renewal
  // restores a non-payment suspension, violations are excluded).
  const acct = insertAccount('admin-susp@hunt40.test');
  const a = service({ accountId: acct, expiresAt: now + 5 * DAY });
  shop.setServiceStatus(a.sid, 'suspended', adminId, 'Vi phạm điều khoản sử dụng');
  expect(svcRow(a.sid).status_note).toContain('Vi phạm');
  db.query('UPDATE services SET expires_at = ? WHERE id = ?').run(now - DAY, a.sid);
  const invA = shop.createManualRenewalInvoice(a.sid, acct, 1);
  shop.payInvoiceWithBalance(invA.id, acct);
  expect(svcRow(a.sid).status).toBe('suspended');
  expect(svcRow(a.sid).expires_at).toBeGreaterThan(now);

  // Abuse action on an already expiry-suspended service converts the
  // hold: renewal no longer restores it.
  const acct2 = insertAccount('abuse-susp@hunt40.test');
  const b = service({
    accountId: acct2, status: 'suspended', statusNote: EXPIRY_NOTE,
    expiresAt: now - 2 * DAY,
  });
  shop.createAbuseReport({
    serviceId: b.sid, category: 'spam', severity: 'high',
    summary: 'hunt40 abuse after expiry suspension', suspendNow: true,
    adminId, adminEmail: 'admin@hunt40.test',
  });
  expect(svcRow(b.sid).status_note).not.toBe(EXPIRY_NOTE);
  const invB = shop.createManualRenewalInvoice(b.sid, acct2, 1);
  shop.payInvoiceWithBalance(invB.id, acct2);
  expect(svcRow(b.sid).status).toBe('suspended');
  expect(svcRow(b.sid).expires_at).toBeGreaterThan(now);

  // Positive control: a plain expiry suspension still restores.
  const acct3 = insertAccount('expiry-susp@hunt40.test');
  const c = service({
    accountId: acct3, status: 'suspended', statusNote: EXPIRY_NOTE,
    expiresAt: now - 2 * DAY,
  });
  const invC = shop.createManualRenewalInvoice(c.sid, acct3, 1);
  shop.payInvoiceWithBalance(invC.id, acct3);
  expect(svcRow(c.sid).status).toBe('active');
  expect(svcRow(c.sid).expires_at).toBeGreaterThan(now);
});

test('H2: renewal invoice stays payable through the 7-day restore window', () => {
  // Auto invoice due at expiry was stale-cancelled at expiry+3d
  // (default), inside the published window: paying its QR then only
  // wallet-credits instead of restoring.
  const acct = insertAccount('stale@hunt40.test');
  const game = service({
    accountId: acct, panel: 'game', productId: 'h40-mc-4', price: 50_000,
    status: 'suspended', statusNote: EXPIRY_NOTE, expiresAt: now - 4 * DAY,
  });
  const invId = randomUUID();
  db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status,
      invoice_type, term_months, due_at, period_start, period_end)
    VALUES (?, ?, ?, ?, 50000, 'unpaid', 'service', 1, ?, ?, ?)`)
    .run(invId, game.oid, acct, `MICA-H40-${randomUUID().slice(0, 6).toUpperCase()}`,
      now - 4 * DAY, now - 4 * DAY, now + 26 * DAY);
  shop.cancelStaleInvoices(now, 3);
  expect(db.query<{ status: string }, [string]>(
    'SELECT status FROM invoices WHERE id = ?').get(invId)!.status).toBe('unpaid');

  // A manual early-renewal invoice is due at expiry like the auto
  // one, not 24h after creation (stale-cancel killed it weeks early).
  const early = service({ accountId: acct, expiresAt: now + 20 * DAY });
  const manual = shop.createManualRenewalInvoice(early.sid, acct, 1);
  const due = db.query<{ due_at: number }, [string]>(
    'SELECT due_at FROM invoices WHERE id = ?').get(manual.id)!.due_at;
  expect(due).toBe(now + 20 * DAY);
});

test('H3: published timeline scope matches logic (web/VPS, pay-by-play, snap support)', () => {
  const vi = read('src/lib/locales/vi.ts');
  const en = read('src/lib/locales/en.ts');
  // FAQ is about monthly plans; pay-by-play wallet metering is the
  // stated exception to never-auto-charge, and web/VPS get no
  // .micasnap 7-day termination.
  expect(vi).toContain('gói tháng');
  expect(vi).toContain('trừ ví theo giờ chơi');
  expect(vi).toContain('Web/VPS');
  expect(en).toContain('monthly plan');
  expect(en).toContain('deducted from the wallet by play hour');
  expect(en).toContain('Web/VPS');
  const legalVi = read('src/lib/locales/legal-vi.ts');
  const legalEn = read('src/lib/locales/legal-en.ts');
  // The 7-day window is a default (env-configurable) and export needs
  // a panel/node that supports .micasnap.
  expect(legalVi).toContain('mặc định 7 ngày kể từ ngày hết hạn');
  expect(legalVi).toContain('hỗ trợ .micasnap');
  expect(legalVi).toContain('Web/VPS');
  expect(legalEn).toContain('7 days from the expiry date by default');
  expect(legalEn).toContain('supports .micasnap');
  expect(legalEn).toContain('Web/VPS');
  // Suspend email must not promise .micasnap/termination to web/VPS.
  const shopSrc = read('server/shop.ts');
  const suspendBody = shopSrc.slice(
    shopSrc.indexOf('function suspendExpiredChunk'),
    shopSrc.indexOf('function failStaleProvisioningChunk'),
  );
  expect(suspendBody).toContain('panel_type');
});

test('H4: long suspend grace does not close export while active or terminate on suspend', () => {
  // Grace 30d: at expiry+10d the service is still active, so export
  // must not already be closed.
  const active = service({
    panel: 'game', productId: 'h40-mc-4', price: 50_000,
    status: 'active', expiresAt: now - 10 * DAY,
  });
  expect(snap.getSnapshotStatus(active.sid, now)!.window.state).not.toBe('closed');

  // Suspended yesterday after a 30-day grace (expiry 30d ago): the
  // window runs from that suspension, not already-expired expiry+7.
  const late = service({
    panel: 'game', productId: 'h40-mc-4', price: 50_000,
    status: 'suspended', statusNote: EXPIRY_NOTE, expiresAt: now - 30 * DAY,
  });
  db.query(`INSERT INTO service_events
      (service_id, actor_account_id, event_type, from_status, to_status, note, created_at)
    VALUES (?, NULL, 'status', 'active', 'suspended', ?, ?)`)
    .run(late.sid, `h40-mc-4: ${EXPIRY_NOTE}`, now - DAY);
  const status = snap.getSnapshotStatus(late.sid, now)!;
  expect(status.window.state).toBe('download');
  expect(status.window.deadline).toBeGreaterThan(now);
  shop.terminateExpiredDownloadWindowServices(now);
  expect(svcRow(late.sid).status).toBe('suspended');
});
