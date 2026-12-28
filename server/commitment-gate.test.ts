import { afterAll, beforeAll, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const dir = mkdtempSync(join(tmpdir(), 'micahost-hardgate-'));
process.env.MICAHOST_DB = join(dir, 'gate.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const pub = await import('./publish');
let db = accounts.database();
let customerId = 0;

function insertInvoice(amount: number, status: string, type: string, refunded = false) {
  const orderId = randomUUID();
  const now = Date.now();
  db.query(`INSERT INTO orders
    (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk,
     term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'gate-hard-plan', 'Gate plan', 'hosting', 'game', 'Singapore, SG',
     '2 vCPU', '4 GB', '40 GB', 1, ?, ?, 'active', ?)`)
    .run(orderId, customerId, amount, amount, now);
  db.query(`INSERT INTO invoices
    (id, order_id, account_id, number, amount, status, invoice_type, due_at, paid_at,
     period_start, period_end, refunded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(randomUUID(), orderId, customerId, `HG-${randomUUID().slice(0, 8)}`, amount,
      status, type, now, status === 'paid' ? now : null, now, now + 30 * 86_400_000,
      refunded ? now : null);
}

beforeAll(() => {
  accounts.closeDatabase();
  process.env.MICAHOST_DB = join(dir, 'gate2.sqlite');
  db = accounts.database();
  shop.seedCatalog();
  pub.ensurePublishSchema(db);
  customerId = Number(db.query(
    "INSERT INTO accounts (email, password_hash, role, balance) VALUES ('khach@hardgate.test', 'test', 'customer', 500000)",
  ).run().lastInsertRowid);
  db.query(`INSERT INTO catalog_products
    (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations,
     enabled, is_template, provision_config, updated_at)
    VALUES ('gate-hard-plan', 'hosting', 'game', 'Gate plan', '2 vCPU', '4 GB', '40 GB',
     'Gate test', 95000, '[]', 1, 0, '{}', ?)`)
    .run(Date.now());
}, 60_000);

afterAll(() => {
  accounts.closeDatabase();
  rmSync(dir, { recursive: true, force: true });
});

test('hard gate math: first-month cash includes setup, tax only when configured', () => {
  const cfg = pub.mergeCommitmentGateConfig(null);
  const gate = pub.computeHardGate(cfg, 0, 0, 0);
  // (US$72 rent + US$72 setup) × 26,500 — not the amortized 2.07M/month.
  expect(gate.firstMonthCashVnd).toBe(3_816_000);
  expect(gate.taxIncluded).toBe(false);
  expect(gate.thresholdVnd).toBe(3_816_000); // proposed 100%, pending owner approval
  expect(gate.moneyGateReached).toBe(false);
  expect(gate.shortfallVnd).toBe(3_816_000);

  const taxed = pub.computeHardGate(
    pub.mergeCommitmentGateConfig({ taxPercent: 9 }), 4_200_000, 3, 0);
  expect(taxed.taxIncluded).toBe(true);
  expect(taxed.firstMonthCashVnd).toBe(Math.round(3_816_000 * 1.09));
  expect(taxed.moneyGateReached).toBe(true);
  expect(taxed.percentOfFirstMonth).toBeGreaterThan(100);
});

test('hard gate slots: first-wave cap derives from physical node RAM', () => {
  const gate = pub.computeHardGate(pub.mergeCommitmentGateConfig(null), 0, 0, 0);
  expect(gate.sellableRamGb).toBe(28); // 32 physical − 4 host reserve
  expect(gate.firstWaveMonthlyRamCapGb).toBe(8.4); // 30% quota
  expect(gate.firstWaveMonthlySlots4Gb).toBe(2);
  expect(gate.physicalSlots4Gb).toBe(7);

  const bigger = pub.computeHardGate(
    pub.mergeCommitmentGateConfig({ nodeRamGb: 64 }), 0, 0, 0);
  expect(bigger.sellableRamGb).toBe(60);
  expect(bigger.firstWaveMonthlySlots4Gb).toBe(4); // floor(18 / 4)
});

test('hard gate collected: only paid service invoices count — not topup, unpaid, refunded, waitlist or interest', () => {
  insertInvoice(95_000, 'paid', 'service');
  insertInvoice(8_000, 'paid', 'session');
  insertInvoice(1_000_000, 'paid', 'topup'); // wallet top-up: would double-count later
  insertInvoice(500_000, 'unpaid', 'service');
  insertInvoice(200_000, 'paid', 'service', true); // refunded
  // Unpaid demand: waitlist + interest must stay reference-only.
  const now = Date.now();
  db.query(`INSERT INTO plan_waitlist
    (id, account_id, product_id, product_name, ram_gb, status, created_at, updated_at)
    VALUES (?, ?, 'gate-hard-plan', 'Gate plan', 4, 'waiting', ?, ?)`)
    .run(randomUUID(), customerId, now, now);

  const gate = pub.precommitGateState();
  expect(gate.hardGate.collectedVnd).toBe(103_000);
  expect(gate.hardGate.collectedInvoiceCount).toBe(2);
  expect(gate.hardGate.walletBalanceVnd).toBe(500_000); // reference only
  expect(gate.hardGate.percentOfFirstMonth).toBeCloseTo((103_000 / 3_816_000) * 100, 2);
  expect(gate.hardGate.shortfallVnd).toBe(3_816_000 - 103_000);
  expect(gate.hardGate.moneyGateReached).toBe(false);
  // Legacy demand readout still sees the unpaid waitlist separately.
  expect(gate.waitlistMonthlyVnd).toBe(95_000);
});
