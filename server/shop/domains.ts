import { randomBytes, randomUUID } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';
import { domainToASCII } from 'node:url';
import { gameDomain } from './subdomain';
import { database } from '../accounts';
import { recordAdminAudit } from './coupons-audit';
import { RateLimiter } from '../rate-limit';
import { clampLimit, clampOffset } from '../pagination';

export const MAX_DOMAINS_PER_ACCOUNT = 20;
export const MAX_DOMAINS_PER_SERVICE = 10;
/** Unverified claims expire so squatting a domain you do not own cannot
 *  block its owner forever. */
export const DOMAIN_CLAIM_TTL_MS = 48 * 60 * 60 * 1000;
/** M13: verified domains are re-checked after this age; TXT gone = release. */
export const DOMAIN_REVERIFY_AFTER_MS = 30 * 86_400_000;
/** Round5: a TXT lookup against a customer-controlled authoritative
 *  server must be time-bounded — resolveTxt has no timeout, so one
 *  slow zone held the customer request and, sequentially, the whole
 *  billing-scheduler reverify batch. Timeout = transient (verified
 *  state kept), never a downgrade. */
export const DOMAIN_VERIFY_TIMEOUT_MS = 5_000;
/** verified_at further than this in the future is clock/DB corruption,
 *  not freshness: it would otherwise stay "fresh" forever. */
const DOMAIN_VERIFIED_FUTURE_SKEW_MS = 5 * 60_000;

export function isFreshDomainVerification(
  verifiedAt: number | null | undefined, now = Date.now(),
): boolean {
  return verifiedAt != null
    && verifiedAt <= now + DOMAIN_VERIFIED_FUTURE_SKEW_MS
    && now - verifiedAt < DOMAIN_REVERIFY_AFTER_MS;
}

const RESERVED_DOMAIN_SUFFIXES = [
  // Hunt74: micahost.space is the live shop domain (comp41) and the game
  // subdomain base may live under it — both were claimable as "custom".
  'micahost.space', 'micahost.vn', 'micahost.local', 'localhost',
  'example.com', 'example.net', 'example.org', 'invalid', 'test',
  'internal', 'local',
];

/** Reserved suffixes also cover the configured shop origin and game
 *  subdomain base, whatever domain the operator actually runs on. */
function reservedDomainSuffixes(): string[] {
  const suffixes = [...RESERVED_DOMAIN_SUFFIXES];
  try {
    const origin = new URL(process.env.MICAHOST_ORIGIN ?? '');
    if (origin.hostname) suffixes.push(origin.hostname.toLowerCase());
  } catch { /* unset/invalid origin: static list still applies */ }
  const game = gameDomain();
  if (game) suffixes.push(game);
  return suffixes;
}

function isReservedCustomDomain(domain: string): boolean {
  if (reservedDomainSuffixes().some((suffix) => domain === suffix || domain.endsWith(`.${suffix}`))) {
    return true;
  }
  /* Round5: lookalike registrable labels (micahost-login.com,
     login-micahost.vn) get verified routing + an HTTPS-active badge
     from us — brand impersonation, not a customer alias. The
     operator's own micahost.* names are already reserved above. */
  return domain.split('.').some((label) => label.includes('micahost'));
}

/**
 * Hunt74 normalization: accept a pasted URL, trailing dot and IDN
 * (stored as punycode so TXT/unique checks compare one form), but
 * reject an explicit port/userinfo/wildcard instead of silently
 * dropping them — the target port is its own field.
 */
export function normalizeCustomDomain(raw: string): string {
  let value = String(raw ?? '').trim().toLowerCase().replace(/^https?:\/\//, '');
  value = value.replace(/[/?#].*$/, '').replace(/\.$/, '');
  if (!value || /[:@*\s_]/.test(value)) {
    throw new Error('Tên miền không hợp lệ: chỉ nhập tên miền (ví dụ app.ten-mien-cua-ban.vn), không kèm cổng, tài khoản hay dấu *. Cổng đích nhập ở ô riêng.');
  }
  const ascii = domainToASCII(value);
  if (!ascii || !/^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(ascii)) {
    throw new Error('Tên miền không hợp lệ (ví dụ: app.ten-mien-cua-ban.vn).');
  }
  return ascii;
}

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
  22, 23, 25, 53, 111, 135, 139, 445, 1883, 2049, 2181, 2375, 2376, 2377,
  2379, 2380, 3001, 3306, 3389, 4321, 4369, 4789, 5060, 5432, 5601, 5672, 5900, 5901,
  5902, 5903, 5985, 5986, 6379, 6443, 7000, 7001, 7077, 7946, 8006, 8086,
  8200, 8443, 8500, 8883, 9000, 9042, 9090, 9100, 9200, 9300, 9418, 9443, 9710, 10000,
  10250, 10255, 10256, 11211, 11434, 15672, 25575, 27017, 33060,
]);

/* Round5: 3001/4321 are the panel API/web processes — on a single-host
   deploy the service IP is the panel host, so a custom-domain vhost to
   :3001 would expose every API route around Caddy's path allowlist,
   and :4321 bypasses its headers/log redaction. Configured panel/wake
   ports are blocked too, whatever the operator moved them to. */
export function isBlockedDomainTargetPort(
  port: number, env: Record<string, string | undefined> = process.env,
): boolean {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return true;
  if (BLOCKED_DOMAIN_TARGET_PORTS.has(port)) return true;
  if (port < 1024 && port !== 80 && port !== 443) return true;
  const envPorts = ['PORT', 'MICAHOST_API_PORT', 'MICAHOST_WAKE_PROXY_PORT', 'MICAHOST_WAKE_NODE_PORT']
    .map((key) => Number(env[key]))
    .filter((value) => Number.isInteger(value) && value >= 1 && value <= 65_535);
  if (envPorts.includes(port)) return true;
  const wakeMode = (env.MICAHOST_WAKE_MODE ?? '').trim().toLowerCase();
  if ((wakeMode === 'node' || wakeMode === 'panel') && port === 25565
    && !env.MICAHOST_WAKE_NODE_PORT && !env.MICAHOST_WAKE_PROXY_PORT) return true;
  return false;
}

interface DomainTargetService {
  id: string;
  infra_node_id?: string | null;
  ip_address?: string | null;
  nat_port_start?: number | null;
  nat_port_end?: number | null;
}

/** Round5: on a shared host the target port IS the tenant selector.
 *  A NAT service may only target its own allocated range, and no
 *  domain may target another live service's published/SSH/NAT port on
 *  the same node/IP (that routes the domain at a neighbour tenant,
 *  bypassing that service's billing/suspension state). */
function domainTargetConflict(
  db: ReturnType<typeof database>, service: DomainTargetService, port: number,
): string | null {
  const natStart = service.nat_port_start ?? null;
  const natEnd = service.nat_port_end ?? null;
  if (natStart !== null && natEnd !== null && natEnd >= natStart
    && (port < natStart || port > natEnd)) {
    return `Dịch vụ NAT chỉ nhận cổng đích trong dải được cấp ${natStart}-${natEnd}.`;
  }
  const other = db.query<{ id: string }, [string, string | null, string, number, number, number]>(`
    SELECT id FROM services
    WHERE id <> ? AND status <> 'terminated'
      AND ((infra_node_id IS NOT NULL AND infra_node_id = ?)
        OR (ip_address IS NOT NULL AND ip_address <> '' AND ip_address = ?))
      AND (published_host_port = ? OR ssh_port = ?
        OR (nat_port_start IS NOT NULL AND nat_port_end IS NOT NULL
          AND ? BETWEEN nat_port_start AND nat_port_end))
    LIMIT 1`).get(service.id, service.infra_node_id ?? null,
    service.ip_address ?? '', port, port, port);
  return other
    ? 'Cổng đích đang thuộc một dịch vụ khác trên cùng máy chủ; hãy dùng cổng ứng dụng của chính dịch vụ này.'
    : null;
}

export interface ServiceDomainRow {
  id: string;
  service_id: string;
  account_id: number;
  customer_email: string;
  service_label: string;
  ip_address: string;
  service_status?: string | null;
  service_expires_at?: number | null;
  service_account_id?: number | null;
  service_panel_type?: string | null;
  service_infra_node_id?: string | null;
  service_nat_port_start?: number | null;
  service_nat_port_end?: number | null;
  domain: string;
  target_port: number;
  ssl_status: 'pending' | 'active' | 'error';
  verification_status?: 'pending' | 'verified';
  verification_token?: string;
  verified_at?: number | null;
  created_at: number;
  updated_at: number;
}

export function listServiceDomains(
  accountId?: number,
  opts: { limit?: number; offset?: number } = {},
): ServiceDomainRow[] {
  const db = ensureDomainColumns();
  sweepExpiredDomainClaims(db);
  const baseSql = `
    SELECT d.*, a.email AS customer_email,
           COALESCE(NULLIF(s.display_name, ''), NULLIF(s.hostname, ''), o.product_name, d.service_id) AS service_label,
           COALESCE(s.ip_address, '') AS ip_address,
           s.status AS service_status, s.expires_at AS service_expires_at,
           s.account_id AS service_account_id, s.panel_type AS service_panel_type,
           s.infra_node_id AS service_infra_node_id,
           s.nat_port_start AS service_nat_port_start,
           s.nat_port_end AS service_nat_port_end
    FROM service_domains d
    JOIN accounts a ON a.id = d.account_id
    LEFT JOIN services s ON s.id = d.service_id
    LEFT JOIN orders o ON o.id = s.order_id
  `;
  /* Đợt 24: bounded list (account view 200, admin global 500 by
     default; routing passes an explicit larger cap). */
  const safeLimit = clampLimit(opts.limit ?? (typeof accountId === 'number' ? 200 : 500),
    typeof accountId === 'number' ? 200 : 500, 5000);
  const safeOffset = clampOffset(opts.offset ?? 0);
  const rows = typeof accountId === 'number'
    ? db.query<ServiceDomainRow, [number, number, number]>(`${baseSql} WHERE d.account_id = ? ORDER BY d.created_at DESC LIMIT ? OFFSET ?`).all(accountId, safeLimit, safeOffset)
    : db.query<ServiceDomainRow, [number, number]>(`${baseSql} ORDER BY d.created_at DESC LIMIT ? OFFSET ?`).all(safeLimit, safeOffset);
  // Hunt74: d.* carried the verification token to every list consumer.
  // Only the owning customer with a pending claim needs it (to publish
  // the TXT); admin lists and verified rows never expose it.
  return rows.map((row) => ({
    ...row,
    verification_token: typeof accountId === 'number' && row.verification_status === 'pending'
      ? row.verification_token : '',
  }));
}

/** Only freshly verified domains on a live, owner-matched service may be
 *  routed; pending claims, stale verification (past the 30-day recheck),
 *  suspended/expired services and account-mismatched rows never are. */
export function listRoutableServiceDomains(now = Date.now()): ServiceDomainRow[] {
  const db = ensureDomainColumns();
  return listServiceDomains(undefined, { limit: 5000 }).filter((d) => {
    if (d.verification_status !== 'verified'
      || !isFreshDomainVerification(d.verified_at, now)
      || d.service_status !== 'active'
      || (d.service_expires_at ?? 0) <= now
      || d.service_account_id !== d.account_id) return false;
    /* Round5: legacy/restored rows never passed today's add-time
       gates. A stored wildcard/CRLF/reserved domain or a panel/
       neighbour-tenant target port must not become a vhost just
       because verified_at is fresh. */
    let normalized: string;
    try { normalized = normalizeCustomDomain(d.domain); } catch { return false; }
    if (normalized !== d.domain || isReservedCustomDomain(d.domain)) return false;
    if (isBlockedDomainTargetPort(d.target_port)) return false;
    return domainTargetConflict(db, {
      id: d.service_id,
      infra_node_id: d.service_infra_node_id,
      ip_address: d.ip_address,
      nat_port_start: d.service_nat_port_start,
      nat_port_end: d.service_nat_port_end,
    }, d.target_port) === null;
  });
}

export function addServiceDomain(input: { accountId: number; serviceId: string; domain: string; targetPort: number }): ServiceDomainRow {
  const domain = normalizeCustomDomain(input.domain);
  const port = Number(input.targetPort);
  if (isBlockedDomainTargetPort(port)) {
    throw new Error('Cổng đích (port) không được phép. Hãy dùng cổng ứng dụng như 80, 443, 3000, 8080 hoặc cổng game của dịch vụ.');
  }
  if (isReservedCustomDomain(domain)) {
    throw new Error('Tên miền này thuộc danh sách dành riêng của hệ thống.');
  }
  const db = ensureDomainColumns();
  // M13: caps/dup checks + insert in one immediate transaction so web and
  // API processes cannot both pass the checks and exceed caps.
  const run = db.transaction((): string => {
    sweepExpiredDomainClaims(db);
    const svc = db.query<{
      id: string; account_id: number; status: string; ssh_port: number | null;
      expires_at: number; panel_type: string; infra_node_id: string | null;
      ip_address: string | null; nat_port_start: number | null; nat_port_end: number | null;
    }, [string]>(
      'SELECT id, account_id, status, ssh_port, expires_at, panel_type, infra_node_id, ip_address, nat_port_start, nat_port_end FROM services WHERE id = ?'
    ).get(input.serviceId.trim());
    if (svc?.ssh_port && svc.ssh_port === port) {
      throw new Error('Cổng đích trùng cổng SSH của dịch vụ, không được phép.');
    }
    // Hunt74: FAQ q32 promises an active, unexpired web/app service.
    // Suspended/expired services and game servers (join address is the
    // host:port / free subdomain, HTTPS does not apply) are refused
    // here too, not only hidden in the panel dropdown.
    if (!svc || svc.account_id !== input.accountId || svc.status !== 'active'
      || svc.expires_at <= Date.now()) {
      throw new Error('Dịch vụ không hợp lệ, chưa hoạt động hoặc đã hết hạn.');
    }
    const conflict = domainTargetConflict(db, svc, port);
    if (conflict) throw new Error(conflict);
    if (svc.panel_type === 'game') {
      throw new Error('Tên miền riêng là cho web/ứng dụng HTTP(S). Server game dùng địa chỉ host:cổng hoặc subdomain miễn phí trong panel, không gắn tên miền HTTPS.');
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

export function deleteServiceDomain(input: { id: string; accountId: number; isAdmin: boolean; adminEmail?: string }) {
  const db = ensureDomainColumns();
  // Round7: ownership check + delete + audit in one immediate
  // transaction, so a concurrent verify/SSL-activate cannot interleave
  // between the check and the delete; a double-submit (row already
  // gone) replays success instead of erroring its own first delete.
  const run = db.transaction((): string | null => {
    const row = db.query<{ id: string; account_id: number; domain: string; service_account_id: number | null }, [string]>(
      `SELECT d.id, d.account_id, d.domain, s.account_id AS service_account_id
       FROM service_domains d LEFT JOIN services s ON s.id = d.service_id WHERE d.id = ?`
    ).get(input.id.trim());
    if (!row) return null;
    if (!input.isAdmin && row.account_id !== input.accountId && row.service_account_id !== input.accountId) {
      throw new Error('Không có quyền xóa tên miền này.');
    }
    db.query('DELETE FROM service_domains WHERE id = ?').run(row.id);
    return row.domain;
  });
  const deletedDomain = run.immediate();
  if (deletedDomain !== null && input.isAdmin) {
    recordAdminAudit(input.accountId, 'Xóa yêu cầu tên miền khách', 'domain', deletedDomain, '', input.adminEmail ?? '');
  }
}

export function adminUpdateServiceDomainSsl(input: { id: string; sslStatus: 'pending' | 'active' | 'error'; adminId: number; adminEmail: string }) {
  if (!['pending', 'active', 'error'].includes(input.sslStatus)) throw new Error('Trạng thái SSL không hợp lệ.');
  const db = ensureDomainColumns();
  const row = db.query<{
    id: string; domain: string; target_port: number; service_id: string;
    verification_status: string; verified_at: number | null; account_id: number;
    service_status: string | null; service_expires_at: number | null;
    service_account_id: number | null; service_infra_node_id: string | null;
    service_ip_address: string | null; service_nat_port_start: number | null;
    service_nat_port_end: number | null;
  }, [string]>(
    `SELECT d.id, d.domain, d.target_port, d.service_id, d.verification_status,
            d.verified_at, d.account_id,
            s.status AS service_status, s.expires_at AS service_expires_at,
            s.account_id AS service_account_id,
            s.infra_node_id AS service_infra_node_id,
            s.ip_address AS service_ip_address,
            s.nat_port_start AS service_nat_port_start,
            s.nat_port_end AS service_nat_port_end
     FROM service_domains d LEFT JOIN services s ON s.id = d.service_id WHERE d.id = ?`,
  ).get(input.id.trim());
  if (!row) throw new Error('Không tìm thấy tên miền.');
  // Hunt74: "verified" alone is not enough — a stale (>30d) or legacy
  // null verified_at, or a suspended/expired/mismatched service, must
  // not be markable HTTPS-verified.
  if (input.sslStatus === 'active' && (row.verification_status !== 'verified'
    || !isFreshDomainVerification(row.verified_at))) {
    throw new Error('Tên miền chưa xác minh quyền sở hữu (DNS TXT) hoặc đã quá 30 ngày chưa kiểm tra lại nên chưa thể kích hoạt SSL. Hãy để khách xác minh lại trước.');
  }
  if (input.sslStatus === 'active' && (row.service_status !== 'active'
    || (row.service_expires_at ?? 0) <= Date.now()
    || row.service_account_id !== row.account_id)) {
    throw new Error('Dịch vụ đích không còn hoạt động, đã hết hạn hoặc không khớp tài khoản nên chưa thể kích hoạt SSL.');
  }
  if (input.sslStatus === 'active') {
    /* Round5: same legacy-row recheck as listRoutableServiceDomains —
       marking HTTPS active is the manual routing decision. */
    let normalized = '';
    try { normalized = normalizeCustomDomain(row.domain); } catch { /* refused below */ }
    const conflict = domainTargetConflict(db, {
      id: row.service_id,
      infra_node_id: row.service_infra_node_id,
      ip_address: row.service_ip_address,
      nat_port_start: row.service_nat_port_start,
      nat_port_end: row.service_nat_port_end,
    }, row.target_port);
    if (normalized !== row.domain || isReservedCustomDomain(row.domain)
      || isBlockedDomainTargetPort(row.target_port) || conflict) {
      throw new Error(conflict
        ?? 'Tên miền/cổng đích thuộc danh sách dành riêng hoặc không hợp lệ nên chưa thể kích hoạt SSL.');
    }
  }
  // Round7: claim the transition atomically — re-read the row inside
  // the write transaction so a domain deleted/downgraded or a service
  // suspended after the checks above cannot be marked SSL-active on
  // stale state.
  const run = db.transaction((): boolean => {
    const current = db.query<{
      verification_status: string; verified_at: number | null;
      service_status: string | null; service_expires_at: number | null;
      service_account_id: number | null; account_id: number;
    }, [string]>(
      `SELECT d.verification_status, d.verified_at, d.account_id,
              s.status AS service_status, s.expires_at AS service_expires_at,
              s.account_id AS service_account_id
       FROM service_domains d LEFT JOIN services s ON s.id = d.service_id WHERE d.id = ?`,
    ).get(row.id);
    if (!current) return false;
    if (input.sslStatus === 'active' && (current.verification_status !== 'verified'
      || !isFreshDomainVerification(current.verified_at)
      || current.service_status !== 'active'
      || (current.service_expires_at ?? 0) <= Date.now()
      || current.service_account_id !== current.account_id)) {
      throw new Error('Tên miền/dịch vụ vừa thay đổi nên chưa thể kích hoạt SSL. Tải lại rồi thử lại.');
    }
    db.query('UPDATE service_domains SET ssl_status = ?, updated_at = ? WHERE id = ?')
      .run(input.sslStatus, Date.now(), row.id);
    return true;
  });
  if (!run.immediate()) throw new Error('Không tìm thấy tên miền.');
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
  opts: { internal?: boolean; timeoutMs?: number } = {},
): Promise<ServiceDomainRow> {
  const db = ensureDomainColumns();
  sweepExpiredDomainClaims(db, now);
  const row = db.query<{ id: string; account_id: number; domain: string; verification_status: string; verification_token: string; verified_at: number | null; service_account_id: number | null }, [string]>(
    `SELECT d.id, d.account_id, d.domain, d.verification_status, d.verification_token, d.verified_at,
            s.account_id AS service_account_id
     FROM service_domains d LEFT JOIN services s ON s.id = d.service_id WHERE d.id = ?`,
  ).get(input.id.trim());
  if (!row || row.account_id !== input.accountId || row.service_account_id !== input.accountId) {
    throw new Error('Không tìm thấy tên miền.');
  }
  const freshVerified = row.verification_status === 'verified'
    && isFreshDomainVerification(row.verified_at, now);
  if (freshVerified) {
    return listServiceDomains(input.accountId).find((d) => d.id === row.id)!;
  }
  // Hunt74: no shared/global bucket (rate-limit.ts design rule) — a
  // squatter with pending claims could exhaust the old per-domain
  // global counter and lock the real owner (and the reverify
  // scheduler) out for an hour. The scheduler is internal and does
  // not consume the customer's quota either.
  if (!opts.internal
    && !verifyLimiter.allow(`domain-verify:${input.accountId}:${row.domain}`, 20, 3_600_000)) {
    throw new Error('Xác minh quá nhiều lần, chờ một lúc rồi thử lại.');
  }
  let records: string[][] = [];
  try {
    const timeoutMs = opts.timeoutMs ?? DOMAIN_VERIFY_TIMEOUT_MS;
    records = await Promise.race([
      resolveTxtRecords(`_micahost-verify.${row.domain}`),
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => {
          reject(Object.assign(new Error('DNS TXT lookup timed out'), { code: 'ETIMEOUT' }));
        }, Math.max(1, timeoutMs));
        timer.unref?.();
      }),
    ]);
  } catch (error) {
    // Hunt74: only a definitive NXDOMAIN/no-data answer means the TXT
    // is gone. A transient resolver failure (SERVFAIL/timeout/refused)
    // must never downgrade a verified domain or kill its HTTPS state.
    const code = (error as { code?: string })?.code ?? '';
    if (code !== 'ENOTFOUND' && code !== 'ENODATA') {
      if (row.verification_status === 'verified') {
        // Touch updated_at so the scheduler batch rotates instead of
        // retrying the same unreachable domains every tick.
        db.query("UPDATE service_domains SET updated_at = ? WHERE id = ? AND verification_status = 'verified'")
          .run(now, row.id);
      }
      throw new Error('Chưa tra cứu được DNS lúc này (lỗi tạm thời phía máy chủ DNS). Trạng thái tên miền giữ nguyên, hãy thử lại sau ít phút.');
    }
    records = [];
  }
  /* Cap the work a hostile zone can make us do: the token is 47
     chars, so oversized records can never match. */
  const found = records.slice(0, 100).some((chunks) => {
    const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    return total <= 1024
      && chunks.join('').trim().toLowerCase() === row.verification_token.toLowerCase();
  });
  if (!found) {
    if (row.verification_status === 'verified') {
      // Re-verify failed: release routing, keep the claim pending so the
      // owner can restore the TXT and verify again within the claim TTL.
      // Hunt74: rotate the token on downgrade so a previously
      // published/leaked TXT value cannot re-verify the claim by
      // itself (e.g. after the domain changed hands).
      db.query(
        `UPDATE service_domains
         SET verification_status = 'pending', verified_at = NULL,
             ssl_status = 'pending', created_at = ?, updated_at = ?,
             verification_token = ?
         WHERE id = ? AND verification_status = 'verified'`,
      ).run(now, now, `micahost-verify=${randomBytes(16).toString('hex')}`, row.id);
      throw new Error(`Bản ghi TXT _micahost-verify.${row.domain} không còn chứa mã xác minh nên tên miền đã chuyển về chờ xác minh và mã đã được đổi mới. Hãy thêm bản ghi TXT với mã mới hiện trong panel rồi xác minh lại.`);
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
  const stale = db.query<{ id: string; account_id: number }, [number, number, number]>(
    `SELECT id, account_id FROM service_domains
     WHERE verification_status = 'verified'
       AND (verified_at IS NULL OR verified_at < ? OR verified_at > ?)
     ORDER BY updated_at ASC, verified_at ASC LIMIT ?`,
  ).all(now - DOMAIN_REVERIFY_AFTER_MS, now + DOMAIN_VERIFIED_FUTURE_SKEW_MS,
    Math.max(1, Math.min(100, limit)));
  let downgraded = 0;
  /* Round5: bounded concurrency — one slow authoritative server must
     not head-of-line block the batch (each lookup is also timed out
     in verifyServiceDomain), and unbounded fan-out would hammer DNS. */
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const row = stale[cursor];
      cursor += 1;
      if (!row) return;
      try {
        await verifyServiceDomain({ id: row.id, accountId: row.account_id }, resolveTxtRecords, now, { internal: true });
      } catch {
        const after = db.query<{ verification_status: string }, [string]>(
          'SELECT verification_status FROM service_domains WHERE id = ?',
        ).get(row.id);
        if (after?.verification_status === 'pending') downgraded += 1;
      }
    }
  };
  await Promise.all(Array.from(
    { length: Math.min(4, stale.length) }, () => worker(),
  ));
  return downgraded;
}
