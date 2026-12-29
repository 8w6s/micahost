import type { APIRoute } from 'astro';
import { currentAccount } from '../../../lib/session';
import { hasStaffPermission, listAccountsWithStats, sessionCanAccessAdmin } from '../../../../server/accounts';
import { listAdminAuditLogs, listAdminInvoices, listAdminOrders, listAdminServices, listIpPool, recordAdminAudit } from '../../../../server/shop';
import { RateLimiter } from '../../../../server/rate-limit';
import { foldSearchText } from '../../../../server/search-fold';

const exportLimiter = new RateLimiter();

export const prerender = false;

function csvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  /* Formula-injection guard, but a pure number (negative balance /
     amount) must stay numeric or spreadsheets read it as text.
     Round8: unicode spaces/BOM before the trigger and the | / %
     DDE-style leaders are guarded too — customer-controlled names,
     refund notes and audit details ride these exports. */
  const pureNumber = /^-?\d+(\.\d+)?$/.test(raw.trim());
  const safe = !pureNumber && (/^[\s\u0000-\u001f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*[=+\-@|%]/.test(raw) || /^[\t\r\n]/.test(raw)) ? `'${raw}` : raw;
  return `"${safe.replaceAll('"', '""')}"`;
}

function toCsv(headers: string[], rows: unknown[][]): string {
  const lines = [headers.map(csvCell).join(','), ...rows.map((r) => r.map(csvCell).join(','))];
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

const formatIso = (ts?: number | null) => {
  if (!ts || ts <= 0 || !Number.isFinite(ts)) return '';
  const date = new Date(ts);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
};

export const GET: APIRoute = (context) => {
  const account = currentAccount(context);
  if (!account || account.role !== 'admin') {
    return new Response('Forbidden', { status: 403 });
  }
  /* Defense in depth (api-authz): the middleware OTP gate keys on
     path prefixes; re-check here so a routing variant can never
     export PII on a pre-OTP admin session. */
  if (!sessionCanAccessAdmin(account)) {
    return new Response('Forbidden', { status: 403 });
  }
  /* GET with an audit side-effect: refuse cross-site top-level
     navigations forcing a download + audit spam (SameSite=Lax
     still sends the cookie on those). Direct typing sends 'none'. */
  const secFetchSite = context.request.headers.get('sec-fetch-site');
  if (secFetchSite && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return new Response('Forbidden', { status: 403 });
  }
  if (!exportLimiter.allow(`admin-export:${account.id}`, 10, 60_000)) {
    return new Response('Too many exports', { status: 429, headers: { 'cache-control': 'no-store' } });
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
  /* hasOwn: type=__proto__/constructor/toString must not inherit a
     "bit" from Object.prototype (500 for staff, empty 200 + fake
     audit row for full-admin). */
  if (!Object.hasOwn(permissionByType, type)) return new Response('Unsupported export type', { status: 400 });
  const bit = permissionByType[type];
  if (!hasStaffPermission(account.id, bit)) return new Response('Forbidden', { status: 403 });
  const rawQuery = (context.url.searchParams.get('q') ?? '').trim();
  const query = foldSearchText(rawQuery);
  const statusFilter = context.url.searchParams.get('status') ?? 'all';
  const stamp = new Date().toISOString().slice(0, 10);

  let csvBody = '';
  let filename = `micahost-${type}-${stamp}.csv`;
  // L14: exports cap at list limits — mark truncation in-file instead
  // of silently dropping rows.
  let truncatedAt = 0;

  if (type === 'invoices') {
    // Round7: filter in SQL before the cap — the TRUNCATED hint
    // ("narrow the filter") was a lie when narrowing searched only
    // the first 1000 rows.
    const allInvoices = listAdminInvoices(1000, { query: rawQuery, status: statusFilter });
    if (allInvoices.length >= 1000) truncatedAt = 1000;
    const rows = allInvoices.filter((item) =>
      (statusFilter === 'all' || (statusFilter === 'pending' ? item.status === 'unpaid' && item.payment_status === 'pending' : statusFilter === 'overdue' ? item.status === 'unpaid' && item.payment_status !== 'pending' && item.due_at < Date.now() : item.status === statusFilter))
      && (!query || foldSearchText(`${item.number} ${item.email ?? ''} ${item.product_name} ${item.payment_reference ?? ''} ${item.payment_method ?? ''}`).includes(query)),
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
    const allOrders = listAdminOrders(1000, { query: rawQuery });
    if (allOrders.length >= 1000) truncatedAt = 1000;
    const rows = allOrders.filter((o) =>
      !query || foldSearchText(`${o.id} ${o.email ?? ''} ${o.product_name} ${o.location}`).includes(query),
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
    const allCustomers = listAccountsWithStats();
    // Round7: filter first, slice after — slice-then-filter made
    // every customer past row 1000 unexportable by search.
    const filteredCustomers = allCustomers.filter((a) =>
      (statusFilter === 'all' || (statusFilter === 'banned'
        ? a.banned_at !== null && a.banned_at > 0
        : a.role === statusFilter))
      && (!query || foldSearchText(a.email).includes(query) || foldSearchText(a.full_name || '').includes(query) || String(a.id) === query),
    );
    if (filteredCustomers.length > 1000) truncatedAt = 1000;
    const rows = filteredCustomers.slice(0, 1000);
    csvBody = toCsv(
      ['ID', 'Ten hien thi', 'Email', 'Vai tro', 'So du vi (VND)', 'Da thanh toan (VND)', 'Dich vu', 'Don hang', 'Hoa don', 'Ticket', 'Phien dang nhap'],
      rows.map((a) => [a.id, a.full_name, a.email, a.role, a.balance, a.total_spent, a.service_count, a.order_count, a.invoice_count, a.ticket_count, a.active_sessions]),
    );
  } else if (type === 'services') {
    const now = Date.now();
    const allServices = listAdminServices(1000, { query: rawQuery, status: statusFilter });
    if (allServices.length >= 1000) truncatedAt = 1000;
    const rows = allServices.filter((s) =>
      (statusFilter === 'all'
        ? true
        : s.is_demo !== 1 && (statusFilter === 'expired' ? s.status === 'active' && s.expires_at <= now : statusFilter === 'active' ? s.status === 'active' && s.expires_at > now : s.status === statusFilter))
      && (!query || foldSearchText(`${s.id} ${s.email ?? ''} ${s.product_name} ${s.location} ${s.ip_address ?? ''} ${s.hostname ?? ''}`).includes(query)),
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
    const allIps = listIpPool({ status: statusFilter, query });
    if (allIps.length > 1000) truncatedAt = 1000;
    const rows = allIps.slice(0, 1000);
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
    /* listAdminAuditLogs clamps to 300; asking for 500 made the
       TRUNCATED marker unreachable and silently dropped rows. */
    const rows = listAdminAuditLogs(300, rawQuery);
    if (rows.length >= 300) truncatedAt = 300;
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
    `Xuất báo cáo CSV (${type}, status=${statusFilter.slice(0, 40)}${query ? `, q=${query.replace(/[\r\n]+/g, ' ').slice(0, 80)}` : ''}${truncatedAt ? ', truncated' : ''})`,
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
