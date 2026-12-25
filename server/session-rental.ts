import { randomBytes, randomUUID } from 'node:crypto';
import { database } from './accounts';
import {
  autoProvisionService,
  isCheckoutAvailable,
  snapshotInvoicePaymentDetails,
  walletTopupProductId,
} from './shop';

/**
 * Thuê server theo buổi + chia tiền nhóm bạn (docs/unique-roadmap.md mục 1).
 *
 * Mô hình:
 * - Host tạo "buổi chơi" từ một gói game đang bật: chọn số giờ (1–12) và số
 *   người chia (1–10, gồm host). Giá buổi cố định tính từ giá tháng của gói.
 * - Host nhận mã mời/link chia sẻ; bạn bè đăng nhập rồi tham gia bằng mã.
 * - Mỗi người trả phần của mình bằng ví, hoặc quét VietQR: QR nạp đúng số
 *   tiền phần chia vào ví qua hoá đơn topup (SePay/manual review như luồng
 *   nạp ví hiện có), hệ thống tự trừ ví khi hoá đơn được xác nhận.
 * - Chủ buổi trả phần của mình là buổi BẬT NGAY (mô hình GamezServers):
 *   thời gian chơi ban đầu tỉ lệ với số tiền đã gom; mỗi bạn trả thêm thì
 *   buổi được cộng thêm giờ tương ứng, đủ tiền là đủ trọn buổi. Không bắt
 *   cả nhóm chờ gom đủ mới được chơi.
 * - Kích hoạt tạo order/invoice/service thật (panel game) và gọi
 *   autoProvisionService (Docker core). Chưa có node/cấu hình cấp phát thì
 *   service giữ trạng thái pending.
 * - Chủ buổi chưa trả mà hết hạn chờ gom tiền (hoặc host huỷ trước khi bật)
 *   -> phần bạn bè đã trả hoàn về ví từng người.
 * - Phần chia thường rất nhỏ (vài trăm–vài nghìn đồng) nên QR nạp tối thiểu
 *   10.000 ₫ vào ví, hệ thống trừ đúng phần chia, phần dư ở lại ví dùng dần.
 *
 * Tiền: số nguyên VND. Chia đều: phần bạn bè = floor(tổng / số người);
 * host trả phần còn lại (tổng - phần bạn bè * (số người - 1)) nên host hấp
 * thụ phần dư làm tròn, tổng các phần luôn bằng đúng giá buổi.
 */

export const SESSION_MIN_HOURS = 1;
export const SESSION_MAX_HOURS = 12;
export const SESSION_MAX_SPLIT = 10;
export const SESSION_COLLECT_WINDOW_MS = 2 * 60 * 60 * 1000;
export const SESSION_MAX_COLLECTING_PER_HOST = 5;
export const SESSION_QR_MIN_TOPUP_VND = 10_000;
export const SESSION_MIN_PRICE_VND = 20_000;
/* Giá buổi prototype: giá tháng chia cho 240 giờ chơi/tháng (8h/ngày),
   làm tròn lên nghìn đồng, tối thiểu 20.000 ₫/buổi để phần chia mỗi người
   (mặc định 4 người = 5.000 ₫) không nhỏ tới mức vô lý so với QR nạp tối
   thiểu 10.000 ₫. Admin chỉnh sau khi có số liệu. */
const SESSION_HOURS_PER_MONTH = 240;

export type RentalSessionStatus = 'collecting' | 'active' | 'ended' | 'expired' | 'cancelled';
export type RentalMemberStatus = 'unpaid' | 'paid' | 'refunded' | 'left';

export interface RentalSession {
  id: string;
  host_account_id: number;
  product_id: string;
  product_name: string;
  cpu: string;
  ram: string;
  disk: string;
  location: string;
  title: string;
  duration_hours: number;
  split_count: number;
  monthly_price: number;
  total_amount: number;
  status: RentalSessionStatus;
  invite_code: string;
  service_id: string | null;
  order_id: string | null;
  collect_deadline_at: number;
  starts_at: number | null;
  ends_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface RentalMember {
  id: string;
  session_id: string;
  account_id: number;
  is_host: number;
  share_amount: number;
  paid_amount: number;
  status: RentalMemberStatus;
  invoice_id: string | null;
  paid_at: number | null;
  joined_at: number;
  display_name: string;
}

export interface RentalSessionView {
  session: RentalSession;
  members: RentalMember[];
  paid_total: number;
  remaining_amount: number;
  is_host: boolean;
  my_member: RentalMember | null;
  service_status: string | null;
}

export function sessionPriceVnd(monthlyPrice: number, hours: number): number {
  if (!Number.isSafeInteger(monthlyPrice) || monthlyPrice <= 0) throw new Error('invalid monthly price');
  if (!Number.isSafeInteger(hours) || hours < SESSION_MIN_HOURS || hours > SESSION_MAX_HOURS) {
    throw new Error('invalid duration');
  }
  const raw = (monthlyPrice * hours) / SESSION_HOURS_PER_MONTH;
  return Math.max(SESSION_MIN_PRICE_VND, Math.ceil(raw / 1000) * 1000);
}

/** Phần của bạn bè và của host; host hấp thụ dư làm tròn. */
export function splitShares(totalAmount: number, splitCount: number): { friendShare: number; hostShare: number } {
  if (!Number.isSafeInteger(totalAmount) || totalAmount <= 0) throw new Error('invalid total');
  if (!Number.isSafeInteger(splitCount) || splitCount < 1 || splitCount > SESSION_MAX_SPLIT) {
    throw new Error('invalid split count');
  }
  const friendShare = Math.floor(totalAmount / splitCount);
  return { friendShare, hostShare: totalAmount - friendShare * (splitCount - 1) };
}

let tablesReady = false;
export function ensureSessionRentalTables() {
  if (tablesReady) return;
  const db = database();
  db.run(`
    CREATE TABLE IF NOT EXISTS rental_sessions (
      id TEXT PRIMARY KEY,
      host_account_id INTEGER NOT NULL REFERENCES accounts(id),
      product_id TEXT NOT NULL REFERENCES catalog_products(id),
      product_name TEXT NOT NULL,
      cpu TEXT NOT NULL,
      ram TEXT NOT NULL,
      disk TEXT NOT NULL,
      location TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      duration_hours INTEGER NOT NULL CHECK (duration_hours BETWEEN 1 AND 12),
      split_count INTEGER NOT NULL CHECK (split_count BETWEEN 1 AND 10),
      monthly_price INTEGER NOT NULL CHECK (monthly_price > 0),
      total_amount INTEGER NOT NULL CHECK (total_amount > 0),
      status TEXT NOT NULL DEFAULT 'collecting'
        CHECK (status IN ('collecting', 'active', 'ended', 'expired', 'cancelled')),
      invite_code TEXT NOT NULL UNIQUE,
      service_id TEXT REFERENCES services(id),
      order_id TEXT REFERENCES orders(id),
      collect_deadline_at INTEGER NOT NULL,
      starts_at INTEGER,
      ends_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS rental_sessions_host ON rental_sessions(host_account_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS rental_sessions_status ON rental_sessions(status, collect_deadline_at);
    CREATE TABLE IF NOT EXISTS rental_session_members (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES rental_sessions(id) ON DELETE CASCADE,
      account_id INTEGER NOT NULL REFERENCES accounts(id),
      is_host INTEGER NOT NULL DEFAULT 0 CHECK (is_host IN (0, 1)),
      share_amount INTEGER NOT NULL CHECK (share_amount >= 0),
      paid_amount INTEGER NOT NULL DEFAULT 0 CHECK (paid_amount >= 0),
      status TEXT NOT NULL DEFAULT 'unpaid'
        CHECK (status IN ('unpaid', 'paid', 'refunded', 'left')),
      invoice_id TEXT REFERENCES invoices(id),
      paid_at INTEGER,
      joined_at INTEGER NOT NULL,
      UNIQUE (session_id, account_id)
    );
    CREATE INDEX IF NOT EXISTS rental_members_account ON rental_session_members(account_id, joined_at DESC);
    CREATE INDEX IF NOT EXISTS rental_members_session ON rental_session_members(session_id, joined_at);
  `);
  tablesReady = true;
}

const INVITE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newInviteCode(): string {
  const bytes = randomBytes(8);
  return [...bytes].map((byte) => INVITE_ALPHABET[byte % INVITE_ALPHABET.length]).join('');
}

export function normalizeInviteCode(value: string): string {
  return value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16);
}

function getSessionRow(db: ReturnType<typeof database>, sessionId: string): RentalSession | null {
  return db.query<RentalSession, [string]>('SELECT * FROM rental_sessions WHERE id = ?').get(sessionId) ?? null;
}

function listMembers(db: ReturnType<typeof database>, sessionId: string): RentalMember[] {
  return db.query<RentalMember, [string]>(`
    SELECT m.*,
      CASE
        WHEN TRIM(COALESCE(a.full_name, '')) <> '' THEN a.full_name
        WHEN TRIM(COALESCE(a.username, '')) <> '' THEN a.username
        ELSE substr(a.email, 1, instr(a.email, '@') - 1)
      END AS display_name
    FROM rental_session_members m
    JOIN accounts a ON a.id = m.account_id
    WHERE m.session_id = ? AND m.status <> 'left'
    ORDER BY m.is_host DESC, m.joined_at ASC
  `).all(sessionId);
}

function paidTotal(members: RentalMember[]): number {
  return members.filter((m) => m.status === 'paid').reduce((sum, m) => sum + m.paid_amount, 0);
}

function walletLedger(
  db: ReturnType<typeof database>,
  accountId: number,
  type: 'payment' | 'refund',
  amount: number,
  balanceAfter: number,
  sessionId: string,
  note: string,
  now: number,
) {
  db.query(`INSERT INTO wallet_transactions
    (id, account_id, type, amount, balance_after, reference_type, reference_id, note, created_at)
    VALUES (?, ?, ?, ?, ?, 'rental_session', ?, ?, ?)`)
    .run(randomUUID(), accountId, type, amount, balanceAfter, sessionId, note, now);
}

/** Trừ ví; trả số dư sau khi trừ. Ném lỗi nếu không đủ. Chạy trong transaction của caller. */
function debitWallet(db: ReturnType<typeof database>, accountId: number, amount: number): number {
  const debited = db.query('UPDATE accounts SET balance = COALESCE(balance, 0) - ? WHERE id = ? AND COALESCE(balance, 0) >= ?')
    .run(amount, accountId, amount);
  if (debited.changes !== 1) throw new Error('insufficient balance');
  return db.query<{ balance: number }, [number]>('SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?')
    .get(accountId)?.balance ?? 0;
}

function creditWallet(db: ReturnType<typeof database>, accountId: number, amount: number): number {
  db.query('UPDATE accounts SET balance = COALESCE(balance, 0) + ? WHERE id = ?').run(amount, accountId);
  return db.query<{ balance: number }, [number]>('SELECT COALESCE(balance, 0) AS balance FROM accounts WHERE id = ?')
    .get(accountId)?.balance ?? 0;
}

/**
 * Hoàn tiền các phần đã trả về ví và đóng buổi. Dùng cho huỷ/hết hạn chờ.
 * Chạy trong transaction của caller.
 */
function refundAndClose(
  db: ReturnType<typeof database>,
  session: RentalSession,
  status: 'expired' | 'cancelled',
  now: number,
) {
  const members = listMembers(db, session.id);
  for (const member of members) {
    if (member.status === 'paid' && member.paid_amount > 0) {
      const balanceAfter = creditWallet(db, member.account_id, member.paid_amount);
      walletLedger(db, member.account_id, 'refund', member.paid_amount, balanceAfter, session.id,
        `Hoàn phần chia buổi chơi ${session.invite_code} (${status === 'expired' ? 'hết hạn chờ gom tiền' : 'host đã huỷ buổi'})`, now);
      db.query("UPDATE rental_session_members SET status = 'refunded' WHERE id = ?").run(member.id);
    }
    if (member.invoice_id) {
      db.query("UPDATE invoices SET status = 'cancelled' WHERE id = ? AND status = 'unpaid'").run(member.invoice_id);
    }
  }
  db.query('UPDATE rental_sessions SET status = ?, updated_at = ? WHERE id = ?').run(status, now, session.id);
}

/**
 * Đủ tiền -> tạo order/invoice/service thật và kích hoạt buổi.
 * Chạy trong transaction của caller; trả serviceId để caller gọi
 * autoProvisionService sau khi commit.
 */
function activateSession(db: ReturnType<typeof database>, session: RentalSession, now: number, paidAmount: number): string {
  const startsAt = now;
  /* Giờ chơi tỉ lệ tiền đã gom: host trả trước thì chơi trước phần giờ đó,
     bạn bè trả thêm sẽ cộng giờ (xem afterSharePayment). */
  const endsAt = now + Math.round(session.duration_hours * 3_600_000 * Math.min(1, paidAmount / session.total_amount));
  const orderId = randomUUID();
  const invoiceId = randomUUID();
  const serviceId = randomUUID();
  const number = `MICA-${new Date(now).toISOString().slice(0, 10).replaceAll('-', '')}-${randomUUID().slice(0, 6).toUpperCase()}`;
  const product = db.query<{ kind: string; panel_type: string }, [string]>(
    'SELECT kind, panel_type FROM catalog_products WHERE id = ?',
  ).get(session.product_id);
  db.query(`INSERT INTO orders
    (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at, billing_anchor_at)
    VALUES (?, ?, ?, ?, ?, 'game', ?, ?, ?, ?, 1, ?, ?, 'provisioning', ?, ?)`)
    .run(orderId, session.host_account_id, session.product_id,
      `${session.product_name} · Buổi ${session.duration_hours}h`,
      product?.kind ?? 'hosting', session.location || 'Buổi chơi', session.cpu, session.ram, session.disk,
      session.monthly_price, session.total_amount, now, now);
  db.query(`INSERT INTO invoices
    (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, paid_at, period_start, period_end)
    VALUES (?, ?, ?, ?, ?, 'paid', 'service', 1, ?, ?, ?, ?)`)
    .run(invoiceId, orderId, session.host_account_id, number, session.total_amount, startsAt, now, startsAt, endsAt);
  db.query(`INSERT INTO services
    (id, order_id, account_id, product_name, kind, panel_type, location, cpu, ram, disk, status, display_name, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, 'game', ?, ?, ?, ?, 'pending', ?, ?, ?)`)
    .run(serviceId, orderId, session.host_account_id,
      `${session.product_name} · Buổi ${session.duration_hours}h`,
      product?.kind ?? 'hosting', session.location || 'Buổi chơi', session.cpu, session.ram, session.disk,
      session.title || null, now, endsAt);
  db.query(`INSERT INTO service_events (service_id, actor_account_id, event_type, from_status, to_status, note, created_at)
    VALUES (?, ?, 'created', NULL, 'pending', ?, ?)`)
    .run(serviceId, session.host_account_id,
      `Buổi chơi chia tiền ${session.invite_code}: chủ buổi đã trả, server bật với ${paidAmount}/${session.total_amount} ₫ đã gom`, now);
  db.query(`UPDATE rental_sessions
    SET status = 'active', service_id = ?, order_id = ?, starts_at = ?, ends_at = ?, updated_at = ?
    WHERE id = ?`)
    .run(serviceId, orderId, startsAt, endsAt, now, session.id);
  return serviceId;
}

/**
 * Sau mỗi khoản trả: chủ buổi đã trả mà buổi chưa bật thì bật ngay với giờ
 * tỉ lệ tiền đã gom; buổi đang chạy thì cộng thêm giờ tương ứng khoản vừa
 * trả. Trả serviceId nếu vừa kích hoạt (caller gọi autoProvision sau commit).
 * Trong transaction của caller.
 */
function afterSharePayment(
  db: ReturnType<typeof database>,
  session: RentalSession,
  amountJustPaid: number,
  now: number,
): string | null {
  const fresh = getSessionRow(db, session.id) ?? session;
  const members = listMembers(db, fresh.id);
  if (fresh.status === 'collecting') {
    const host = members.find((m) => m.is_host === 1);
    if (!host || host.status !== 'paid') return null;
    return activateSession(db, fresh, now, paidTotal(members));
  }
  if (fresh.status === 'active' && fresh.ends_at && fresh.service_id) {
    const extraMs = Math.round(fresh.duration_hours * 3_600_000 * (amountJustPaid / fresh.total_amount));
    if (extraMs > 0) {
      const newEndsAt = fresh.ends_at + extraMs;
      db.query('UPDATE rental_sessions SET ends_at = ?, updated_at = ? WHERE id = ?')
        .run(newEndsAt, now, fresh.id);
      db.query('UPDATE services SET expires_at = ? WHERE id = ?').run(newEndsAt, fresh.service_id);
    }
  }
  return null;
}

function provisionInBackground(serviceId: string | null, hostAccountId: number) {
  if (!serviceId) return;
  /* Không có cấu hình cấp phát/node: service giữ pending (admin xử lý tay),
     buổi vẫn tính giờ — prototype degrade gracefully thay vì chặn kích hoạt. */
  void autoProvisionService(serviceId, hostAccountId, false).catch(() => undefined);
}

export interface SessionProductOption {
  id: string;
  name: string;
  cpu: string;
  ram: string;
  disk: string;
  monthly_price: number;
  locations: string[];
}

export function listSessionProducts(): SessionProductOption[] {
  ensureSessionRentalTables();
  const rows = database().query<{
    id: string; name: string; cpu: string; ram: string; disk: string;
    monthly_price: number; locations: string;
  }, []>(`
    SELECT id, name, cpu, ram, disk, monthly_price, locations FROM catalog_products
    WHERE panel_type = 'game' AND enabled = 1 AND is_template = 0 AND monthly_price > 0
    ORDER BY monthly_price ASC, name ASC
  `).all();
  return rows.map((row) => {
    let locations: string[] = [];
    try {
      const parsed = JSON.parse(row.locations) as unknown;
      if (Array.isArray(parsed)) locations = parsed.filter((v): v is string => typeof v === 'string');
    } catch { /* locations hỏng -> danh sách rỗng */ }
    return { ...row, locations };
  });
}

export function createRentalSession(input: {
  hostAccountId: number;
  productId: string;
  durationHours: number;
  splitCount: number;
  title?: string;
  location?: string;
  now?: number;
}): RentalSession {
  ensureSessionRentalTables();
  const db = database();
  const now = input.now ?? Date.now();
  const title = (input.title ?? '').trim().replace(/\s+/g, ' ').slice(0, 80);
  if (/[<>]/.test(title)) throw new Error('invalid title');
  sessionPriceVnd(240_000, input.durationHours); // validate duration range
  splitShares(1_000_000, input.splitCount); // validate split range

  const run = db.transaction(() => {
    const collecting = db.query<{ n: number }, [number]>(
      "SELECT COUNT(*) AS n FROM rental_sessions WHERE host_account_id = ? AND status = 'collecting'",
    ).get(input.hostAccountId)?.n ?? 0;
    if (collecting >= SESSION_MAX_COLLECTING_PER_HOST) throw new Error('too many collecting sessions');
    const product = db.query<{
      id: string; name: string; cpu: string; ram: string; disk: string;
      monthly_price: number | null; locations: string;
    }, [string]>(`
      SELECT id, name, cpu, ram, disk, monthly_price, locations FROM catalog_products
      WHERE id = ? AND panel_type = 'game' AND enabled = 1 AND is_template = 0 AND monthly_price > 0
    `).get(input.productId);
    if (!product || !product.monthly_price) throw new Error('product unavailable');
    let locations: string[] = [];
    try {
      const parsed = JSON.parse(product.locations) as unknown;
      if (Array.isArray(parsed)) locations = parsed.filter((v): v is string => typeof v === 'string');
    } catch { /* bỏ qua */ }
    const location = input.location && locations.includes(input.location)
      ? input.location
      : locations[0] ?? '';
    const totalAmount = sessionPriceVnd(product.monthly_price, input.durationHours);
    const shares = splitShares(totalAmount, input.splitCount);
    const sessionId = randomUUID();
    let inviteCode = newInviteCode();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const clash = db.query<{ id: string }, [string]>(
        'SELECT id FROM rental_sessions WHERE invite_code = ?',
      ).get(inviteCode);
      if (!clash) break;
      inviteCode = newInviteCode();
    }
    db.query(`INSERT INTO rental_sessions
      (id, host_account_id, product_id, product_name, cpu, ram, disk, location, title,
       duration_hours, split_count, monthly_price, total_amount, status, invite_code,
       collect_deadline_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'collecting', ?, ?, ?, ?)`)
      .run(sessionId, input.hostAccountId, product.id, product.name, product.cpu, product.ram,
        product.disk, location, title, input.durationHours, input.splitCount,
        product.monthly_price, totalAmount, inviteCode,
        now + SESSION_COLLECT_WINDOW_MS, now, now);
    db.query(`INSERT INTO rental_session_members
      (id, session_id, account_id, is_host, share_amount, joined_at)
      VALUES (?, ?, ?, 1, ?, ?)`)
      .run(randomUUID(), sessionId, input.hostAccountId, shares.hostShare, now);
    return getSessionRow(db, sessionId)!;
  });
  return run.immediate();
}

export interface InvitePreview {
  session: RentalSession;
  host_display_name: string;
  member_count: number;
  friend_share: number;
  paid_total: number;
  already_member: boolean;
}

export function getInvitePreview(code: string, accountId: number): InvitePreview | null {
  ensureSessionRentalTables();
  sweepRentalSessions();
  const db = database();
  const session = db.query<RentalSession, [string]>(
    'SELECT * FROM rental_sessions WHERE invite_code = ?',
  ).get(normalizeInviteCode(code)) ?? null;
  if (!session) return null;
  const members = listMembers(db, session.id);
  const host = members.find((m) => m.is_host === 1);
  return {
    session,
    host_display_name: host?.display_name ?? 'Chủ buổi',
    member_count: members.length,
    friend_share: splitShares(session.total_amount, session.split_count).friendShare,
    paid_total: paidTotal(members),
    already_member: members.some((m) => m.account_id === accountId),
  };
}

export function joinRentalSession(code: string, accountId: number, now = Date.now()): RentalSession {
  ensureSessionRentalTables();
  sweepRentalSessions(now);
  const db = database();
  const run = db.transaction(() => {
    const session = db.query<RentalSession, [string]>(
      'SELECT * FROM rental_sessions WHERE invite_code = ?',
    ).get(normalizeInviteCode(code)) ?? null;
    if (!session) throw new Error('invite not found');
    const members = listMembers(db, session.id);
    if (members.some((m) => m.account_id === accountId)) return session;
    if (!['collecting', 'active'].includes(session.status)) throw new Error('session not collecting');
    if (session.status === 'collecting' && now > session.collect_deadline_at) throw new Error('session not collecting');
    if (members.length >= session.split_count) throw new Error('session full');
    const { friendShare } = splitShares(session.total_amount, session.split_count);
    /* Người từng rời buổi quay lại: hồi sinh dòng member cũ (UNIQUE session+account). */
    const left = db.query<{ id: string }, [string, number]>(
      "SELECT id FROM rental_session_members WHERE session_id = ? AND account_id = ? AND status = 'left'",
    ).get(session.id, accountId);
    if (left) {
      db.query(`UPDATE rental_session_members
        SET status = 'unpaid', share_amount = ?, paid_amount = 0, invoice_id = NULL, paid_at = NULL, joined_at = ?
        WHERE id = ?`).run(friendShare, now, left.id);
    } else {
      db.query(`INSERT INTO rental_session_members
        (id, session_id, account_id, is_host, share_amount, joined_at)
        VALUES (?, ?, ?, 0, ?, ?)`)
        .run(randomUUID(), session.id, accountId, friendShare, now);
    }
    db.query('UPDATE rental_sessions SET updated_at = ? WHERE id = ?').run(now, session.id);
    return session;
  });
  return run.immediate();
}

function requireMemberSession(
  db: ReturnType<typeof database>,
  sessionId: string,
  accountId: number,
): { session: RentalSession; members: RentalMember[]; me: RentalMember } {
  const session = getSessionRow(db, sessionId);
  if (!session) throw new Error('session not found');
  const members = listMembers(db, session.id);
  const me = members.find((m) => m.account_id === accountId);
  if (!me) throw new Error('session not found');
  return { session, members, me };
}

export function getRentalSessionView(sessionId: string, accountId: number): RentalSessionView | null {
  ensureSessionRentalTables();
  sweepRentalSessions();
  syncSessionSharePayments(sessionId);
  const db = database();
  const session = getSessionRow(db, sessionId);
  if (!session) return null;
  const members = listMembers(db, session.id);
  const me = members.find((m) => m.account_id === accountId) ?? null;
  if (!me) return null;
  const paid = paidTotal(members);
  const serviceStatus = session.service_id
    ? db.query<{ status: string }, [string]>('SELECT status FROM services WHERE id = ?')
      .get(session.service_id)?.status ?? null
    : null;
  return {
    session,
    members,
    paid_total: paid,
    remaining_amount: Math.max(0, session.total_amount - paid),
    is_host: session.host_account_id === accountId,
    my_member: me,
    service_status: serviceStatus,
  };
}

export function listMyRentalSessions(accountId: number): RentalSessionView[] {
  ensureSessionRentalTables();
  sweepRentalSessions();
  const db = database();
  const rows = db.query<RentalSession, [number]>(`
    SELECT s.* FROM rental_sessions s
    JOIN rental_session_members m ON m.session_id = s.id AND m.account_id = ? AND m.status <> 'left'
    ORDER BY s.created_at DESC LIMIT 50
  `).all(accountId);
  return rows
    .map((row) => getRentalSessionView(row.id, accountId))
    .filter((view): view is RentalSessionView => view !== null);
}

/** Trả phần của mình bằng số dư ví. Kích hoạt buổi nếu đủ tiền. */
export function payShareWithWallet(sessionId: string, accountId: number, now = Date.now()) {
  ensureSessionRentalTables();
  sweepRentalSessions(now);
  const db = database();
  const run = db.transaction(() => {
    const { session, me } = requireMemberSession(db, sessionId, accountId);
    if (!['collecting', 'active'].includes(session.status)) throw new Error('session not collecting');
    if (me.status === 'paid') return { alreadyPaid: true, activatedServiceId: null as string | null };
    if (me.status !== 'unpaid') throw new Error('member not payable');
    const balanceAfter = debitWallet(db, accountId, me.share_amount);
    walletLedger(db, accountId, 'payment', -me.share_amount, balanceAfter, session.id,
      `Trả phần chia buổi chơi ${session.invite_code} (${session.product_name} ${session.duration_hours}h)`, now);
    db.query("UPDATE rental_session_members SET status = 'paid', paid_amount = ?, paid_at = ? WHERE id = ?")
      .run(me.share_amount, now, me.id);
    db.query('UPDATE rental_sessions SET updated_at = ? WHERE id = ?').run(now, session.id);
    return { alreadyPaid: false, activatedServiceId: afterSharePayment(db, session, me.share_amount, now) };
  });
  const outcome = run.immediate();
  provisionInBackground(outcome.activatedServiceId, accountId);
  return outcome;
}

/**
 * Tạo (hoặc dùng lại) hoá đơn nạp ví đúng bằng phần chia để quét VietQR.
 * Phần chia thường nhỏ hơn mức nạp ví tối thiểu nên hoá đơn QR nạp
 * max(phần chia, 10.000 ₫); khi xác nhận, tiền vào ví rồi
 * syncSessionSharePayments trừ đúng phần chia, phần dư ở lại ví.
 * Vẫn là invoice_type 'topup' nên SePay webhook, duyệt tay và QR hiện có
 * hoạt động nguyên trạng.
 */
export function createShareQrInvoice(sessionId: string, accountId: number, now = Date.now()) {
  ensureSessionRentalTables();
  sweepRentalSessions(now);
  if (!isCheckoutAvailable()) throw new Error('checkout unavailable');
  const db = database();
  const run = db.transaction(() => {
    const { session, me } = requireMemberSession(db, sessionId, accountId);
    if (!['collecting', 'active'].includes(session.status)) throw new Error('session not collecting');
    if (me.status === 'paid') throw new Error('already paid');
    if (me.status !== 'unpaid') throw new Error('member not payable');
    if (me.invoice_id) {
      const existing = db.query<{ id: string; number: string; amount: number; status: string }, [string]>(
        'SELECT id, number, amount, status FROM invoices WHERE id = ?',
      ).get(me.invoice_id);
      if (existing && existing.status === 'unpaid' && existing.amount === Math.max(me.share_amount, SESSION_QR_MIN_TOPUP_VND)) {
        return { invoiceId: existing.id, number: existing.number, amount: existing.amount, reused: true };
      }
      if (existing && existing.status === 'paid') throw new Error('payment syncing');
    }
    db.query(`INSERT OR IGNORE INTO catalog_products
      (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
      VALUES (?, 'hosting', 'wallet', 'Nạp tiền vào Ví Micahost', '-', '-', '-', 'Nạp số dư ví trả trước', NULL, '[]', 0, 0, ?)`)
      .run(walletTopupProductId, now);
    const topupAmount = Math.max(me.share_amount, SESSION_QR_MIN_TOPUP_VND);
    const orderId = randomUUID();
    const invoiceId = randomUUID();
    const number = `MICA-${new Date(now).toISOString().slice(0, 10).replaceAll('-', '')}-${randomUUID().slice(0, 6).toUpperCase()}`;
    db.query(`INSERT INTO orders
      (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
      VALUES (?, ?, ?, ?, 'hosting', 'wallet', 'Ví tài khoản', '-', '-', '-', 1, ?, ?, 'pending_payment', ?)`)
      .run(orderId, accountId, walletTopupProductId,
        `Phần chia buổi chơi ${session.invite_code}`, topupAmount, topupAmount, now);
    db.query(`INSERT INTO invoices
      (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end)
      VALUES (?, ?, ?, ?, ?, 'unpaid', 'topup', 1, ?, ?, ?)`)
      .run(invoiceId, orderId, accountId, number, topupAmount,
        Math.max(session.collect_deadline_at, now + 2 * 3_600_000), now, now + 30 * 86_400_000);
    snapshotInvoicePaymentDetails(db, invoiceId);
    db.query('UPDATE rental_session_members SET invoice_id = ? WHERE id = ?').run(invoiceId, me.id);
    return { invoiceId, number, amount: topupAmount, shareAmount: me.share_amount, reused: false };
  });
  return run.immediate();
}

/**
 * Hoá đơn QR của member đã được xác nhận (tiền đã vào ví) -> trừ ví đúng
 * phần chia và đánh dấu đã trả. Nếu buổi đã đóng/hết hạn thì không trừ:
 * tiền nạp ở lại ví của member, đúng cam kết "thiếu thì hoàn ví".
 * Idempotent; gọi khi mở trang, poll trạng thái và trong sweep định kỳ.
 */
export function syncSessionSharePayments(sessionId?: string, now = Date.now()): number {
  ensureSessionRentalTables();
  const db = database();
  const pending = db.query<{ member_id: string; session_id: string }, [string | null, string | null]>(`
    SELECT m.id AS member_id, m.session_id FROM rental_session_members m
    JOIN rental_sessions s ON s.id = m.session_id
    JOIN invoices i ON i.id = m.invoice_id
    WHERE m.status = 'unpaid' AND s.status IN ('collecting', 'active') AND i.status = 'paid'
      AND (? IS NULL OR m.session_id = ?)
  `).all(sessionId ?? null, sessionId ?? null);
  let synced = 0;
  for (const row of pending) {
    try {
      const run = db.transaction(() => {
        const session = getSessionRow(db, row.session_id);
        if (!session || !['collecting', 'active'].includes(session.status)) return null;
        const member = db.query<RentalMember, [string]>(
          "SELECT *, '' AS display_name FROM rental_session_members WHERE id = ?",
        ).get(row.member_id);
        if (!member || member.status !== 'unpaid') return null;
        const balanceAfter = debitWallet(db, member.account_id, member.share_amount);
        walletLedger(db, member.account_id, 'payment', -member.share_amount, balanceAfter, session.id,
          `Trả phần chia buổi chơi ${session.invite_code} qua VietQR`, now);
        db.query("UPDATE rental_session_members SET status = 'paid', paid_amount = ?, paid_at = ? WHERE id = ?")
          .run(member.share_amount, now, member.id);
        db.query('UPDATE rental_sessions SET updated_at = ? WHERE id = ?').run(now, session.id);
        return { serviceId: afterSharePayment(db, session, member.share_amount, now), hostId: session.host_account_id };
      });
      const outcome = run.immediate();
      if (outcome) {
        synced += 1;
        provisionInBackground(outcome.serviceId, outcome.hostId);
      }
    } catch {
      /* Ví không đủ (member đã tiêu tiền nạp): để nguyên unpaid, lần sync sau thử lại. */
    }
  }
  return synced;
}

/** Host trả nốt phần còn thiếu (vd bạn bè chưa đủ người) bằng ví. */
export function coverRemainingWithWallet(sessionId: string, accountId: number, now = Date.now()) {
  ensureSessionRentalTables();
  sweepRentalSessions(now);
  syncSessionSharePayments(sessionId, now);
  const db = database();
  const run = db.transaction(() => {
    const { session, members, me } = requireMemberSession(db, sessionId, accountId);
    if (session.host_account_id !== accountId) throw new Error('host only');
    if (!['collecting', 'active'].includes(session.status)) throw new Error('session not collecting');
    const remaining = session.total_amount - paidTotal(members);
    if (remaining <= 0) return { covered: 0, activatedServiceId: afterSharePayment(db, session, 0, now) };
    const balanceAfter = debitWallet(db, accountId, remaining);
    walletLedger(db, accountId, 'payment', -remaining, balanceAfter, session.id,
      `Host trả nốt phần còn thiếu buổi chơi ${session.invite_code}`, now);
    db.query(`UPDATE rental_session_members
      SET status = 'paid', paid_amount = paid_amount + ?, paid_at = COALESCE(paid_at, ?)
      WHERE id = ?`).run(remaining, now, me.id);
    db.query('UPDATE rental_sessions SET updated_at = ? WHERE id = ?').run(now, session.id);
    return { covered: remaining, activatedServiceId: afterSharePayment(db, session, remaining, now) };
  });
  const outcome = run.immediate();
  provisionInBackground(outcome.activatedServiceId, accountId);
  return outcome;
}

export function cancelRentalSession(sessionId: string, accountId: number, now = Date.now()) {
  ensureSessionRentalTables();
  const db = database();
  const run = db.transaction(() => {
    const { session } = requireMemberSession(db, sessionId, accountId);
    if (session.host_account_id !== accountId) throw new Error('host only');
    if (session.status !== 'collecting') throw new Error('session not collecting');
    refundAndClose(db, session, 'cancelled', now);
    return { cancelled: true };
  });
  return run.immediate();
}

/** Member chưa trả rời buổi; host đuổi member chưa trả (memberId). */
export function leaveRentalSession(
  sessionId: string,
  accountId: number,
  targetMemberId?: string,
  now = Date.now(),
) {
  ensureSessionRentalTables();
  const db = database();
  const run = db.transaction(() => {
    const { session, members, me } = requireMemberSession(db, sessionId, accountId);
    if (!['collecting', 'active'].includes(session.status)) throw new Error('session not collecting');
    const target = targetMemberId
      ? members.find((m) => m.id === targetMemberId)
      : me;
    if (!target) throw new Error('member not found');
    if (target.account_id !== accountId && session.host_account_id !== accountId) {
      throw new Error('host only');
    }
    if (target.is_host === 1) throw new Error('host cannot leave');
    if (target.status === 'paid') throw new Error('paid member cannot leave');
    if (target.invoice_id) {
      db.query("UPDATE invoices SET status = 'cancelled' WHERE id = ? AND status = 'unpaid'")
        .run(target.invoice_id);
    }
    db.query("UPDATE rental_session_members SET status = 'left', invoice_id = NULL WHERE id = ?")
      .run(target.id);
    db.query('UPDATE rental_sessions SET updated_at = ? WHERE id = ?').run(now, session.id);
    return { left: true };
  });
  return run.immediate();
}

/** Gia hạn buổi đang chạy thêm giờ, host trả bằng ví (nạp QR vào ví trước nếu thiếu). */
export function extendRentalSession(
  sessionId: string,
  accountId: number,
  extraHours: number,
  now = Date.now(),
) {
  ensureSessionRentalTables();
  sweepRentalSessions(now);
  const db = database();
  const run = db.transaction(() => {
    const { session } = requireMemberSession(db, sessionId, accountId);
    if (session.host_account_id !== accountId) throw new Error('host only');
    if (session.status !== 'active' || !session.ends_at || !session.service_id || !session.order_id) {
      throw new Error('session not active');
    }
    const price = sessionPriceVnd(session.monthly_price, extraHours);
    const balanceAfter = debitWallet(db, accountId, price);
    walletLedger(db, accountId, 'payment', -price, balanceAfter, session.id,
      `Gia hạn buổi chơi ${session.invite_code} thêm ${extraHours}h`, now);
    const newEndsAt = session.ends_at + extraHours * 3_600_000;
    db.query('UPDATE rental_sessions SET ends_at = ?, updated_at = ? WHERE id = ?')
      .run(newEndsAt, now, session.id);
    db.query('UPDATE services SET expires_at = ? WHERE id = ?').run(newEndsAt, session.service_id);
    db.query('UPDATE orders SET amount = amount + ? WHERE id = ?').run(price, session.order_id);
    const invoiceId = randomUUID();
    const number = `MICA-${new Date(now).toISOString().slice(0, 10).replaceAll('-', '')}-${randomUUID().slice(0, 6).toUpperCase()}`;
    db.query(`INSERT INTO invoices
      (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, paid_at, period_start, period_end)
      VALUES (?, ?, ?, ?, ?, 'paid', 'service', 1, ?, ?, ?, ?)`)
      .run(invoiceId, session.order_id, accountId, number, price, now, now, session.ends_at, newEndsAt);
    db.query(`INSERT INTO service_events (service_id, actor_account_id, event_type, from_status, to_status, note, created_at)
      SELECT id, ?, 'renewal', status, status, ?, ? FROM services WHERE id = ?`)
      .run(accountId, `Gia hạn buổi chơi thêm ${extraHours}h (${price} ₫ từ ví)`, now, session.service_id);
    return { price, endsAt: newEndsAt };
  });
  return run.immediate();
}

/**
 * Dọn trạng thái theo thời gian: hết hạn chờ gom tiền -> hoàn ví + expired;
 * hết giờ chơi -> ended và tạm ngưng service (giữ file/world cho buổi sau).
 * Gọi lười khi truy cập + định kỳ từ API process. Idempotent.
 */
export function sweepRentalSessions(now = Date.now()): { expired: number; ended: number } {
  ensureSessionRentalTables();
  const db = database();
  const stale = db.query<RentalSession, [number]>(
    "SELECT * FROM rental_sessions WHERE status = 'collecting' AND collect_deadline_at < ?",
  ).all(now);
  let expired = 0;
  for (const session of stale) {
    const run = db.transaction(() => {
      const fresh = getSessionRow(db, session.id);
      if (!fresh || fresh.status !== 'collecting' || fresh.collect_deadline_at >= now) return false;
      refundAndClose(db, fresh, 'expired', now);
      return true;
    });
    if (run.immediate()) expired += 1;
  }
  const finished = db.query<RentalSession, [number]>(
    "SELECT * FROM rental_sessions WHERE status = 'active' AND ends_at IS NOT NULL AND ends_at <= ?",
  ).all(now);
  let ended = 0;
  for (const session of finished) {
    const run = db.transaction(() => {
      const fresh = getSessionRow(db, session.id);
      if (!fresh || fresh.status !== 'active' || !fresh.ends_at || fresh.ends_at > now) return false;
      db.query("UPDATE rental_sessions SET status = 'ended', updated_at = ? WHERE id = ?")
        .run(now, fresh.id);
      if (fresh.service_id) {
        /* Tạm ngưng thay vì xoá: world/file được giữ để buổi sau chơi tiếp.
           Container thật sẽ được scheduler power-sync của shop dừng theo
           trạng thái suspended; prototype không gọi Docker trực tiếp ở đây. */
        db.query(`UPDATE services SET status = 'suspended',
          status_note = 'Hết buổi chơi — world được giữ để buổi sau chơi tiếp'
          WHERE id = ? AND status IN ('pending', 'provisioning', 'active')`)
          .run(fresh.service_id);
        db.query(`INSERT INTO service_events (service_id, actor_account_id, event_type, from_status, to_status, note, created_at)
          VALUES (?, NULL, 'status', 'active', 'suspended', 'Hết giờ buổi chơi, tạm ngưng và giữ world', ?)`)
          .run(fresh.service_id, now);
      }
      return true;
    });
    if (run.immediate()) ended += 1;
  }
  return { expired, ended };
}
