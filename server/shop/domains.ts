import { randomBytes, randomUUID } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';
import { database } from '../accounts';
import { recordAdminAudit } from './coupons-audit';
import { RateLimiter } from '../rate-limit';

export const MAX_DOMAINS_PER_ACCOUNT = 20;
export const MAX_DOMAINS_PER_SERVICE = 10;
/** Unverified claims expire so squatting a domain you do not own cannot
 *  block its owner forever. */
export const DOMAIN_CLAIM_TTL_MS = 48 * 60 * 60 * 1000;
/** M13: verified domains are re-checked after this age; TXT gone = release. */
export const DOMAIN_REVERIFY_AFTER_MS = 30 * 86_400_000;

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
  /* M10: multiple pending claims per domain; first verified wins. Rebuild
     legacy tables that still carry UNIQUE(domain). */
  const tableSql = db.query<{ sql: string }, []>(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'service_domains'",
  ).get()?.sql ?? '';
  if (/domain\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(tableSql)) {
    const cols = db.query<{ name: string }, []>('PRAGMA table_info(service_domains)').all().map((r) => r.name);
    const rebuild = db.transaction(() => {
      db.run('ALTER TABLE service_domains RENAME TO service_domains_legacy_m10');
      db.run(`CREATE TABLE service_domains (
        id TEXT PRIMARY KEY,
        service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        domain TEXT NOT NULL,
        target_port INTEGER NOT NULL DEFAULT 3000 CHECK (target_port BETWEEN 1 AND 65535),
        ssl_status TEXT NOT NULL DEFAULT 'pending' CHECK (ssl_status IN ('pending', 'active', 'error')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        verification_status TEXT NOT NULL DEFAULT 'verified',
        verification_token TEXT NOT NULL DEFAULT '',
        verified_at INTEGER
      )`);
      const shared = cols.filter((c) => [
        'id', 'service_id', 'account_id', 'domain', 'target_port', 'ssl_status',
        'created_at', 'updated_at', 'verification_status', 'verification_token', 'verified_at',
      ].includes(c));
      db.run(`INSERT INTO service_domains (${shared.join(', ')})
        SELECT ${shared.join(', ')} FROM service_domains_legacy_m10`);
      db.run('DROP TABLE service_domains_legacy_m10');
    });
    rebuild.immediate();
  }
  db.run('CREATE INDEX IF NOT EXISTS service_domains_owner_idx ON service_domains(account_id, created_at DESC)');
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS service_domains_verified_domain
    ON service_domains(domain) WHERE verification_status = 'verified'`);
  db.run('CREATE INDEX IF NOT EXISTS service_domains_domain_idx ON service_domains(domain, verification_status)');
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

/** M10: ports a custom domain must never route to (SSH/Docker/DB/panel/agent…). */
export const BLOCKED_DOMAIN_TARGET_PORTS = new Set([
  22, 23, 25, 53, 111, 135, 139, 445, 2375, 2376, 2379, 2380, 3306, 5432,
  5601, 6379, 6443, 8006, 8200, 8500, 9000, 9200, 9710, 10250, 11211, 27017,
]);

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

/** Only verified domains may be routed; pending claims are never routable. */
export function listRoutableServiceDomains(): ServiceDomainRow[] {
  return listServiceDomains().filter((d) => d.verification_status === 'verified');
}

export function addServiceDomain(input: { accountId: number; serviceId: string; domain: string; targetPort: number }): ServiceDomainRow {
  const domain = input.domain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!/^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) {
    throw new Error('Tên miền không hợp lệ (ví dụ: app.example.com).');
  }
  const port = Math.trunc(Number(input.targetPort) || 0);
  if (!Number.isInteger(port) || port < 1 || port > 65535
    || BLOCKED_DOMAIN_TARGET_PORTS.has(port)
    || (port < 1024 && port !== 80 && port !== 443)) {
    throw new Error('Cổng đích (port) không được phép. Hãy dùng cổng ứng dụng như 80, 443, 3000, 8080 hoặc cổng game của dịch vụ.');
  }
  if (RESERVED_DOMAIN_SUFFIXES.some((suffix) => domain === suffix || domain.endsWith(`.${suffix}`))) {
    throw new Error('Tên miền này thuộc danh sách dành riêng của hệ thống.');
  }
  const db = ensureDomainColumns();
  // M13: caps/dup checks + insert in one immediate transaction so web and
  // API processes cannot both pass the checks and exceed caps.
  const run = db.transaction((): string => {
    sweepExpiredDomainClaims(db);
    const svc = db.query<{ id: string; account_id: number; status: string; ssh_port: number | null }, [string]>(
      'SELECT id, account_id, status, ssh_port FROM services WHERE id = ?'
    ).get(input.serviceId.trim());
    if (svc?.ssh_port && svc.ssh_port === port) {
      throw new Error('Cổng đích trùng cổng SSH của dịch vụ, không được phép.');
    }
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
    const verifiedDup = db.query<{ id: string }, [string]>(
      "SELECT id FROM service_domains WHERE domain = ? AND verification_status = 'verified'",
    ).get(domain);
    if (verifiedDup) throw new Error('Tên miền này đã được xác minh và gắn trên hệ thống.');
    const ownDup = db.query<{ id: string }, [string, number]>(
      'SELECT id FROM service_domains WHERE domain = ? AND account_id = ?',
    ).get(domain, input.accountId);
    if (ownDup) throw new Error('Bạn đã gắn tên miền này rồi.');
    const id = randomUUID();
    const now = Date.now();
    const verificationToken = `micahost-verify=${randomBytes(16).toString('hex')}`;
    db.query(`
      INSERT INTO service_domains (id, service_id, account_id, domain, target_port, ssl_status, verification_status, verification_token, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'pending', 'pending', ?, ?, ?)
    `).run(id, svc.id, input.accountId, domain, port, verificationToken, now, now);
    return id;
  });
  const id = run.immediate();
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


const verifyLimiter = new RateLimiter();

/**
 * Verify domain ownership via a DNS TXT record:
 * `_micahost-verify.<domain>` must contain the claim token. The resolver
 * is injectable for tests. M13: the claim row is re-read inside the
 * immediate transaction after the DNS lookup — if it was deleted/expired
 * meanwhile, competitors are NOT deleted and no 500 leaks. Verified
 * domains older than DOMAIN_REVERIFY_AFTER_MS are re-checked; a missing
 * TXT downgrades the claim to pending (routing/SSL stop) instead of
 * squatting the domain forever.
 */
export async function verifyServiceDomain(
  input: { id: string; accountId: number },
  resolveTxtRecords: (hostname: string) => Promise<string[][]> = (hostname) => resolveTxt(hostname),
  now = Date.now(),
): Promise<ServiceDomainRow> {
  const db = ensureDomainColumns();
  sweepExpiredDomainClaims(db, now);
  const row = db.query<{ id: string; account_id: number; domain: string; verification_status: string; verification_token: string; verified_at: number | null }, [string]>(
    'SELECT id, account_id, domain, verification_status, verification_token, verified_at FROM service_domains WHERE id = ?',
  ).get(input.id.trim());
  if (!row || row.account_id !== input.accountId) throw new Error('Không tìm thấy tên miền.');
  if (!verifyLimiter.allow(`domain-verify:${input.accountId}:${row.domain}`, 20, 3_600_000)
    || !verifyLimiter.allow(`domain-verify-global:${row.domain}`, 60, 3_600_000)) {
    throw new Error('Xác minh quá nhiều lần, chờ một lúc rồi thử lại.');
  }
  const freshVerified = row.verification_status === 'verified'
    && row.verified_at !== null && now - row.verified_at < DOMAIN_REVERIFY_AFTER_MS;
  if (freshVerified) {
    return listServiceDomains(input.accountId).find((d) => d.id === row.id)!;
  }
  let records: string[][] = [];
  try {
    records = await resolveTxtRecords(`_micahost-verify.${row.domain}`);
  } catch {
    records = [];
  }
  const found = records.some((chunks) => chunks.join('').trim() === row.verification_token);
  if (!found) {
    if (row.verification_status === 'verified') {
      // Re-verify failed: release routing, keep the claim pending so the
      // owner can restore the TXT and verify again within the claim TTL.
      db.query(
        `UPDATE service_domains
         SET verification_status = 'pending', verified_at = NULL,
             ssl_status = 'pending', created_at = ?, updated_at = ?
         WHERE id = ? AND verification_status = 'verified'`,
      ).run(now, now, row.id);
      throw new Error(`Bản ghi TXT _micahost-verify.${row.domain} không còn chứa mã xác minh nên tên miền đã chuyển về chờ xác minh. Hãy thêm lại bản ghi rồi xác minh lại.`);
    }
    throw new Error(`Bản ghi TXT _micahost-verify.${row.domain} chưa chứa mã xác minh đúng. Hãy thêm bản ghi rồi thử lại sau vài phút.`);
  }
  const claim = db.transaction(() => {
    const current = db.query<{ id: string; account_id: number; domain: string; verification_status: string; verification_token: string }, [string]>(
      'SELECT id, account_id, domain, verification_status, verification_token FROM service_domains WHERE id = ?',
    ).get(row.id);
    if (!current || current.account_id !== input.accountId
      || current.domain !== row.domain
      || current.verification_token !== row.verification_token) {
      throw new Error('Tên miền không còn tồn tại hoặc đã thay đổi trong lúc xác minh. Hãy tải lại trang.');
    }
    const otherVerified = db.query<{ id: string }, [string, string]>(
      "SELECT id FROM service_domains WHERE domain = ? AND verification_status = 'verified' AND id <> ?",
    ).get(row.domain, row.id);
    if (otherVerified) throw new Error('Tên miền này đã được tài khoản khác xác minh trước.');
    const updated = db.query(
      "UPDATE service_domains SET verification_status = 'verified', verified_at = ?, updated_at = ? WHERE id = ?",
    ).run(now, now, row.id);
    if (updated.changes !== 1) {
      throw new Error('Tên miền không còn tồn tại hoặc đã thay đổi trong lúc xác minh. Hãy tải lại trang.');
    }
    // First verified wins: competing pending claims are removed — only
    // after our own claim update actually landed.
    db.query(
      "DELETE FROM service_domains WHERE domain = ? AND verification_status = 'pending' AND id <> ?",
    ).run(row.domain, row.id);
  });
  claim.immediate();
  const result = listServiceDomains(input.accountId).find((d) => d.id === row.id);
  if (!result) throw new Error('Không tìm thấy tên miền.');
  return result;
}

/**
 * M13 scheduler hook: re-verify stale verified domains (bounded batch).
 * Returns how many were downgraded for missing TXT.
 */
export async function reverifyStaleServiceDomains(
  now = Date.now(),
  resolveTxtRecords: (hostname: string) => Promise<string[][]> = (hostname) => resolveTxt(hostname),
  limit = 20,
): Promise<number> {
  const db = ensureDomainColumns();
  const stale = db.query<{ id: string; account_id: number }, [number, number]>(
    `SELECT id, account_id FROM service_domains
     WHERE verification_status = 'verified'
       AND (verified_at IS NULL OR verified_at < ?)
     ORDER BY verified_at ASC LIMIT ?`,
  ).all(now - DOMAIN_REVERIFY_AFTER_MS, Math.max(1, Math.min(100, limit)));
  let downgraded = 0;
  for (const row of stale) {
    try {
      await verifyServiceDomain({ id: row.id, accountId: row.account_id }, resolveTxtRecords, now);
    } catch {
      const after = db.query<{ verification_status: string }, [string]>(
        'SELECT verification_status FROM service_domains WHERE id = ?',
      ).get(row.id);
      if (after?.verification_status === 'pending') downgraded += 1;
    }
  }
  return downgraded;
}
