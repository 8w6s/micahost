import { describe, expect, setDefaultTimeout, test } from 'bun:test';
setDefaultTimeout(30_000); // docs/testing.md: 5s default flakes under CPU load
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (rel: string) => readFileSync(join(import.meta.dir, '..', rel), 'utf8');

// Comp26 (2026-12-28): data retention, deletion and export (privacy
// lifecycle). Competitors publish it: Sparked Host (crawl 2 days,
// updated 18/12/2026) documents an account-deletion request path,
// what is deleted, a 180-day recent-transaction retention window and
// 30/45-day timelines; ApexNode (crawl 2 days) states hosting data
// may be deleted on cancel/refund/termination and a copy/deletion
// request path; SastoHost (crawl 1 hour) publishes a full file
// retention/deletion policy (suspension deletes nothing, retention
// window, then permanent deletion incl. internal backups);
// Arclight (crawl 14 days) keeps data 30 days after cancellation.
// Micahost truth: monthly game/code gets a 7-day post-expiry export
// window, then termination stops the container, releases IP/
// subdomain and purges managed backups on the scheduler tick — but
// no code deletes the monthly container/files on the node, and there
// is no account-deletion or full account-export button. Session
// worlds ARE deleted after 24h wake grace + 7 retention days. Logs
// prune at 180/180/730 days, device telemetry at 90 days (and
// telemetry collection was undisclosed in Privacy §1). Mismatch
// fixed: the delete-service confirm promised automatic deletion at
// expiry, but the action only opens a support ticket.
describe('comp26 retention/deletion/export truth anchored to code', () => {
  test('monthly termination stops and purges backups; container/file deletion added by bughunt59', () => {
    const shop = read('server/shop.ts');
    expect(shop).toContain('export function terminateExpiredDownloadWindowServices(now = Date.now(), windowMs = 7 * 86_400_000)');
    expect(shop).toContain("enqueueCorePowerSync(svc.id, 'suspend')");
    expect(shop).toContain('releaseSubdomainForTerminatedService(svc.id)');
    // Core sync on suspend only stops. Bughunt59 closed the gap
    // this round flagged: a bounded sweep now deletes terminated
    // monthly game/code containers/files on the node.
    expect(shop).toContain('export async function deleteTerminatedServiceContainers');
    expect(read('server/session-rental.ts')).toContain('await deleteContainerCore(node, svc.docker_container_id)');
    const backups = read('server/service-backups.ts');
    expect(backups).toContain('export function purgeTerminatedServiceBackups');
    expect(backups).toContain('bản sao lưu không còn tải được');
  });

  test('session retention and log/telemetry windows match published numbers', () => {
    const session = read('server/session-rental.ts');
    expect(session).toContain('export const SESSION_WAKE_GRACE_MS = 24 * 60 * 60 * 1000');
    expect(session).toContain('export const SESSION_RETENTION_MS = 7 * 86_400_000');
    const accounts = read('server/accounts.ts');
    expect(accounts).toContain('export const LOGIN_HISTORY_RETENTION_DAYS = 180');
    expect(accounts).toContain('export const EMAIL_LOG_RETENTION_DAYS = 180');
    expect(accounts).toContain('export const ADMIN_AUDIT_RETENTION_DAYS = 730');
    expect(read('server/telemetry.ts')).toContain('export const TELEMETRY_RETENTION_MS = 90 * 24 * 60 * 60 * 1000');
    // No account deletion / record purge exists to publish.
    expect(accounts).not.toContain('DELETE FROM accounts');
  });

  test('published copy states windows, no deletion/export button, telemetry', () => {
    const vi = read('src/lib/locales/vi.ts');
    const en = read('src/lib/locales/en.ts');
    expect(vi).toContain('q17:');
    expect(vi).toContain('container và tệp trên node cũng bị xóa ở lượt dọn định kỳ sau chấm dứt');
    expect(vi).toContain('chưa có nút tự xóa tài khoản');
    expect(vi).toContain('lịch sử đăng nhập và nhật ký email 180 ngày');
    expect(en).toContain('q17:');
    expect(en).toContain('container and files on the node are also deleted on a scheduled cleanup run after termination');
    expect(en).toContain('no self-serve account-deletion button');
    expect((read('src/pages/index.astro') + read('src/components/FaqSection.astro'))).toContain('m.landing.faq.q17');
    const legalVi = read('src/lib/locales/legal-vi.ts');
    const legalEn = read('src/lib/locales/legal-en.ts');
    expect(legalVi).toContain('3. Lưu giữ, xóa và xuất dữ liệu');
    expect(legalVi).toContain('dữ liệu đo thiết bị/trình duyệt trong khu vực khách hàng/quản trị sau khi đăng nhập'); // comp35: scoped, not public pages
    expect(legalVi).toContain('Lưu giữ và xóa dữ liệu sau chấm dứt');
    expect(legalEn).toContain('3. Retention, deletion and data export');
    expect(legalEn).toContain('device/browser measurement data in the client/admin area after you sign in');
    expect(legalEn).toContain('Data retention and deletion after termination');
  });

  test('delete-service confirm is a request; deletion follows confirmed termination (bughunt59)', () => {
    const vi = read('src/lib/locales/customer-vi.ts');
    const en = read('src/lib/locales/customer-en.ts');
    expect(vi).toContain('không xóa dịch vụ ngay');
    expect(vi).toContain('container và tệp trên node sẽ bị xóa ở lượt dọn định kỳ sau chấm dứt');
    expect(vi).not.toContain('dịch vụ sẽ tự động bị xóa');
    expect(en).toContain('does not delete the service immediately');
    expect(en).toContain('container and files on the node are deleted on a scheduled cleanup run after termination');
    expect(en).not.toContain('service is deleted automatically');
  });
});
