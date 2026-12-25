import { randomBytes, randomUUID } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';
import { database } from '../accounts';
import { recordAdminAudit } from './coupons-audit';

export const MAX_DOMAINS_PER_ACCOUNT = 20;
export const MAX_DOMAINS_PER_SERVICE = 10;
/** Unverified claims expire so squatting a domain you do not own cannot
 *  block its owner forever. */
export const DOMAIN_CLAIM_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const RESERVED_DOMAIN_SUFFIXES = [
  'micahost.vn', 'micahost.local', 'localhost', 'example.com', 'example.net',
  'example.org', 'invalid', 'test', 'internal', 'local',
];

let domainColumnsReadyFor: ReturnType<typeof database> | null = null;
function ensureDomainColumns() {
  const db = database();
  if (domainColumnsReadyFor === db) return db;
  const columns = db.query<{ name: string }, []>('PRAGMA table_info(service_domains)').all()
    .map((row) => row.name);
  if (!columns.includes('verification_status')) {
    /* Existing rows predate verification: treat them as verified so a
       deploy does not break live domains; new claims start pending. */
    db.run("ALTER TABLE service_domains ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'verified'");
  }
  if (!columns.includes('verification_token')) {
    db.run("ALTER TABLE service_domains ADD COLUMN verification_token TEXT NOT NULL DEFAULT ''");
  }
  if (!columns.includes('verified_at')) {
    db.run('ALTER TABLE service_domains ADD COLUMN verified_at INTEGER');
  }
  domainColumnsReadyFor = db;
  return db;
}

function sweepExpiredDomainClaims(db: ReturnType<typeof database>, now = Date.now()): number {
  const result = db.query(
    `DELETE FROM service_domains
     WHERE verification_status = 'pending' AND created_at < ?`,
  ).run(now - DOMAIN_CLAIM_TTL_MS);
  return result.changes;
}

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
  verification_status?: 'pending' | 'verified';
  verification_token?: string;
  verified_at?: number | null;
  created_at: number;
  updated_at: number;
}

export function listServiceDomains(accountId?: number): ServiceDomainRow[] {
  const db = ensureDomainColumns();
  sweepExpiredDomainClaims(db);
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
  if (RESERVED_DOMAIN_SUFFIXES.some((suffix) => domain === suffix || domain.endsWith(`.${suffix}`))) {
    throw new Error('Tên miền này thuộc danh sách dành riêng của hệ thống.');
  }
  const db = ensureDomainColumns();
  sweepExpiredDomainClaims(db);
  const svc = db.query<{ id: string; account_id: number; status: string }, [string]>(
    'SELECT id, account_id, status FROM services WHERE id = ?'
  ).get(input.serviceId.trim());
  if (!svc || svc.account_id !== input.accountId || !['active', 'suspended'].includes(svc.status)) {
    throw new Error('Dịch vụ không hợp lệ hoặc chưa hoạt động.');
  }
  const accountCount = db.query<{ n: number }, [number]>(
    'SELECT COUNT(*) AS n FROM service_domains WHERE account_id = ?',
  ).get(input.accountId)?.n ?? 0;
  if (accountCount >= MAX_DOMAINS_PER_ACCOUNT) {
    throw new Error(`Mỗi tài khoản gắn tối đa ${MAX_DOMAINS_PER_ACCOUNT} tên miền.`);
  }
  const serviceCount = db.query<{ n: number }, [string]>(
    'SELECT COUNT(*) AS n FROM service_domains WHERE service_id = ?',
  ).get(svc.id)?.n ?? 0;
  if (serviceCount >= MAX_DOMAINS_PER_SERVICE) {
    throw new Error(`Mỗi dịch vụ gắn tối đa ${MAX_DOMAINS_PER_SERVICE} tên miền.`);
  }
  const dup = db.query<{ id: string }, [string]>('SELECT id FROM service_domains WHERE domain = ?').get(domain);
  if (dup) throw new Error('Tên miền này đã được gắn trên hệ thống.');

  const id = randomUUID();
  const now = Date.now();
  const verificationToken = `micahost-verify=${randomBytes(16).toString('hex')}`;
  db.query(`
    INSERT INTO service_domains (id, service_id, account_id, domain, target_port, ssl_status, verification_status, verification_token, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'pending', 'pending', ?, ?, ?)
  `).run(id, svc.id, input.accountId, domain, port, verificationToken, now, now);

  return listServiceDomains(input.accountId).find((d) => d.id === id)!;
}

export function deleteServiceDomain(input: { id: string; accountId: number; isAdmin: boolean }) {
  const db = ensureDomainColumns();
  const row = db.query<{ id: string; account_id: number; domain: string }, [string]>(
    'SELECT id, account_id, domain FROM service_domains WHERE id = ?'
  ).get(input.id.trim());
  if (!row) throw new Error('Không tìm thấy tên miền.');
  if (!input.isAdmin && row.account_id !== input.accountId) throw new Error('Không có quyền xóa tên miền này.');
  db.query('DELETE FROM service_domains WHERE id = ?').run(row.id);
}

export function adminUpdateServiceDomainSsl(input: { id: string; sslStatus: 'pending' | 'active' | 'error'; adminId: number; adminEmail: string }) {
  if (!['pending', 'active', 'error'].includes(input.sslStatus)) throw new Error('Trạng thái SSL không hợp lệ.');
  const db = ensureDomainColumns();
  const row = db.query<{ id: string; domain: string; verification_status: string }, [string]>(
    'SELECT id, domain, verification_status FROM service_domains WHERE id = ?',
  ).get(input.id.trim());
  if (!row) throw new Error('Không tìm thấy tên miền.');
  if (input.sslStatus === 'active' && row.verification_status !== 'verified') {
    throw new Error('Tên miền chưa xác minh quyền sở hữu (DNS TXT) nên chưa thể kích hoạt SSL.');
  }
  db.query('UPDATE service_domains SET ssl_status = ?, updated_at = ? WHERE id = ?').run(input.sslStatus, Date.now(), row.id);
  recordAdminAudit(input.adminId, 'Cập nhật SSL tên miền khách', 'domain', row.domain, input.sslStatus, input.adminEmail);
}


/** Verify domain ownership via a DNS TXT record:
 *  `_micahost-verify.<domain>` must contain the claim token. The resolver
 *  is injectable for tests. */
export async function verifyServiceDomain(
  input: { id: string; accountId: number },
  resolveTxtRecords: (hostname: string) => Promise<string[][]> = (hostname) => resolveTxt(hostname),
): Promise<ServiceDomainRow> {
  const db = ensureDomainColumns();
  sweepExpiredDomainClaims(db);
  const row = db.query<{ id: string; account_id: number; domain: string; verification_status: string; verification_token: string }, [string]>(
    'SELECT id, account_id, domain, verification_status, verification_token FROM service_domains WHERE id = ?',
  ).get(input.id.trim());
  if (!row || row.account_id !== input.accountId) throw new Error('Không tìm thấy tên miền.');
  if (row.verification_status === 'verified') {
    return listServiceDomains(input.accountId).find((d) => d.id === row.id)!;
  }
  let records: string[][] = [];
  try {
    records = await resolveTxtRecords(`_micahost-verify.${row.domain}`);
  } catch {
    throw new Error(`Chưa tìm thấy bản ghi TXT _micahost-verify.${row.domain}. Hãy thêm bản ghi rồi thử lại sau vài phút.`);
  }
  const found = records.some((chunks) => chunks.join('').trim() === row.verification_token);
  if (!found) {
    throw new Error(`Bản ghi TXT _micahost-verify.${row.domain} chưa chứa mã xác minh đúng.`);
  }
  const now = Date.now();
  db.query(
    "UPDATE service_domains SET verification_status = 'verified', verified_at = ?, updated_at = ? WHERE id = ?",
  ).run(now, now, row.id);
  return listServiceDomains(input.accountId).find((d) => d.id === row.id)!;
}
