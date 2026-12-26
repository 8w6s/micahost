import type { APIRoute } from 'astro';
import { currentAccount } from '../../../lib/session';
import { hasStaffPermission, listAccountsWithStats } from '../../../../server/accounts';
import { listAdminAuditLogs, listAdminInvoices, listAdminOrders, listAdminServices, listIpPool, recordAdminAudit } from '../../../../server/shop';

export const prerender = false;

function csvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const safe = /^[\s\u0000-\u001f]*[=+\-@]/.test(raw) || /^[\t\r\n]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replaceAll('"', '""')}"`;
}

function toCsv(headers: string[], rows: unknown[][]): string {
  const lines = [headers.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))];
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

const formatIso = (ts?: number | null) => (ts && ts > 0 ? new Date(ts).toISOString() : '');

export const GET: APIRoute = (context) => {
  const account = currentAccount(context);
  if (!account || account.role !== 'admin') {
    return new Response('Forbidden', { status: 403 });
  }

  const type = context.url.searchParams.get('type') ?? 'invoices';
  const permissionByType: Record<string, number> = {
    invoices: 1,
    orders: 1,
    customers: 3,
    services: 2,
    'ip-pool': 2,
    audit: 6,
  };
  const bit = permissionByType[type];
  if (bit === undefined) return new Response('Unsupported export type', { status: 400 });
  if (!hasStaffPermission(account.id, bit)) return new Response('Forbidden', { status: 403 });
  const query = (context.url.searchParams.get('q') ?? '').trim().toLocaleLowerCase('vi');
  const statusFilter = context.url.searchParams.get('status') ?? 'all';
  const stamp = new Date().toISOString().slice(0, 10);

  let csvBody = '';
  let filename = `micahost-${type}-${stamp}.csv`;
  // L14: exports cap at list limits — mark truncation in-file instead
  // of silently dropping rows.
  let truncatedAt = 0;

  if (type === 'invoices') {
    const allInvoices = listAdminInvoices();
    if (allInvoices.length >= 1000) truncatedAt = 1000;
    const rows = allInvoices.filter((item) =>
      (statusFilter === 'all' || (statusFilter === 'pending' ? item.status === 'unpaid' && item.payment_status === 'pending' : statusFilter === 'overdue' ? item.status === 'unpaid' && item.payment_status !== 'pending' && item.due_at < Date.now() : item.status === statusFilter))
      && (!query || `${item.number} ${item.email ?? ''} ${item.product_name} ${item.payment_reference ?? ''} ${item.payment_method ?? ''}`.toLocaleLowerCase('vi').includes(query)),
    );
    csvBody = toCsv(
      ['Ma hoa don', 'Email khach', 'Loai', 'Goi dich vu', 'Vi tri', 'Ky han (thang)', 'So tien (VND)', 'Trang thai', 'Hoan tien', 'Ma giao dich', 'Phuong thuc', 'Den han', 'Thanh toan luc'],
      rows.map((r) => [
        r.number,
        r.email ?? '',
        r.invoice_type ?? 'service',
        r.product_name,
        r.location,
        r.term_months,
        r.amount,
        r.refunded_at ? 'refunded' : r.status,
        r.refunded_at ? `${formatIso(r.refunded_at)} (${r.refund_note ?? ''})` : '',
        r.payment_reference ?? '',
        r.payment_method ?? '',
        formatIso(r.due_at),
        formatIso(r.paid_at),
      ]),
    );
  } else if (type === 'orders') {
    const allOrders = listAdminOrders();
    if (allOrders.length >= 1000) truncatedAt = 1000;
    const rows = allOrders.filter((o) =>
      !query || `${o.id} ${o.email ?? ''} ${o.product_name} ${o.location}`.toLocaleLowerCase('vi').includes(query),
    );
    csvBody = toCsv(
      ['Ma don', 'Email khach', 'Goi dich vu', 'Loai', 'Vi tri', 'CPU', 'RAM', 'Disk', 'Ky han', 'So tien (VND)', 'Trang thai', 'Ngay tao'],
      rows.map((o) => [
        o.id,
        o.email ?? '',
        o.product_name,
        o.panel_type,
        o.location,
        o.cpu,
        o.ram,
        o.disk,
        o.term_months,
        o.amount,
        o.status,
        formatIso(o.created_at),
      ]),
    );
  } else if (type === 'customers') {
    const rows = listAccountsWithStats().filter((a) =>
      (statusFilter === 'all' || a.role === statusFilter)
      && (!query || a.email.toLocaleLowerCase('vi').includes(query) || (a.full_name || '').toLocaleLowerCase('vi').includes(query) || String(a.id) === query),
    );
    csvBody = toCsv(
      ['ID', 'Ten hien thi', 'Email', 'Vai tro', 'So du vi (VND)', 'Da thanh toan (VND)', 'Dich vu', 'Don hang', 'Hoa don', 'Ticket', 'Phien dang nhap'],
      rows.map((a) => [a.id, a.full_name, a.email, a.role, a.balance, a.total_spent, a.service_count, a.order_count, a.invoice_count, a.ticket_count, a.active_sessions]),
    );
  } else if (type === 'services') {
    const now = Date.now();
    const allServices = listAdminServices();
    if (allServices.length >= 1000) truncatedAt = 1000;
    const rows = allServices.filter((s) =>
      (statusFilter === 'all'
        ? true
        : s.is_demo !== 1 && (statusFilter === 'expired' ? s.status === 'active' && s.expires_at <= now : statusFilter === 'active' ? s.status === 'active' && s.expires_at > now : s.status === statusFilter))
      && (!query || `${s.id} ${s.email ?? ''} ${s.product_name} ${s.location} ${s.ip_address ?? ''} ${s.hostname ?? ''}`.toLocaleLowerCase('vi').includes(query)),
    );
    csvBody = toCsv(
      ['Ma dich vu', 'Email khach', 'Goi dich vu', 'Loai', 'Vi tri', 'CPU', 'RAM', 'Disk', 'He dieu hanh', 'IP', 'Hostname', 'Proxmox Node', 'VMID', 'Trang thai', 'Ngay tao', 'Het han'],
      rows.map((s) => [
        s.id,
        s.email ?? '',
        s.product_name,
        s.panel_type,
        s.location,
        s.cpu,
        s.ram,
        s.disk,
        s.selected_os ?? '',
        s.ip_address ?? '',
        s.hostname ?? '',
        s.proxmox_node ?? '',
        s.proxmox_vmid ?? '',
        s.status,
        formatIso(s.created_at),
        formatIso(s.expires_at),
      ]),
    );
  } else if (type === 'ip-pool') {
    const rows = listIpPool({ status: statusFilter, query });
    csvBody = toCsv(
      ['IP', 'CIDR', 'Gateway', 'Node', 'Vi tri', 'Bridge', 'Trang thai', 'Dich vu', 'Email khach', 'Hostname', 'Ghi chu', 'Cap nhat'],
      rows.map((ip) => [
        ip.ip_address,
        ip.cidr_prefix,
        ip.gateway,
        ip.node,
        ip.location,
        ip.bridge,
        ip.status,
        ip.service_name ?? '',
        ip.service_email ?? '',
        ip.service_hostname ?? '',
        ip.notes,
        formatIso(ip.updated_at),
      ]),
    );
  } else if (type === 'audit') {
    const rows = listAdminAuditLogs(500, query);
    if (rows.length >= 500) truncatedAt = 500;
    csvBody = toCsv(
      ['ID', 'Thoi gian', 'Admin', 'Hanh dong', 'Doi tuong', 'Target ID', 'Chi tiet'],
      rows.map((l) => [l.id, formatIso(l.created_at), l.actor_email, l.action, l.target_type, l.target_id, l.detail]),
    );
  }

  if (truncatedAt) {
    csvBody += `"TRUNCATED: export capped at ${truncatedAt} rows - narrow the filter and export again"\r\n`;
  }
  recordAdminAudit(
    account.id,
    'admin.export_csv',
    type,
    stamp,
    `Xuất báo cáo CSV (${type}${query ? `, q=${query}` : ''})`,
    account.email,
  );

  return new Response(csvBody, {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${filename}"`,
      'cache-control': 'no-store',
    },
  });
};
