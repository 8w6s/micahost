import { randomUUID } from 'node:crypto';
import { database } from '../accounts';
import { clampLimit } from '../pagination';
import { EXPIRY_SUSPENSION_NOTE, isExpirySuspensionNote, setServiceStatus } from '../shop';
import { recordAdminAudit } from './coupons-audit';
import { enqueueCustomerEmailBilingual } from '../notifications';

export const ABUSE_CATEGORIES = [
  'ddos',
  'spam',
  'phishing',
  'malware',
  'scanning',
  'bruteforce',
  'mining',
  'dmca',
  'proxy_tor',
  'resource_abuse',
  'tos_violation',
  'other',
] as const;
export type AbuseCategory = (typeof ABUSE_CATEGORIES)[number];
export type AbuseSeverity = 'low' | 'medium' | 'high';
export type AbuseStatus = 'pending' | 'actioned' | 'resolved';

let abuseColumnsReadyFor: ReturnType<typeof database> | null = null;
/** Ownership tracking: whether THIS report suspended the service, so
 *  resolving it only reactivates services it actually suspended. */
export function ensureAbuseColumns() {
  const db = database();
  if (abuseColumnsReadyFor === db) return db;
  const columns = db.query<{ name: string }, []>('PRAGMA table_info(abuse_reports)').all()
    .map((row) => row.name);
  if (!columns.includes('suspended_service')) {
    db.run('ALTER TABLE abuse_reports ADD COLUMN suspended_service INTEGER NOT NULL DEFAULT 0');
  }
  if (!columns.includes('prev_service_status')) {
    db.run("ALTER TABLE abuse_reports ADD COLUMN prev_service_status TEXT NOT NULL DEFAULT ''");
  }
  abuseColumnsReadyFor = db;
  return db;
}

/* Comp23: a violation suspension used to be silent — no email, and the
 * customer banner did not show the reason. Notify the account email
 * with the recorded reason and the ticket appeal path (Terms §3). */
function notifyAbuseSuspension(accountId: number, serviceId: string, category: string, reason: string) {
  enqueueCustomerEmailBilingual(
    accountId,
    'Dịch vụ của bạn đã bị tạm ngưng vì vi phạm quy định sử dụng',
    'Your service has been suspended for an acceptable-use violation',
    `Micahost đã tạm ngưng một dịch vụ của bạn vì vi phạm quy định sử dụng (${category}). Lý do ghi nhận: ${reason} Dữ liệu giữ nguyên trong lúc tạm ngưng. Nếu bạn cho rằng việc tạm ngưng chưa đúng hoặc đã khắc phục nguyên nhân, hãy mở ticket hỗ trợ, chọn dịch vụ này và ghi giải trình để Micahost xem xét mở lại.`,
    `Micahost has suspended one of your services for an acceptable-use violation (${category}). Recorded reason: ${reason} Your data stays intact while suspended. If you believe the suspension is wrong or you have fixed the cause, open a support ticket, pick this service, and explain so Micahost can review restoring it.`,
    `/customer/services/${serviceId}/`,
  );
}

const statusNote = (text: string) => text.trim().replace(/[<>\r\n]/g, ' ').slice(0, 200);

export interface AbuseReportRow {
  id: string;
  service_id: string;
  account_id: number;
  customer_email: string;
  service_label: string;
  service_status: string;
  ip_address: string;
  category: AbuseCategory;
  severity: AbuseSeverity;
  summary: string;
  status: AbuseStatus;
  action_taken: string;
  resolution_note: string;
  created_by_admin_id: number | null;
  resolved_by_admin_id: number | null;
  created_at: number;
  updated_at: number;
  resolved_at: number | null;
  suspended_service?: number;
  prev_service_status?: string;
}

export function listAbuseReports(statusFilter?: string, limit = 200): AbuseReportRow[] {
  const db = ensureAbuseColumns();
  const cleanFilter = statusFilter && ['pending', 'actioned', 'resolved'].includes(statusFilter) ? statusFilter : '';
  const where = cleanFilter ? 'WHERE r.status = ?' : '';
  const stmt = db.query<AbuseReportRow, Array<string | number>>(`
    SELECT r.*, a.email AS customer_email,
           COALESCE(NULLIF(s.display_name, ''), NULLIF(s.hostname, ''), o.product_name, r.service_id) AS service_label,
           COALESCE(s.status, 'unknown') AS service_status,
           COALESCE(s.ip_address, '') AS ip_address
    FROM abuse_reports r
    JOIN accounts a ON a.id = r.account_id
    LEFT JOIN services s ON s.id = r.service_id
    LEFT JOIN orders o ON o.id = s.order_id
    ${where}
    ORDER BY CASE r.status WHEN 'pending' THEN 0 WHEN 'actioned' THEN 1 ELSE 2 END, r.created_at DESC, r.rowid DESC
    LIMIT ?
  `);
  const safeLimit = clampLimit(limit, 200, 1000);
  return cleanFilter ? stmt.all(cleanFilter, safeLimit) : stmt.all(safeLimit);
}

/** Pending-report count for the admin sidebar badge (perf 2026-12-27):
 *  avoids loading the report list on every admin section. */
export function countPendingAbuseReports(): number {
  const db = ensureAbuseColumns();
  return db.query<{ n: number }, []>(
    "SELECT COUNT(*) AS n FROM abuse_reports WHERE status = 'pending'",
  ).get()?.n ?? 0;
}

export function createAbuseReport(input: {
  serviceId: string;
  category: AbuseCategory;
  severity: AbuseSeverity;
  summary: string;
  suspendNow?: boolean;
  adminId: number;
  adminEmail: string;
}): AbuseReportRow {
  const summary = input.summary.trim();
  if (summary.length < 4 || summary.length > 1000) throw new Error('Mô tả vi phạm cần từ 4 đến 1000 ký tự.');
  const category: AbuseCategory = (ABUSE_CATEGORIES as readonly string[]).includes(input.category) ? input.category : 'other';
  const severity: AbuseSeverity = ['low', 'medium', 'high'].includes(input.severity) ? input.severity : 'medium';

  const db = ensureAbuseColumns();
  const svc = db.query<{ id: string; account_id: number; status: string; status_note: string | null; expires_at: number }, [string]>(
    'SELECT id, account_id, status, status_note, expires_at FROM services WHERE id = ?'
  ).get(input.serviceId.trim());
  if (!svc) throw new Error('Không tìm thấy dịch vụ.');
  /* Validate the suspension BEFORE inserting anything: setServiceStatus
     only allows active -> suspended and rejects notes over 240 chars, so
     a pending/provisioning service or a long summary used to leave an
     inconsistent 'actioned' report behind. */
  // Bughunt40: an expiry-suspended service can still be put on an
  // abuse hold (note conversion); a service already held for another
  // reason keeps that hold and this report does not own it.
  const willSuspend = Boolean(input.suspendNow)
    && (svc.status === 'active'
      || (svc.status === 'suspended' && isExpirySuspensionNote(svc.status_note)));
  if (input.suspendNow && svc.status !== 'active' && svc.status !== 'suspended') {
    throw new Error(`Không thể tạm ngưng dịch vụ đang ở trạng thái ${svc.status}; hãy ghi nhận báo cáo mà không tạm ngưng ngay.`);
  }
  const note = statusNote(`Vi phạm (${category.toUpperCase()}): ${summary}`);

  const id = randomUUID();
  const now = Date.now();
  const status: AbuseStatus = input.suspendNow ? 'actioned' : 'pending';
  const actionTaken = input.suspendNow ? 'Tạm ngưng dịch vụ' : '';

  const run = db.transaction(() => {
    db.query(`
      INSERT INTO abuse_reports (id, service_id, account_id, category, severity, summary, status, action_taken, resolution_note, created_by_admin_id, created_at, updated_at, suspended_service, prev_service_status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?)
    `).run(id, svc.id, svc.account_id, category, severity, summary, status, actionTaken, input.adminId, now, now, willSuspend ? 1 : 0, svc.status);
    if (willSuspend) setServiceStatus(svc.id, 'suspended', input.adminId, note);
    recordAdminAudit(
      input.adminId,
      input.suspendNow ? 'Ghi nhận vi phạm & Tạm ngưng dịch vụ' : 'Ghi nhận báo cáo vi phạm',
      'service',
      svc.id,
      `[${category.toUpperCase()} / ${severity}] ${summary}`,
      input.adminEmail,
    );
  });
  run.immediate();
  if (willSuspend) notifyAbuseSuspension(svc.account_id, svc.id, category, summary);

  return listAbuseReports().find((r) => r.id === id)!;
}

export function actOnAbuseReport(input: {
  id: string;
  action: 'suspend' | 'resolve';
  note: string;
  adminId: number;
  adminEmail: string;
}) {
  const db = ensureAbuseColumns();
  const note = input.note.trim();
  const now = Date.now();
  // Assigned inside the transaction closure; the holder object keeps
  // TS from narrowing it to never at the notify site below.
  const noticeHolder: { value: { accountId: number; serviceId: string; category: string; reason: string } | null } = { value: null };
  const reopenedHolder: { value: { accountId: number; serviceId: string; note: string; restored: boolean } | null } = { value: null };
  // M3 (bughunt11): CAS on report status inside one transaction with the
  // service status change + audit. A resolved report can never suspend or
  // reactivate again (stale re-resolve reactivating a later, unrelated
  // suspension was the repro), and suspended_service is cleared on resolve.
  const run = db.transaction(() => {
    const report = db.query<{ id: string; service_id: string; account_id: number; category: string; status: string; suspended_service: number; prev_service_status: string | null }, [string]>(
      'SELECT id, service_id, account_id, category, status, suspended_service, prev_service_status FROM abuse_reports WHERE id = ?'
    ).get(input.id.trim());
    if (!report) throw new Error('Không tìm thấy báo cáo vi phạm.');
    if (report.status === 'resolved') {
      throw new Error('Báo cáo vi phạm này đã được giải quyết trước đó.');
    }

    if (input.action === 'suspend') {
      const svc = db.query<{ status: string; status_note: string | null }, [string]>('SELECT status, status_note FROM services WHERE id = ?').get(report.service_id);
      if (!svc) throw new Error('Không tìm thấy dịch vụ.');
      if (svc.status !== 'active' && svc.status !== 'suspended') {
        throw new Error(`Không thể tạm ngưng dịch vụ đang ở trạng thái ${svc.status}.`);
      }
      const willSuspend = svc.status === 'active'
        || (svc.status === 'suspended' && isExpirySuspensionNote(svc.status_note));
      const claimed = db.query(`UPDATE abuse_reports
        SET status = 'actioned', action_taken = 'Tạm ngưng dịch vụ', resolution_note = ?,
            suspended_service = CASE WHEN ? = 1 THEN 1 ELSE suspended_service END,
            prev_service_status = CASE WHEN ? = 1 THEN ? ELSE prev_service_status END,
            updated_at = ?
        WHERE id = ? AND status IN ('pending', 'actioned')`)
        .run(note || 'Tạm ngưng dịch vụ do vi phạm chính sách.', willSuspend ? 1 : 0, willSuspend ? 1 : 0, svc.status, now, report.id);
      if (claimed.changes !== 1) throw new Error('Báo cáo vi phạm này đã được giải quyết trước đó.');
      if (willSuspend) {
        // Bughunt56: stamp the violation group on the customer-visible
        // reason like createAbuseReport does; the act-on path used to
        // show only the free-text note (or a generic line), so the
        // banner never named the group the email/terms refer to.
        const reason = note || 'Tạm ngưng dịch vụ do vi phạm quy định sử dụng.';
        setServiceStatus(report.service_id, 'suspended', input.adminId,
          statusNote(`Vi phạm (${report.category.toUpperCase()}): ${reason}`));
        noticeHolder.value = {
          accountId: report.account_id, serviceId: report.service_id,
          category: report.category,
          reason,
        };
      }
      recordAdminAudit(input.adminId, 'Xử phạt vi phạm (Tạm ngưng)', 'service', report.service_id, note || `Report ${report.id}`, input.adminEmail);
      return;
    }

    if (note.length < 3) throw new Error('Vui lòng nhập ghi chú giải trình (tối thiểu 3 ký tự) khi đánh dấu đã giải quyết.');
    const svc = db.query<{ status: string; expires_at: number }, [string]>(
      'SELECT status, expires_at FROM services WHERE id = ?',
    ).get(report.service_id);
    const otherSuspensions = db.query<{ n: number }, [string, string]>(
      `SELECT COUNT(*) AS n FROM abuse_reports
       WHERE service_id = ? AND id <> ? AND status = 'actioned' AND suspended_service = 1`,
    ).get(report.service_id, report.id)?.n ?? 0;
    const claimed = db.query(`UPDATE abuse_reports
      SET status = 'resolved', resolution_note = ?, resolved_by_admin_id = ?, resolved_at = ?,
          suspended_service = 0, updated_at = ?
      WHERE id = ? AND status IN ('pending', 'actioned')`)
      .run(note, input.adminId, now, now, report.id);
    if (claimed.changes !== 1) throw new Error('Báo cáo vi phạm này đã được giải quyết trước đó.');
    /* Only reactivate when THIS report caused the suspension, no other
       unresolved report also suspended it, and the service is otherwise
       eligible (not expired). */
    if (svc && svc.status === 'suspended' && report.suspended_service === 1
      && otherSuspensions === 0 && svc.expires_at > now) {
      setServiceStatus(report.service_id, 'active', input.adminId, statusNote(`Mở khóa sau xử lý vi phạm: ${note}`));
      reopenedHolder.value = { accountId: report.account_id, serviceId: report.service_id, note, restored: true };
    } else if (svc && svc.status === 'suspended' && report.suspended_service === 1
      && otherSuspensions === 0
      && (report.prev_service_status === 'suspended' || svc.expires_at <= now)) {
      // Bughunt40: the abuse hold converted an expiry suspension;
      // resolving it hands the service back to the expiry timeline
      // (renewal may restore it again) instead of stranding the hold.
      // Bughunt56: same handback when the term ran out DURING the
      // abuse hold (prev was active) — otherwise the violation note
      // stayed forever, renewal extended expiry without reactivating,
      // and the customer paid into a suspension nothing could lift
      // short of a manual admin status change.
      db.query('UPDATE services SET status_note = ? WHERE id = ? AND status = ?')
        .run(EXPIRY_SUSPENSION_NOTE, report.service_id, 'suspended');
      reopenedHolder.value = { accountId: report.account_id, serviceId: report.service_id, note, restored: false };
    }
    recordAdminAudit(input.adminId, 'Giải quyết báo cáo vi phạm', 'service', report.service_id, note, input.adminEmail);
  });
  run.immediate();
  if (noticeHolder.value) {
    const n = noticeHolder.value;
    notifyAbuseSuspension(n.accountId, n.serviceId, n.category, n.reason);
  }
  if (reopenedHolder.value) {
    // Bughunt56: a successful appeal/resolve was silent — the customer
    // who got the suspension email never learned the outcome unless
    // they kept checking the panel.
    const n = reopenedHolder.value;
    enqueueCustomerEmailBilingual(
      n.accountId,
      n.restored ? 'Dịch vụ của bạn đã được mở lại' : 'Báo cáo vi phạm đã được giải quyết',
      n.restored ? 'Your service has been restored' : 'The violation report has been resolved',
      n.restored
        ? `Micahost đã xem xét và mở lại dịch vụ của bạn. Ghi chú xử lý: ${n.note}`
        : `Micahost đã giải quyết báo cáo vi phạm trên dịch vụ của bạn. Ghi chú xử lý: ${n.note} Dịch vụ hiện đã hết hạn thanh toán nên vẫn tạm ngưng; gia hạn để khôi phục.`,
      n.restored
        ? `Micahost has reviewed the case and restored your service. Resolution note: ${n.note}`
        : `Micahost has resolved the violation report on your service. Resolution note: ${n.note} The service term has expired, so it stays suspended for non-payment; renew to restore it.`,
      `/customer/services/${n.serviceId}/`,
    );
  }
}
