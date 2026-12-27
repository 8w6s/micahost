import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * Bughunt39: adversarial ux12 renewal/upgrade surfaces.
 * Ux12 priced renewal and blocked session/pay-by-play/free/licensing,
 * but an unprovisioned VPS still got a priced quick-renew the core
 * refuses, dead #nang-cap/#gia-han anchors, an overview "renew now"
 * for blocked services, no truth about an already-open renewal or
 * upgrade invoice (different-term dead end / silent cancel), blocked
 * services lost the cancel-open-invoice path, and listCustomerServices
 * went N+1 per service.
 */
const dir = mkdtempSync(join(tmpdir(), 'micahost-hunt39-'));
process.env.MICAHOST_DB = join(dir, 'hunt39.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
let db = accounts.database();
const DAY = 86_400_000;
const now = Date.now();
const location = shop.listLocations()[0];
let customerId = 0;

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

function insertAccount(email: string) {
  return Number(db.query(
    'INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, ?, ?, ?)',
  ).run(email, 'test', 'customer', 5_000_000).lastInsertRowid);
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
  status?: string; expiresAt?: number; ip?: string | null; termMonths?: number;
} = {}) {
  const oid = randomUUID(); const sid = randomUUID();
  const acct = opts.accountId ?? customerId;
  const panel = opts.panel ?? 'game';
  const price = opts.price ?? 50_000;
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type,
      location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, ?, 'hosting', ?, ?, '2 vCPU', '4 GB', '40 GB', ?, ?, ?, 'active', ?)`)
    .run(oid, acct, opts.productId ?? 'h39-mc-4', opts.productId ?? 'h39-mc-4', panel,
      location, opts.termMonths ?? 12, price, price, now - 10 * DAY);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type,
      location, cpu, ram, disk, status, created_at, expires_at, ip_address)
    VALUES (?, ?, ?, ?, 'hosting', ?, ?, '2 vCPU', '4 GB', '40 GB', ?, ?, ?, ?)`)
    .run(sid, oid, acct, opts.productId ?? 'h39-mc-4', panel, location,
      opts.status ?? 'active', now - 10 * DAY, opts.expiresAt ?? now + 20 * DAY,
      opts.ip === undefined ? '127.0.0.1' : opts.ip);
  return { oid, sid };
}

function openInvoice(oid: string, acct: number, opts: {
  type?: string; amount?: number; termMonths?: number; target?: string;
  targetName?: string; pending?: boolean; partial?: number;
} = {}) {
  const id = randomUUID();
  const number = `MICA-H39-${randomUUID().slice(0, 6).toUpperCase()}`;
  db.query(`INSERT INTO invoices (id, order_id, account_id, number, amount, status,
      invoice_type, term_months, due_at, period_start, period_end,
      upgrade_target_product_id, upgrade_target_product_name)
    VALUES (?, ?, ?, ?, ?, 'unpaid', ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, oid, acct, number, opts.amount ?? 50_000, opts.type ?? 'service',
      opts.termMonths ?? 1, now + DAY, now, now + 30 * DAY,
      opts.target ?? null, opts.targetName ?? null);
  if (opts.pending) {
    db.query(`INSERT INTO payments (id, invoice_id, account_id, reference, status, created_at)
      VALUES (?, ?, ?, ?, 'pending', ?)`)
      .run(randomUUID(), id, acct, `REF-${randomUUID().slice(0, 6)}`, now);
  }
  if (opts.partial) {
    // gateway ledger partial, same source invoiceRemainingAmount reads
    try {
      db.query(`INSERT INTO gateway_payment_ledger
        (id, invoice_id, provider, provider_ref, amount_vnd, disposition, created_at)
        VALUES (?, ?, 'sepay', ?, ?, 'partial', ?)`)
        .run(randomUUID(), id, `GW-${randomUUID().slice(0, 8)}`, opts.partial, now);
    } catch { /* ledger shape differs; remaining assertion is guarded below */ }
  }
  return { id, number };
}

const listed = (acct: number, sid: string) =>
  shop.listCustomerServices(acct).find((s) => s.id === sid)!;

beforeAll(() => {
  accounts.closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'hunt39b.sqlite');
  db = accounts.database();
  shop.seedCatalog();
  shop.savePaymentSettings({
    bank_name: 'Test Bank', bank_bin: '', account_number: '1234567890',
    account_name: 'Test', note: '',
  });
  customerId = insertAccount('khach@hunt39.test');
  product('h39-mc-4', 'game', 50_000, { eggId: 'minecraft-paper' });
  product('h39-vps-2', 'vps', 80_000, {});
  product('h39-web-1', 'web', 30_000, { dockerImage: 'web:1' });
});
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

test('H1: unprovisioned VPS is renewal-blocked provisioning, like the core refuses', () => {
  const active = service({ panel: 'vps', productId: 'h39-vps-2', price: 80_000, ip: null });
  expect(listed(customerId, active.sid).renewal_blocked).toBe('provisioning');
  expect(() => shop.createManualRenewalInvoice(active.sid, customerId, 1)).toThrow();
  const suspended = service({
    panel: 'vps', productId: 'h39-vps-2', price: 80_000, ip: null, status: 'suspended',
  });
  expect(listed(customerId, suspended.sid).renewal_blocked).toBe('provisioning');
  const ready = service({ panel: 'vps', productId: 'h39-vps-2', price: 80_000 });
  expect(listed(customerId, ready.sid).renewal_blocked).toBeNull();
});

test('H2: open renewal invoice is surfaced with term/amount/pending, not a blind create', () => {
  const acct = insertAccount('open-renew@hunt39.test');
  const { oid, sid } = service({ accountId: acct, termMonths: 12 });
  const inv = openInvoice(oid, acct, { amount: 47_500, termMonths: 1 });
  const row = listed(acct, sid) as any;
  expect(row.open_renewal_invoice?.id).toBe(inv.id);
  expect(row.open_renewal_invoice?.number).toBe(inv.number);
  expect(row.open_renewal_invoice?.amount).toBe(47_500);
  expect(row.open_renewal_invoice?.term_months).toBe(1);
  expect(row.open_renewal_invoice?.payment_pending).toBe(0);
  // the dead end ux12 left: quick-renew at the 12-month price only errors
  expect(() => shop.createManualRenewalInvoice(sid, acct, 12)).toThrow(/different term/);

  const pendingSvc = service({ accountId: acct });
  openInvoice(pendingSvc.oid, acct, { amount: 50_000, termMonths: 12, pending: true });
  expect((listed(acct, pendingSvc.sid) as any).open_renewal_invoice?.payment_pending).toBe(1);

  const clean = service({ accountId: acct });
  expect((listed(acct, clean.sid) as any).open_renewal_invoice ?? null).toBeNull();
});

test('H3: open upgrade invoice is surfaced so choosing another target is not a silent cancel', () => {
  const acct = insertAccount('open-upgrade@hunt39.test');
  const { oid, sid } = service({ accountId: acct });
  const inv = openInvoice(oid, acct, {
    type: 'upgrade', amount: 33_000, target: 'h39-mc-8', targetName: 'Minecraft 8GB',
  });
  const row = listed(acct, sid) as any;
  expect(row.open_upgrade_invoice?.id).toBe(inv.id);
  expect(row.open_upgrade_invoice?.amount).toBe(33_000);
  expect(row.open_upgrade_invoice?.target_product_id).toBe('h39-mc-8');
  expect(row.open_upgrade_invoice?.target_name).toBe('Minecraft 8GB');
  // an upgrade invoice must not masquerade as the open renewal invoice
  expect(row.open_renewal_invoice ?? null).toBeNull();
});

test('H4: surfaces tell the truth (anchors, overview, blocked cancel, open invoices)', () => {
  const customer = read('src/components/CustomerWorkspace.astro');
  const hosting = read('src/components/HostingPanel.astro');
  // overview next-action must not say "renew now" for blocked services
  expect(customer).toContain('nearestRenewableExpiry');
  expect(customer).toContain('.filter((item) => !item.renewal_blocked)');
  // quick-renew is replaced by the open invoice, never a second priced create
  expect(customer).toContain('open_renewal_invoice');
  expect(hosting).toContain('open_renewal_invoice');
  expect(customer).toContain('open_upgrade_invoice');
  expect(hosting).toContain('open_upgrade_invoice');
  // provisioning is a first-class blocked reason on both detail surfaces
  expect(customer).toContain('renewBlockedProvisioning');
  expect(hosting).toContain('renewBlockedProvisioning');
  // ux12 renamed the web upgrade card to #nang-cap; the settings link followed
  expect(hosting).not.toContain('#upgrade`');
  expect(hosting).toContain('#nang-cap');
  // #nang-cap exists even when there is no eligible target (row-menu anchor)
  expect(customer).toContain('noUpgradeOptions');
  expect(hosting).toContain('noUpgradeOptions');
});

test('H5: listCustomerServices stays batched, not per-service queries', () => {
  const shopSrc = read('server/shop.ts');
  const body = shopSrc.slice(
    shopSrc.indexOf('export function listCustomerServices'),
    shopSrc.indexOf('const SERVICE_ID_RE'),
  );
  expect(body).not.toContain('nonMonthlyBillingReason(db, service.id');
});

test('H6: a session-share invoice is not a renewal invoice anywhere', () => {
  const acct = insertAccount('session-share@hunt39.test');
  const { oid, sid } = service({ accountId: acct, termMonths: 12 });
  const share = openInvoice(oid, acct, { type: 'session_share', amount: 20_000, termMonths: 1 });
  // not surfaced as the open renewal invoice
  expect((listed(acct, sid) as any).open_renewal_invoice ?? null).toBeNull();
  // manual renewal is not dead-ended by the share invoice's term
  const renewal = shop.createManualRenewalInvoice(sid, acct, 12);
  expect(renewal.created).toBe(true);
  expect(renewal.id).not.toBe(share.id);
  // turning auto-renew off cancels the renewal invoice, never the share
  shop.setServiceAutoRenewal(sid, acct, false);
  const statusOf = (id: string) => db.query<{ status: string }, [string]>(
    'SELECT status FROM invoices WHERE id = ?').get(id)!.status;
  expect(statusOf(renewal.id)).toBe('cancelled');
  expect(statusOf(share.id)).toBe('unpaid');
});
