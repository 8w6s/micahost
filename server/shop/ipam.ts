import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { database } from '../accounts';
import { listLocations } from '../shop';
import { ensureSearchFoldFunction, foldedLikeContains } from '../search-fold';
import { clampLimit, clampOffset } from '../pagination';

/** Canonical IP spelling: IPv6 compressed/lowercase via URL parsing,
 *  IPv4 unchanged. One address must have exactly one stored form or
 *  uniqueness checks (lower(ip_address) indexes, pool lookups) can be
 *  bypassed with an alternate spelling (lifecycle đợt 23, M2). */
export function canonicalIpAddress(value: string): string {
  const clean = (value ?? '').trim();
  if (!clean) return '';
  if (isIP(clean) === 6) {
    try { return new URL(`http://[${clean}]`).hostname.replace(/^\[|\]$/g, ''); }
    catch { return clean.toLowerCase(); }
  }
  return clean;
}

/** RFC1918 private IPv4 (NAT-internal addresses repeat across nodes). */
export function isPrivateIpv4(value: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec((value ?? '').trim());
  if (!match) return false;
  const [a, b] = [Number(match[1]), Number(match[2])];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** Lifecycle đợt 23: an IP with a pending resource-cleanup job is
 *  quarantined — the old VM/container may still hold it, so it must
 *  not be handed to another service until cleanup completes. */
export function ipHasPendingCleanup(
  db: ReturnType<typeof database>, ipAddress: string, exceptServiceId?: string,
): boolean {
  const clean = canonicalIpAddress(ipAddress);
  if (!clean) return false;
  try {
    return Boolean(db.query<{ id: string }, [string, string | null, string | null]>(
      `SELECT id FROM resource_cleanup_jobs
        WHERE status = 'pending' AND ip_address IS NOT NULL AND LOWER(ip_address) = LOWER(?)
          AND (? IS NULL OR service_id IS NULL OR service_id <> ?)
        LIMIT 1`,
    ).get(clean, exceptServiceId ?? null, exceptServiceId ?? null));
  } catch (error) {
    /* Round11: only a genuinely absent cleanup table (pre-feature DB)
       means "no quarantine". Any other DB failure must fail closed —
       handing a quarantined IP to a new service while the old VM may
       still hold it is an address collision. */
    if (error instanceof Error && /no such table/i.test(error.message)) return false;
    return true;
  }
}

const pendingCleanupIpExclusion = `NOT EXISTS (
      SELECT 1 FROM resource_cleanup_jobs c
      WHERE c.status = 'pending' AND c.ip_address IS NOT NULL
        AND LOWER(c.ip_address) = LOWER(ip_pool.ip_address))`;

export interface IpPoolRow {
  id: string;
  ip_address: string;
  cidr_prefix: number;
  gateway: string;
  node: string;
  location: string;
  bridge: string;
  status: 'available' | 'assigned' | 'reserved';
  service_id: string | null;
  notes: string;
  created_at: number;
  updated_at: number;
  service_name?: string | null;
  service_email?: string | null;
  service_hostname?: string | null;
}

export function listIpPool(filters?: {
  status?: string; location?: string; query?: string;
  limit?: number; offset?: number;
}): IpPoolRow[] {
  /* Đợt 24: filter + LIMIT in SQL. The old version loaded the whole
     pool (with joins) and filtered in JS on every admin/export hit. */
  const db = database();
  const where: string[] = [];
  const params: Array<string | number> = [];
  const statusFilter = (filters?.status ?? '').trim();
  const locFilter = (filters?.location ?? '').trim();
  if (statusFilter && statusFilter !== 'all') {
    where.push('ip.status = ?');
    params.push(statusFilter);
  }
  if (locFilter && locFilter !== 'all') {
    where.push('ip.location = ?');
    params.push(locFilter);
  }
  if (filters?.query?.trim()) {
    ensureSearchFoldFunction(db);
    const like = foldedLikeContains(filters.query);
    where.push(`(mica_fold(ip.ip_address) LIKE ? ESCAPE '\\'
      OR mica_fold(ip.gateway) LIKE ? ESCAPE '\\'
      OR mica_fold(ip.node) LIKE ? ESCAPE '\\'
      OR mica_fold(ip.location) LIKE ? ESCAPE '\\'
      OR mica_fold(COALESCE(a.email, '')) LIKE ? ESCAPE '\\'
      OR mica_fold(COALESCE(s.hostname, '')) LIKE ? ESCAPE '\\'
      OR mica_fold(ip.notes) LIKE ? ESCAPE '\\')`);
    params.push(like, like, like, like, like, like, like);
  }
  params.push(clampLimit(filters?.limit ?? 1000, 1000, 5000),
    clampOffset(filters?.offset ?? 0));
  const rows = db.query<IpPoolRow, Array<string | number>>(`
    SELECT ip.*, s.product_name AS service_name, s.hostname AS service_hostname, a.email AS service_email
    FROM ip_pool ip
    LEFT JOIN services s ON s.id = ip.service_id
    LEFT JOIN accounts a ON a.id = s.account_id
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY
      CASE ip.status WHEN 'available' THEN 0 WHEN 'assigned' THEN 1 ELSE 2 END,
      ip.location ASC,
      ip.ip_address ASC
    LIMIT ? OFFSET ?
  `).all(...params);
  // Round7: SQL text order puts 10.0.0.100 before 10.0.0.2; sort
  // numerically within the status/location groups SQL established.
  const ipNum = (ip: string) => ip.split('.').reduce(
    (acc, part) => acc * 256 + (Number.parseInt(part, 10) || 0), 0);
  const statusRank = (row: IpPoolRow) =>
    row.status === 'available' ? 0 : row.status === 'assigned' ? 1 : 2;
  return rows.sort((a, b) =>
    statusRank(a) - statusRank(b)
    || a.location.localeCompare(b.location)
    || ipNum(a.ip_address) - ipNum(b.ip_address)
    || a.ip_address.localeCompare(b.ip_address));
}

export function getIpPoolEntry(id: string): IpPoolRow | null {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  return database().query<IpPoolRow, [string]>('SELECT * FROM ip_pool WHERE id = ?').get(id) ?? null;
}

function defaultGatewayForIp(ip: string): string {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!parts) return '';
  return `${parts[1]}.${parts[2]}.${parts[3]}.1`;
}

function parseIpRangeTokens(rawInput: string, fallbackPrefix = 24): Array<{ ip: string; prefix: number }> {
  const tokens = rawInput
    .split(/[\r\n,;]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  if (!tokens.length) throw new Error('Vui lòng nhập ít nhất một địa chỉ IP hoặc dải IPv4.');

  const out: Array<{ ip: string; prefix: number }> = [];
  const seen = new Set<string>();

  for (const token of tokens) {
    const rangeMatch = /^(\d{1,3}\.\d{1,3}\.\d{1,3})\.(\d{1,3})\s*-\s*(?:(\d{1,3}\.\d{1,3}\.\d{1,3})\.)?(\d{1,3})$/.exec(token);
    if (rangeMatch) {
      const prefixA = rangeMatch[1];
      if (isIP(`${prefixA}.0`) !== 4) {
        throw new Error(`Địa chỉ IPv4 không hợp lệ: ${prefixA}.0`);
      }
      const start = Number(rangeMatch[2]);
      const prefixB = rangeMatch[3] || prefixA;
      const end = Number(rangeMatch[4]);
      if (prefixA !== prefixB) {
        throw new Error(`Dải IP phải thuộc cùng subnet /24: ${token}`);
      }
      if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > 254 || start > end) {
        throw new Error(`Khoảng cuối dải IP không hợp lệ (1-254): ${token}`);
      }
      if (out.length + (end - start + 1) > 256) {
        throw new Error('Chỉ nhập tối đa 256 địa chỉ IP mỗi lần.');
      }
      for (let last = start; last <= end; last++) {
        const ip = `${prefixA}.${last}`;
        if (isIP(ip) !== 4) throw new Error(`Địa chỉ IPv4 không hợp lệ: ${ip}`);
        if (!seen.has(ip)) {
          seen.add(ip);
          out.push({ ip, prefix: Math.min(32, Math.max(8, fallbackPrefix)) });
        }
      }
      continue;
    }

    const [addrPart, prefixPart] = token.split('/');
    const addr = (addrPart ?? '').trim();
    const version = isIP(addr);
    if (version === 0) throw new Error(`Địa chỉ IP không hợp lệ: ${token}`);
    const maxPrefix = version === 6 ? 128 : 32;
    const prefix = prefixPart !== undefined
      ? Number(prefixPart)
      : (version === 6 && fallbackPrefix <= 32 ? 64 : fallbackPrefix);
    if (!Number.isInteger(prefix) || prefix < 8 || prefix > maxPrefix) {
      throw new Error(`CIDR prefix không hợp lệ: ${token}`);
    }
    if (out.length + 1 > 256) throw new Error('Chỉ nhập tối đa 256 địa chỉ IP mỗi lần.');
    const canonical = canonicalIpAddress(addr);
    if (!seen.has(canonical)) {
      seen.add(canonical);
      out.push({ ip: canonical, prefix });
    }
  }
  return out;
}

export function addIpPoolBatch(
  input: {
    ipInput: string;
    cidrPrefix?: number;
    gateway?: string;
    node?: string;
    location?: string;
    bridge?: string;
    status?: 'available' | 'reserved';
    notes?: string;
  },
  _adminId?: number | null,
) {
  const cidrRaw = input.cidrPrefix ? Math.trunc(Number(input.cidrPrefix)) : 24;
  if (!Number.isInteger(cidrRaw) || cidrRaw < 8 || cidrRaw > 128) {
    throw new Error('Prefix CIDR phải từ 8 đến 128.');
  }
  const gateway = canonicalIpAddress(input.gateway ?? '');
  if (gateway && isIP(gateway) === 0) throw new Error('Địa chỉ Gateway không hợp lệ.');
  const node = (input.node ?? '').trim().toLowerCase().slice(0, 64);
  if (/[\r\n<>]/.test(node)) throw new Error('Tên Node không hợp lệ.');
  const location = (input.location ?? '').trim().slice(0, 60);
  const db = database();
  if (location && !listLocations().includes(location)) {
    throw new Error('Vị trí máy chủ không tồn tại.');
  }
  const bridge = (input.bridge ?? '').trim().slice(0, 32) || 'vmbr0';
  if (!/^[a-z0-9_.-]{1,32}$/i.test(bridge)) throw new Error('Tên Bridge mạng không hợp lệ.');
  const status: 'available' | 'reserved' = input.status === 'reserved' ? 'reserved' : 'available';
  const notes = (input.notes ?? '').trim().slice(0, 160);
  if (/[\r\n<>]/.test(notes)) throw new Error('Ghi chú chứa ký tự không hợp lệ.');

  const parsed = parseIpRangeTokens(input.ipInput, cidrRaw);
  const now = Date.now();
  const stmt = db.query(`
    INSERT OR IGNORE INTO ip_pool
      (id, ip_address, cidr_prefix, gateway, node, location, bridge, status, service_id, notes, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
  `);

  let added = 0;
  const run = db.transaction(() => {
    for (const item of parsed) {
      const itemGateway = gateway || (isIP(item.ip) === 4 ? defaultGatewayForIp(item.ip) : '');
      const res = stmt.run(randomUUID(), item.ip, item.prefix, itemGateway, node, location, bridge, status, notes, now, now);
      if (res.changes > 0) added++;
    }
  });
  run.immediate();

  return { added, skipped: parsed.length - added, totalRequested: parsed.length };
}

export function updateIpPoolEntry(
  id: string,
  input: {
    status?: 'available' | 'reserved';
    gateway?: string;
    cidrPrefix?: number;
    node?: string;
    location?: string;
    bridge?: string;
    notes?: string;
  },
) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error('IP không hợp lệ.');
  const db = database();
  const existing = db.query<IpPoolRow, [string]>('SELECT * FROM ip_pool WHERE id = ?').get(id);
  if (!existing) throw new Error('Không tìm thấy địa chỉ IP.');

  const nextGateway = input.gateway !== undefined ? canonicalIpAddress(input.gateway) : existing.gateway;
  if (nextGateway && isIP(nextGateway) === 0) throw new Error('Gateway không hợp lệ.');
  const nextPrefix = input.cidrPrefix !== undefined ? Math.trunc(Number(input.cidrPrefix)) : existing.cidr_prefix;
  if (!Number.isInteger(nextPrefix) || nextPrefix < 8 || nextPrefix > 128) throw new Error('Prefix CIDR không hợp lệ.');
  const nextNode = input.node !== undefined ? input.node.trim().toLowerCase().slice(0, 64) : existing.node;
  const nextLoc = input.location !== undefined ? input.location.trim().slice(0, 60) : existing.location;
  const nextBridge = input.bridge !== undefined ? (input.bridge.trim().slice(0, 32) || 'vmbr0') : existing.bridge;
  const nextNotes = input.notes !== undefined ? input.notes.trim().slice(0, 160) : existing.notes;
  // Omitting status must preserve it: editing notes of an assigned
  // IP used to silently free it back to the pool.
  const requestedStatus = input.status ?? existing.status;

  const run = db.transaction(() => {
    const fresh = db.query<IpPoolRow, [string]>('SELECT * FROM ip_pool WHERE id = ?').get(id);
    if (!fresh || fresh.status !== existing.status || fresh.service_id !== existing.service_id) {
      throw new Error('IP vừa thay đổi trạng thái; hãy tải lại trước khi sửa.');
    }
    if (existing.status === 'assigned' && existing.service_id) {
      /* An IP still attached to a live service must not be freed in the
         pool while the service keeps using it — that makes it
         reassignable to another service (duplicate IP). The service's
         IP must be changed/terminated first, which clears both sides. */
      const svc = db.query<{ status: string; ip_address: string | null }, [string]>(
        'SELECT status, ip_address FROM services WHERE id = ?',
      ).get(existing.service_id);
      if (svc && svc.status !== 'terminated' && svc.ip_address === existing.ip_address) {
        throw new Error('IP đang được máy chủ sử dụng. Hãy đổi IP của máy chủ hoặc chấm dứt dịch vụ trước khi thu hồi IP về kho.');
      }
    }
    if (requestedStatus === 'available' && existing.status !== 'available'
      && ipHasPendingCleanup(db, existing.ip_address)) {
      // Quarantine: the terminated VM/container may still hold this
      // IP; freeing it now could hand it to another customer early.
      throw new Error('IP đang chờ dọn tài nguyên của dịch vụ đã chấm dứt; chưa thể thu hồi về kho.');
    }
    if (existing.status === 'assigned' && requestedStatus !== 'available') {
      throw new Error('Hãy thu hồi IP về Trống trước khi chuyển sang Giữ chỗ.');
    }
    const nextServiceId = requestedStatus === 'available' ? null
      : requestedStatus === 'assigned' ? existing.service_id : null;
    db.query(`
      UPDATE ip_pool
      SET status = ?, service_id = ?, gateway = ?, cidr_prefix = ?, node = ?, location = ?, bridge = ?, notes = ?, updated_at = ?
      WHERE id = ?
    `).run(requestedStatus, nextServiceId, nextGateway, nextPrefix, nextNode, nextLoc, nextBridge, nextNotes, Date.now(), id);
  });
  run.immediate();
}

export function deleteIpPoolEntry(id: string) {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error('IP không hợp lệ.');
  const db = database();
  const run = db.transaction(() => {
    const row = db.query<{ status: string; service_id: string | null; svc_status: string | null }, [string]>(`
      SELECT ip.status, ip.service_id, s.status AS svc_status
      FROM ip_pool ip LEFT JOIN services s ON s.id = ip.service_id
      WHERE ip.id = ?
    `).get(id);
    if (!row) throw new Error('Không tìm thấy địa chỉ IP.');
    if (row.status === 'assigned' && row.service_id && row.svc_status && row.svc_status !== 'terminated') {
      throw new Error('Không thể xóa IP đang gắn với máy chủ hoạt động. Hãy đổi hoặc thu hồi IP trước.');
    }
    const ipRow = db.query<{ ip_address: string }, [string]>(
      'SELECT ip_address FROM ip_pool WHERE id = ?',).get(id);
    if (ipRow && ipHasPendingCleanup(db, ipRow.ip_address)) {
      throw new Error('IP đang chờ dọn tài nguyên của dịch vụ đã chấm dứt; chưa thể xóa khỏi kho.');
    }
    db.query('DELETE FROM ip_pool WHERE id = ?').run(id);
  });
  run.immediate();
}

export function syncServiceIpAssignment(
  db: ReturnType<typeof database>,
  serviceId: string,
  ipAddress: string | null,
  meta?: { location?: string; node?: string | null; bridge?: string | null },
) {
  const cleanIp = canonicalIpAddress(ipAddress ?? '');
  const now = Date.now();
  // Freeing must never release a quarantined IP (pending cleanup):
  // the sweep marks the job done first, then calls this to release.
  if (cleanIp) {
    db.query(`UPDATE ip_pool SET status = 'available', service_id = NULL, updated_at = ?
      WHERE service_id = ? AND LOWER(ip_address) <> LOWER(?) AND ${pendingCleanupIpExclusion}`)
      .run(now, serviceId, cleanIp);
  } else {
    db.query(`UPDATE ip_pool SET status = 'available', service_id = NULL, updated_at = ?
      WHERE service_id = ? AND ${pendingCleanupIpExclusion}`)
      .run(now, serviceId);
    return;
  }
  if (ipHasPendingCleanup(db, cleanIp, serviceId)) {
    throw new Error(`Địa chỉ IP ${cleanIp} đang chờ dọn tài nguyên của dịch vụ khác.`);
  }

  const version = isIP(cleanIp);
  if (version === 0) return;
  const existing = db.query<{ id: string; status: string; service_id: string | null }, [string]>(
    'SELECT id, status, service_id FROM ip_pool WHERE LOWER(ip_address) = LOWER(?)',
  ).get(cleanIp);
  const dupService = db.query<{ id: string }, [string, string]>(
    "SELECT id FROM services WHERE LOWER(ip_address) = LOWER(?) AND id <> ? AND status <> 'terminated' LIMIT 1",
  ).get(cleanIp, serviceId);
  if (dupService) throw new Error(`Địa chỉ IP ${cleanIp} đang được gán cho máy chủ khác.`);
  if (existing) {
    if (existing.status === 'reserved' && existing.service_id !== serviceId) {
      throw new Error(`Địa chỉ IP ${cleanIp} đang được giữ chỗ (reserved).`);
    }
    if (existing.service_id && existing.service_id !== serviceId) {
      const owner = db.query<{ status: string }, [string]>(
        'SELECT status FROM services WHERE id = ?',
      ).get(existing.service_id);
      if (owner && owner.status !== 'terminated') {
        throw new Error(`Địa chỉ IP ${cleanIp} đang được gán cho máy chủ khác.`);
      }
    }
    db.query("UPDATE ip_pool SET status = 'assigned', service_id = ?, updated_at = ? WHERE id = ?")
      .run(serviceId, now, existing.id);
    return;
  }
  const prefix = version === 6 ? 64 : 24;
  const gateway = version === 4 ? defaultGatewayForIp(cleanIp) : '';
  db.query(`
    INSERT OR IGNORE INTO ip_pool
      (id, ip_address, cidr_prefix, gateway, node, location, bridge, status, service_id, notes, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'assigned', ?, 'Đồng bộ khi gán máy chủ', ?, ?)
  `).run(randomUUID(), cleanIp, prefix, gateway, (meta?.node ?? '').trim().toLowerCase(), (meta?.location ?? '').trim(), (meta?.bridge ?? 'vmbr0').trim() || 'vmbr0', serviceId, now, now);
}

export function pickAvailableIpFromPool(
  db: ReturnType<typeof database>,
  opts: { node?: string | null; location?: string | null; preferredIpId?: string | null; preferredIpAddress?: string | null },
): IpPoolRow | null {
  const prefId = (opts.preferredIpId ?? '').trim();
  const prefIp = canonicalIpAddress(opts.preferredIpAddress ?? '');

  if (prefId && /^[0-9a-f-]{36}$/i.test(prefId)) {
    const picked = db.query<IpPoolRow, [string]>(
      `SELECT * FROM ip_pool WHERE id = ? AND status = 'available' AND ${pendingCleanupIpExclusion}`,
    ).get(prefId) ?? null;
    if (!picked) throw new Error('IP đã chọn không còn trống hoặc không tồn tại trong Kho IP.');
    const wantNode = (opts.node ?? '').trim();
    const wantLoc = (opts.location ?? '').trim();
    if (picked.node && wantNode && picked.node !== wantNode) {
      throw new Error(`IP đã chọn thuộc node ${picked.node}, khác node của máy chủ (${wantNode}).`);
    }
    if (picked.location && wantLoc && picked.location.trim().toLowerCase() !== wantLoc.toLowerCase()) {
      throw new Error('IP đã chọn không cùng vị trí với dịch vụ.');
    }
    return picked;
  }
  if (prefIp && isIP(prefIp) !== 0) {
    return db.query<IpPoolRow, [string]>(
      `SELECT * FROM ip_pool WHERE LOWER(ip_address) = LOWER(?) AND status = 'available' AND ${pendingCleanupIpExclusion}`,
    ).get(prefIp) ?? null;
  }
  const node = (opts.node ?? '').trim().toLowerCase();
  const loc = (opts.location ?? '').trim();
  /* Location/node are hard filters, not ordering preferences: an IP from
     another location/node usually does not route on this host. Pool rows
     with blank location/node are wildcards the admin left unscoped. */
  return db.query<IpPoolRow, [string, string, string, string, string, string, string, string]>(`
    SELECT * FROM ip_pool
    WHERE status = 'available'
      AND ${pendingCleanupIpExclusion}
      AND (? = '' OR location = '' OR location = ?)
      AND (? = '' OR LOWER(node) = ? OR node = '')
    ORDER BY
      CASE WHEN location = ? AND LOWER(node) = ? THEN 0
           WHEN location = ? THEN 1
           WHEN LOWER(node) = ? THEN 2
           ELSE 3 END,
      created_at ASC,
      ip_address ASC
    LIMIT 1
  `).get(loc, loc, node, node, loc, node, loc, node) ?? null;
}

export function allocateIpFromPool(
  db: ReturnType<typeof database>,
  opts: { serviceId: string; node?: string | null; location?: string | null; preferredIpId?: string | null; preferredIpAddress?: string | null },
): IpPoolRow | null {
  const now = Date.now();
  // Losing the CAS race for one IP must try the next free IP instead
  // of reporting an empty pool while addresses remain.
  for (let attempt = 0; attempt < 8; attempt++) {
    const picked = pickAvailableIpFromPool(db, opts);
    if (!picked) return null;
    const updated = db.query(
      `UPDATE ip_pool SET status = 'assigned', service_id = ?, updated_at = ?
        WHERE id = ? AND status = 'available' AND ${pendingCleanupIpExclusion}`)
      .run(opts.serviceId, now, picked.id);
    if (updated.changes === 1) {
      return { ...picked, status: 'assigned', service_id: opts.serviceId, updated_at: now };
    }
    if (opts.preferredIpId || opts.preferredIpAddress) return null;
  }
  return null;
}
