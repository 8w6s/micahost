import { randomUUID } from 'node:crypto';
import { database } from '../accounts';
import { recordAdminAudit } from './coupons-audit';

export interface ServiceDomainRow {
  id: string;
  service_id: string;
  account_id: number;
  customer_email: string;
  service_label: string;
  ip_address: string;
  domain: string;
  target_port: number;
  ssl_status: 'pending' | 'active' | 'error';
  created_at: number;
  updated_at: number;
}

export function listServiceDomains(accountId?: number): ServiceDomainRow[] {
  const db = database();
  const baseSql = `
    SELECT d.*, a.email AS customer_email,
           COALESCE(NULLIF(s.display_name, ''), NULLIF(s.hostname, ''), o.product_name, d.service_id) AS service_label,
           COALESCE(s.ip_address, '') AS ip_address
    FROM service_domains d
    JOIN accounts a ON a.id = d.account_id
    LEFT JOIN services s ON s.id = d.service_id
    LEFT JOIN orders o ON o.id = s.order_id
  `;
  if (typeof accountId === 'number') {
    return db.query<ServiceDomainRow, [number]>(`${baseSql} WHERE d.account_id = ? ORDER BY d.created_at DESC`).all(accountId);
  }
  return db.query<ServiceDomainRow, []>(`${baseSql} ORDER BY d.created_at DESC`).all();
}

export function addServiceDomain(input: { accountId: number; serviceId: string; domain: string; targetPort: number }): ServiceDomainRow {
  const domain = input.domain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!/^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) {
    throw new Error('Tên miền không hợp lệ (ví dụ: app.example.com).');
  }
  const port = Math.trunc(Number(input.targetPort) || 0);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Cổng đích (port) phải nằm trong khoảng 1–65535.');
  }
  const db = database();
  const svc = db.query<{ id: string; account_id: number; status: string }, [string]>(
    'SELECT id, account_id, status FROM services WHERE id = ?'
  ).get(input.serviceId.trim());
  if (!svc || svc.account_id !== input.accountId || svc.status === 'terminated') {
    throw new Error('Dịch vụ không hợp lệ hoặc đã chấm dứt.');
  }
  const dup = db.query<{ id: string }, [string]>('SELECT id FROM service_domains WHERE domain = ?').get(domain);
  if (dup) throw new Error('Tên miền này đã được gắn trên hệ thống.');

  const id = randomUUID();
  const now = Date.now();
  db.query(`
    INSERT INTO service_domains (id, service_id, account_id, domain, target_port, ssl_status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
  `).run(id, svc.id, input.accountId, domain, port, now, now);

  return listServiceDomains(input.accountId).find((d) => d.id === id)!;
}

export function deleteServiceDomain(input: { id: string; accountId: number; isAdmin: boolean }) {
  const db = database();
  const row = db.query<{ id: string; account_id: number; domain: string }, [string]>(
    'SELECT id, account_id, domain FROM service_domains WHERE id = ?'
  ).get(input.id.trim());
  if (!row) throw new Error('Không tìm thấy tên miền.');
  if (!input.isAdmin && row.account_id !== input.accountId) throw new Error('Không có quyền xóa tên miền này.');
  db.query('DELETE FROM service_domains WHERE id = ?').run(row.id);
}

export function adminUpdateServiceDomainSsl(input: { id: string; sslStatus: 'pending' | 'active' | 'error'; adminId: number; adminEmail: string }) {
  if (!['pending', 'active', 'error'].includes(input.sslStatus)) throw new Error('Trạng thái SSL không hợp lệ.');
  const db = database();
  const row = db.query<{ id: string; domain: string }, [string]>('SELECT id, domain FROM service_domains WHERE id = ?').get(input.id.trim());
  if (!row) throw new Error('Không tìm thấy tên miền.');
  db.query('UPDATE service_domains SET ssl_status = ?, updated_at = ? WHERE id = ?').run(input.sslStatus, Date.now(), row.id);
  recordAdminAudit(input.adminId, 'Cập nhật SSL tên miền khách', 'domain', row.domain, input.sslStatus, input.adminEmail);
}
