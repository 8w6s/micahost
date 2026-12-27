import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Bughunt56 (2026-12-28): adversarial audit of abuse/suspend/appeal
// surfaces after comp23 published the AUP model. Mismatches fixed:
// (1) account lock was silent + sign-in failure is generic
// (anti-enumeration), so the published "appeal by support email" path
// was unreachable — ban/unban now email the account with reason +
// appeal path; (2) manual admin suspend/terminate email had no appeal
// guidance, unlike the abuse-queue email; (3) act-on suspend banner
// reason lacked the violation group the create path stamps;
// (4) resolve after the term expired during an abuse hold stranded
// the violation note — renewal extended expiry without reactivating;
// (5) resolve/reopen sent no outcome email; (6) suspended game/code
// had no panel link from the customer workspace, so the published
// .micasnap-export-while-suspended was unreachable in the UI;
// (7) renewal form on an abuse-suspended service implied payment
// restores it. No new commitments, no price change.
const dir = mkdtempSync(join(tmpdir(), 'micahost-hunt56-'));
process.env.MICAHOST_DB = join(dir, 'test.sqlite');
const accounts = await import('./accounts');
const shop = await import('./shop');
const db = accounts.database();
shop.seedCatalog();
const location = shop.listLocations()[0];
const insertAccount = (email: string, role: string) => Number(db.query(
  'INSERT INTO accounts (email, password_hash, role, balance) VALUES (?, ?, ?, 0)',
).run(email, 'test', role).lastInsertRowid);
db.query(`INSERT OR IGNORE INTO catalog_products (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
  VALUES ('hunt56-plan', 'hosting', 'game', 'Hunt56 Plan', '2 vCPU', '4 GB', '40 GB', 'regression', 100000, ?, 0, 0, ?)`)
  .run(JSON.stringify([location]), Date.now());
const adminId = insertAccount('admin56@test.local', 'admin');
const customerId = insertAccount('cust56@test.local', 'customer');
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

function insertService(expiresInMs = 30 * 86_400_000) {
  const orderId = randomUUID(); const serviceId = randomUUID(); const now = Date.now();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'hunt56-plan', 'Hunt56 svc', 'hosting', 'game', ?, '2 vCPU', '4 GB', '40 GB', 1, 100000, 100000, 'active', ?)`)
    .run(orderId, customerId, location, now);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at)
    VALUES (?, ?, ?, 'Hunt56 svc', 'hosting', 'game', ?, '2 vCPU', '4 GB', '40 GB', 'active', ?, ?)`)
    .run(serviceId, orderId, customerId, location, now, now + expiresInMs);
  return serviceId;
}
const svcRow = (id: string) => db.query<{ status: string; status_note: string | null }, [string]>(
  'SELECT status, status_note FROM services WHERE id = ?').get(id)!;
const emailCount = async (fragment: string) => {
  await new Promise((r) => setTimeout(r, 600));
  const pending = db.query<{ n: number }, [string]>(
    'SELECT COUNT(*) AS n FROM pending_customer_emails WHERE vi_subject LIKE ?',
  ).get(`%${fragment}%`)?.n ?? 0;
  let logged = 0;
  try {
    logged = db.query<{ n: number }, [string]>(
      'SELECT COUNT(*) AS n FROM email_logs WHERE subject LIKE ?',
    ).get(`%${fragment}%`)?.n ?? 0;
  } catch { /* pending check covers it */ }
  return pending + logged;
};

describe('bughunt56 abuse/suspend/appeal enforcement truth', () => {
  test('act-on suspend stamps the violation group on the customer reason', () => {
    const serviceId = insertService();
    const report = shop.createAbuseReport({
      serviceId, category: 'phishing', severity: 'high',
      summary: 'hunt56 phishing page hosted', suspendNow: false,
      adminId, adminEmail: 'admin56@test.local',
    });
    expect(svcRow(serviceId).status).toBe('active');
    shop.actOnAbuseReport({
      id: report.id, action: 'suspend', note: 'hunt56 confirmed phishing',
      adminId, adminEmail: 'admin56@test.local',
    });
    expect(svcRow(serviceId).status).toBe('suspended');
    expect(svcRow(serviceId).status_note).toContain('Vi phạm (PHISHING)');
    expect(svcRow(serviceId).status_note).toContain('hunt56 confirmed phishing');
  });

  test('resolve emails the outcome and reopens when eligible', async () => {
    const serviceId = insertService();
    const report = shop.createAbuseReport({
      serviceId, category: 'mining', severity: 'high',
      summary: 'hunt56 mining suspect', suspendNow: true,
      adminId, adminEmail: 'admin56@test.local',
    });
    shop.actOnAbuseReport({
      id: report.id, action: 'resolve', note: 'hunt56 appeal accepted, legit workload',
      adminId, adminEmail: 'admin56@test.local',
    });
    expect(svcRow(serviceId).status).toBe('active');
    expect(await emailCount('đã được mở lại')).toBeGreaterThan(0);
  });

  test('term expiring during an abuse hold hands back to the expiry timeline', async () => {
    const serviceId = insertService();
    const report = shop.createAbuseReport({
      serviceId, category: 'spam', severity: 'medium',
      summary: 'hunt56 spam run', suspendNow: true,
      adminId, adminEmail: 'admin56@test.local',
    });
    // Term runs out while the abuse hold is in place.
    db.query('UPDATE services SET expires_at = ? WHERE id = ?')
      .run(Date.now() - 86_400_000, serviceId);
    shop.actOnAbuseReport({
      id: report.id, action: 'resolve', note: 'hunt56 cause fixed',
      adminId, adminEmail: 'admin56@test.local',
    });
    // Still suspended (expired), but the hold is now the expiry one,
    // so a renewal payment reactivates instead of paying into a
    // suspension nothing can lift.
    expect(svcRow(serviceId).status).toBe('suspended');
    expect(svcRow(serviceId).status_note).toBe(shop.EXPIRY_SUSPENSION_NOTE);
    expect(await emailCount('Báo cáo vi phạm đã được giải quyết')).toBeGreaterThan(0);
  });

  test('lock/unlock and manual suspend/terminate notices carry the appeal path', () => {
    const admin = read('src/pages/admin/[...section].astro');
    expect(admin).toContain('Tài khoản Micahost của bạn đã bị khóa');
    expect(admin).toContain('không đăng nhập hay tạo ticket được');
    expect(admin).toContain('resolveSupportEmail(process.env.MICAHOST_SUPPORT_EMAIL)');
    expect(admin).toContain('Tài khoản Micahost của bạn đã được mở khóa');
    // Manual status email: appeal guidance + terminated data/refund truth.
    expect(admin).toContain('không còn cửa sổ xuất file .micasnap');
    expect(admin).toContain('kể cả cửa sổ hoàn 72 giờ của đơn đầu');
    expect(admin).toContain('open a support ticket, pick this service, and explain');
  });

  test('suspended game/code keeps a panel link and renewal warns it does not reopen', () => {
    const cw = read('src/components/CustomerWorkspace.astro');
    expect(cw).toContain("service.status === 'suspended' && ['game', 'code'].includes(service.panel_type)");
    expect(cw).toContain('data-renewal-hold-note');
    expect(cw).toContain('c.services.suspendedRenewHoldNote');
    const vi = read('src/lib/locales/customer-vi.ts');
    const en = read('src/lib/locales/customer-en.ts');
    expect(vi).toContain('suspendedRenewHoldNote:');
    expect(vi).toContain('không tự mở lại dịch vụ');
    expect(en).toContain('suspendedRenewHoldNote:');
    expect(en).toContain('does not reopen the service by itself');
  });
});
