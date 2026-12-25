import { randomUUID } from 'node:crypto';
import { database } from '../accounts';
import { setServiceStatus } from '../shop';
import { recordAdminAudit } from './coupons-audit';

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
function ensureAbuseColumns() {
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

export function listAbuseReports(statusFilter?: string): AbuseReportRow[] {
  const db = ensureAbuseColumns();
  const cleanFilter = statusFilter && ['pending', 'actioned', 'resolved'].includes(statusFilter) ? statusFilter : '';
  const where = cleanFilter ? 'WHERE r.status = ?' : '';
  const stmt = db.query<AbuseReportRow, string[]>(`
    SELECT r.*, a.email AS customer_email,
           COALESCE(NULLIF(s.display_name, ''), NULLIF(s.hostname, ''), o.product_name, r.service_id) AS service_label,
           COALESCE(s.status, 'unknown') AS service_status,
           COALESCE(s.ip_address, '') AS ip_address
    FROM abuse_reports r
    JOIN accounts a ON a.id = r.account_id
    LEFT JOIN services s ON s.id = r.service_id
    LEFT JOIN orders o ON o.id = s.order_id
    ${where}
    ORDER BY CASE r.status WHEN 'pending' THEN 0 WHEN 'actioned' THEN 1 ELSE 2 END, r.created_at DESC
  `);
  return cleanFilter ? stmt.all(cleanFilter) : stmt.all();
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
  const svc = db.query<{ id: string; account_id: number; status: string; expires_at: number }, [string]>(
    'SELECT id, account_id, status, expires_at FROM services WHERE id = ?'
  ).get(input.serviceId.trim());
  if (!svc) throw new Error('Không tìm thấy dịch vụ.');
  /* Validate the suspension BEFORE inserting anything: setServiceStatus
     only allows active -> suspended and rejects notes over 240 chars, so
     a pending/provisioning service or a long summary used to leave an
     inconsistent 'actioned' report behind. */
  const willSuspend = Boolean(input.suspendNow) && svc.status === 'active';
  if (input.suspendNow && svc.status !== 'active' && svc.status !== 'suspended') {
    throw new Error(`Không thể tạm ngưng dịch vụ đang ở trạng thái ${svc.status}; hãy ghi nhận báo cáo mà không tạm ngưng ngay.`);
  }
  const note = statusNote(`Vi phạm (${category.toUpperCase()}): ${summary}`);

  const id = randomUUID();
  const now = Date.now();
  const status: AbuseStatus = input.suspendNow ? 'actioned' : 'pending';
  const actionTaken = input.suspendNow ? 'Tạm ngưng dịch vụ' : '';

  db.query(`
    INSERT INTO abuse_reports (id, service_id, account_id, category, severity, summary, status, action_taken, resolution_note, created_by_admin_id, created_at, updated_at, suspended_service, prev_service_status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?)
  `).run(id, svc.id, svc.account_id, category, severity, summary, status, actionTaken, input.adminId, now, now, willSuspend ? 1 : 0, svc.status);

  if (willSuspend) {
    try {
      setServiceStatus(svc.id, 'suspended', input.adminId, note);
    } catch (error) {
      /* Compensate: never leave an 'actioned' report for a suspension
         that did not happen. */
      db.query('DELETE FROM abuse_reports WHERE id = ?').run(id);
      throw error;
    }
  }

  recordAdminAudit(
    input.adminId,
    input.suspendNow ? 'Ghi nhận vi phạm & Tạm ngưng dịch vụ' : 'Ghi nhận báo cáo vi phạm',
    'service',
    svc.id,
    `[${category.toUpperCase()} / ${severity}] ${summary}`,
    input.adminEmail,
  );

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
  const report = db.query<{ id: string; service_id: string; account_id: number; category: string; status: string; suspended_service: number }, [string]>(
    'SELECT id, service_id, account_id, category, status, suspended_service FROM abuse_reports WHERE id = ?'
  ).get(input.id.trim());
  if (!report) throw new Error('Không tìm thấy báo cáo vi phạm.');

  const note = input.note.trim();
  const now = Date.now();

  if (input.action === 'suspend') {
    const svc = db.query<{ status: string }, [string]>('SELECT status FROM services WHERE id = ?').get(report.service_id);
    if (!svc) throw new Error('Không tìm thấy dịch vụ.');
    if (svc.status !== 'active' && svc.status !== 'suspended') {
      throw new Error(`Không thể tạm ngưng dịch vụ đang ở trạng thái ${svc.status}.`);
    }
    const willSuspend = svc.status === 'active';
    if (willSuspend) {
      setServiceStatus(report.service_id, 'suspended', input.adminId, statusNote(note || 'Tạm ngưng dịch vụ do vi phạm chính sách.'));
    }
    db.query(`UPDATE abuse_reports
      SET status = 'actioned', action_taken = 'Tạm ngưng dịch vụ', resolution_note = ?,
          suspended_service = CASE WHEN ? = 1 THEN 1 ELSE suspended_service END,
          prev_service_status = CASE WHEN ? = 1 THEN ? ELSE prev_service_status END,
          updated_at = ?
      WHERE id = ?`)
      .run(note || 'Tạm ngưng dịch vụ do vi phạm chính sách.', willSuspend ? 1 : 0, willSuspend ? 1 : 0, svc.status, now, report.id);
    recordAdminAudit(input.adminId, 'Xử phạt vi phạm (Tạm ngưng)', 'service', report.service_id, note || `Report ${report.id}`, input.adminEmail);
    return;
  }

  if (note.length < 3) throw new Error('Vui lòng nhập ghi chú giải trình (tối thiểu 3 ký tự) khi đánh dấu đã giải quyết.');
  const svc = db.query<{ status: string; expires_at: number }, [string]>(
    'SELECT status, expires_at FROM services WHERE id = ?',
  ).get(report.service_id);
  /* Only reactivate when THIS report caused the suspension, no other
     unresolved report also suspended it, and the service is otherwise
     eligible (not expired). Services suspended for expiry/refund/admin
     reasons stay suspended. */
  const otherSuspensions = db.query<{ n: number }, [string, string]>(
    `SELECT COUNT(*) AS n FROM abuse_reports
     WHERE service_id = ? AND id <> ? AND status = 'actioned' AND suspended_service = 1`,
  ).get(report.service_id, report.id)?.n ?? 0;
  if (svc && svc.status === 'suspended' && report.suspended_service === 1
    && otherSuspensions === 0 && svc.expires_at > now) {
    setServiceStatus(report.service_id, 'active', input.adminId, statusNote(`Mở khóa sau xử lý vi phạm: ${note}`));
  }
  db.query("UPDATE abuse_reports SET status = 'resolved', resolution_note = ?, resolved_by_admin_id = ?, resolved_at = ?, updated_at = ? WHERE id = ?")
    .run(note, input.adminId, now, now, report.id);
  recordAdminAudit(input.adminId, 'Giải quyết báo cáo vi phạm', 'service', report.service_id, note, input.adminEmail);
}

/**
 * Code/tool anti-abuse hook: sustained-CPU (mining suspect) and egress-quota
 * verdicts from server/code-hosting.ts become abuse reports here so they land
 * in the existing admin queue with audit logging. Detection never auto-bans;
 * an admin suspends via actOnAbuseReport (or suspendNow for clear cases).
 */
export function flagCodeAbuse(input: {
  serviceId: string;
  kind: 'mining-suspect' | 'egress-exceeded' | 'crash-loop';
  summary: string;
  adminId: number;
  adminEmail: string;
  suspendNow?: boolean;
}): AbuseReportRow {
  const category: AbuseCategory = input.kind === 'mining-suspect' ? 'mining' : 'resource_abuse';
  const severity: AbuseSeverity = input.kind === 'crash-loop' ? 'low' : 'high';
  return createAbuseReport({
    serviceId: input.serviceId,
    category,
    severity,
    summary: input.summary,
    suspendNow: input.suspendNow ?? false,
    adminId: input.adminId,
    adminEmail: input.adminEmail,
  });
}
