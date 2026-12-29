import { afterAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000);
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp23 (2026-12-28): acceptable use / abuse enforcement / appeal.
// Competitors publish a full AUP: WenHost (VN, crawl <1 min) publishes
// an enforcement ladder with notice windows, evidence-before-action,
// appeal within 7 days / outcome within 72 hours, data intact on
// suspension, snapshot kept 7 days after termination, and AUP
// termination excluded from its 72-hour + 7-day refunds; NovaStack
// (crawl 17 hours) promises telling the customer which term was
// violated with a chance to respond and a human-reviewed ticket
// appeal; Shockbyte's AUP (crawl 3 hours) + suspended guide (crawl
// 2 hours) say files stay intact while suspended, data can be
// requested while suspended, and abuse suspensions go through the
// abuse team by email/ticket; Phosphor (crawl 3 days) and Dyvi (VN,
// crawl 4 hours) publish immediate suspension/termination without
// refund for mining/spam/DDoS. Micahost truth: Terms §3 was two lines
// (short ban list, suspend/terminate without refund) while the code
// has 12 abuse categories, a pending/actioned/resolved report queue,
// immediate suspend, account ban, code auto-flagging (mining flag =
// human review only; egress/crash-loop = throttle/stop), resolve =
// reactivate when eligible, .micasnap export while suspended but not
// after termination, and ticket appeal (locked account: email only).
// Mismatches fixed: violation suspension was silent (no email) and
// the customer banner hid the recorded reason; both now surface it.
// No appeal SLA/form invented; no price change.
const dir = mkdtempSync(join(tmpdir(), 'micahost-comp23-'));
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
  VALUES ('comp23-plan', 'hosting', 'game', 'Comp23 Plan', '2 vCPU', '4 GB', '40 GB', 'regression', 100000, ?, 0, 0, ?)`)
  .run(JSON.stringify([location]), Date.now());
const adminId = insertAccount('admin23@test.local', 'admin');
const customerId = insertAccount('cust23@test.local', 'customer');
afterAll(() => { accounts.closeDatabase(); rmSync(dir, { recursive: true, force: true }); });

function insertService() {
  const orderId = randomUUID(); const serviceId = randomUUID(); const now = Date.now();
  db.query(`INSERT INTO orders (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, 'comp23-plan', 'Comp23 svc', 'hosting', 'game', ?, '2 vCPU', '4 GB', '40 GB', 1, 100000, 100000, 'active', ?)`)
    .run(orderId, customerId, location, now);
  db.query(`INSERT INTO services (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, created_at, expires_at)
    VALUES (?, ?, ?, 'Comp23 svc', 'hosting', 'game', ?, '2 vCPU', '4 GB', '40 GB', 'active', ?, ?)`)
    .run(serviceId, orderId, customerId, location, now, now + 30 * 86_400_000);
  return serviceId;
}
const svcRow = (id: string) => db.query<{ status: string; status_note: string | null }, [string]>(
  'SELECT status, status_note FROM services WHERE id = ?').get(id)!;

describe('competitor-refresh23 AUP/abuse/appeal truth is public and true', () => {
  test('logic behind the published model exists', () => {
    const abuse = read('server/shop/abuse.ts');
    // 12 categories back the published ban list.
    for (const cat of ['ddos', 'spam', 'phishing', 'malware', 'scanning', 'bruteforce',
      'mining', 'dmca', 'proxy_tor', 'resource_abuse', 'tos_violation', 'other']) {
      expect(abuse).toContain(`'${cat}'`);
    }
    // Pending report (record/warn) vs immediate suspend; resolve
    // reactivates only when this report suspended it, no other hold,
    // and not expired (copy: restored if eligible, no other hold).
    expect(abuse).toContain("const status: AbuseStatus = input.suspendNow ? 'actioned' : 'pending';");
    expect(abuse).toContain('otherSuspensions === 0 && svc.expires_at > now');
    // Comp23 fix: suspension emails the account with reason + appeal.
    expect(abuse).toContain('notifyAbuseSuspension');
    expect(abuse).toContain('enqueueCustomerEmailBilingual');
    // Code auto-flagging: mining = pending report for human review,
    // never an auto-ban; egress/crash-loop stop the container only.
    const codeAbuse = read('server/code-abuse.ts');
    expect(codeAbuse).toContain('No auto-ban');
    expect(codeAbuse).toContain("kind: 'mining-suspect'");
    expect(codeAbuse).toContain('actioned: false');
    const codeHosting = read('server/code-hosting.ts');
    expect(codeHosting).toContain('w.windowMinutes >= 30 && w.avg >= 85');
    expect(codeHosting).toContain('credential stuffing/brute-force');
    // .micasnap: export while active/suspended inside the window,
    // never once terminated (copy: suspended yes, terminated no).
    const snap = read('server/micasnap.ts');
    expect(snap).toContain("['active', 'suspended'].includes(ctx.status)");
    expect(snap).toContain("window.state !== 'closed'");
    // Account ban revokes sessions and blocks sign-in, so a locked
    // account cannot ticket in-app (copy: appeal by email).
    const acc = read('server/accounts.ts');
    expect(acc).toContain('export function setAccountBanStatus');
    expect(acc).toContain('revokeAuthArtifacts(db, targetAccountId)');
    // Ticket appeal path exists with a service picker field.
    expect(acc).toContain('export function createSupportTicket');
    // Customer banner now shows the recorded reason (comp23 fix) and
    // the order summary carries the AUP note + mobile tag.
    const cw = read('src/components/CustomerWorkspace.astro');
    expect(cw).toContain('data-service-status-note');
    expect(cw).toContain('data-order-abuse-note');
    expect(cw).toContain('data-mobile-abuse-tag');
  });

  test('violation suspension records reason, emails customer; resolve restores', async () => {
    const serviceId = insertService();
    const report = shop.createAbuseReport({
      serviceId, category: 'mining', severity: 'high',
      summary: 'comp23 mining evidence', suspendNow: true,
      adminId, adminEmail: 'admin23@test.local',
    });
    expect(svcRow(serviceId).status).toBe('suspended');
    expect(svcRow(serviceId).status_note).toContain('MINING');
    expect(svcRow(serviceId).status_note).toContain('comp23 mining evidence');
    // Email notice queued/flushed for the customer (pending outbox or
    // delivery log, depending on SMTP config in this throwaway DB).
    await new Promise((r) => setTimeout(r, 600));
    const subject = 'tạm ngưng vì vi phạm quy định sử dụng';
    const pending = db.query<{ n: number }, [string]>(
      'SELECT COUNT(*) AS n FROM pending_customer_emails WHERE vi_subject LIKE ?',
    ).get(`%${subject}%`)?.n ?? 0;
    let logged = 0;
    try {
      logged = db.query<{ n: number }, [string]>(
        'SELECT COUNT(*) AS n FROM email_logs WHERE subject LIKE ?',
      ).get(`%${subject}%`)?.n ?? 0;
    } catch { /* log table shape differs; pending check covers it */ }
    expect(pending + logged).toBeGreaterThan(0);
    // Appeal accepted / cause fixed: resolve reactivates (not expired,
    // no other hold) exactly as published.
    shop.actOnAbuseReport({
      id: report.id, action: 'resolve', note: 'comp23 appeal accepted',
      adminId, adminEmail: 'admin23@test.local',
    });
    expect(svcRow(serviceId).status).toBe('active');
    // A pending-only report records without suspending (warning step).
    const service2 = insertService();
    shop.createAbuseReport({
      serviceId: service2, category: 'spam', severity: 'low',
      summary: 'comp23 first warning', suspendNow: false,
      adminId, adminEmail: 'admin23@test.local',
    });
    expect(svcRow(service2).status).toBe('active');
  });

  test('copy VI/EN publishes the model without inventing an appeal SLA', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('q14:');
    expect(vi).toContain('không tự khóa tài khoản');
    expect(vi).toContain('chưa có form kháng cáo riêng hay cam kết thời gian trả lời riêng');
    expect(vi).toContain('kể cả cửa sổ hoàn 72 giờ của đơn đầu');
    expect(en).toContain('q14:');
    expect(en).toContain('does not lock the account by itself');
    expect(en).toContain('no separate appeal form or promised appeal response time');
    const legalVi = read('src/lib/locales/legal-vi.ts');
    const legalEn = read('src/lib/locales/legal-en.ts');
    expect(legalVi).toContain('Xử lý vi phạm và kháng cáo');
    expect(legalVi).toContain('dò mật khẩu (brute-force/credential stuffing)');
    expect(legalVi).toContain('kể cả tạm ngưng vì vi phạm) vẫn xuất file .micasnap được');
    expect(legalVi).toContain('trường hợp vi phạm không được hoàn kể cả trong cửa sổ 72 giờ');
    expect(legalEn).toContain('Enforcement and appeals');
    expect(legalEn).toContain('including one suspended for a violation) can still export');
    expect(legalEn).toContain('violation cases are not refunded even inside the 72-hour');
    const surfVi = read('src/lib/locales/surfaces-vi.ts');
    const surfEn = read('src/lib/locales/surfaces-en.ts');
    expect(surfVi).toContain('abuseShort:');
    expect(surfVi).toContain('abuseStickyTag:');
    expect(surfEn).toContain('abuseShort:');
    expect(surfEn).toContain('abuseStickyTag:');
    expect((read('src/pages/index.astro') + read('src/components/FaqSection.astro'))).toContain('m.landing.faq.q14');
  });
});
