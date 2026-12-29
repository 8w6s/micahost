import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { cleanDisplayName, database, isReservedDisplayName } from './accounts';
import { clampLimit } from './pagination';
import { ensureGuestRefundHoldSchema, recordGuestRefundHold } from './guest-refund-holds';
import { idempotencyFingerprint, runIdempotentSync } from './idempotency';
import { deleteContainerCore } from './mica-agent';
import { eggIdFromProvisionConfig, gspPolicyForEggId } from './gsp-licensing';
import { provisionedVersionLabelFromJson, resolvedProvisionEnv } from './version-profile';
import { gameEggById, slotInfoForEgg, type SlotMode } from './games-catalog';
export { listGuestRefundHolds, resolveGuestRefundHold, type GuestRefundHold } from './guest-refund-holds';
import { bilingualEmail, emailCustomer } from './notifications';
import { RateLimiter } from './rate-limit';
import { createLogger } from './logger';
import { decryptSettingSecrets, encryptSettingSecrets } from './secret-box';
import { assertLocationStock, locationRemaining, resolveStockedLocation } from './location-stock';
import {
  getPricingConfig,
  parseRamGb,
  sessionExtendPriceVnd,
  sessionPriceForRamVnd,
} from './pricing';
import {
  autoProvisionService,
  getInfraNodeWithToken,
  isCheckoutAvailable,
  snapshotInvoicePaymentDetails,
  getGameSubdomain,
  selectPublicWakeAddress,
  syncServiceCorePower,
  walletTopupProductId,
} from './shop';

const log = createLogger({ component: 'session-rental' });

/**
 * Thuê server theo buổi + chia tiền nhóm bạn (docs/unique-roadmap.md mục 1).
 *
 * Mô hình:
 * - Host tạo "buổi chơi" từ một gói game đang bật: chọn số giờ (1–12) và số
 *   người chia (1–10, gồm host). Giá buổi cố định theo RAM của gói (server/pricing.ts, nghiên cứu 2026-12-26:
 *   buổi 3h ≤4GB 20k sàn / 6–8GB 25k / 12GB 35k / 16GB 45k, 5h = 1,5×;
 *   override theo sản phẩm trong provision_config thắng mặc định).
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
 *
 * Round 2:
 * - Gói buổi (bundle): mua trước N buổi cùng gói/giờ bằng ví, giá cố định
 *   chiết khấu theo số buổi; đổi 1 credit = 1 buổi host bao trọn (bạn bè vào
 *   miễn phí theo số ghế). Phần chưa dùng hoàn về ví theo giá/buổi đã trả
 *   bất cứ lúc nào trước hạn; quá hạn credit mất giá trị (ghi rõ ở UI).
 * - Link khách mời: bạn không cần tài khoản vẫn quét VietQR trả phần chia.
 * - Cảnh báo trước 15 phút (email + thông báo trong app), gia hạn QR 1 chạm.
 * - Hết buổi dừng container thật qua Docker/Mica Agent (stop, giữ world);
 *   gia hạn trong 24h sau khi hết buổi sẽ đánh thức container lại.
 */

export const SESSION_MIN_HOURS = 1;
export const SESSION_MAX_HOURS = 12;
export const SESSION_MAX_SPLIT = 10;
export const SESSION_COLLECT_WINDOW_MS = 2 * 60 * 60 * 1000;
export const SESSION_MAX_COLLECTING_PER_HOST = 5;
export const SESSION_QR_MIN_TOPUP_VND = 10_000;
/* Khách mời không có ví nên QR đúng số tiền cố định phía server; tối thiểu
   2.000 ₫ để tránh phần chia vài trăm đồng, phần trả hơn phần chia được
   tính thành thêm giờ chơi. Buổi ≤4GB 8.000 ₫ chia 4 = 2.000 ₫/người
   đúng mức tối thiểu; chia nhiều người hơn thì khách mời trả tối thiểu
   2.000 ₫ và phần dư thành giờ chơi thêm. */
export const SESSION_GUEST_MIN_VND = 2_000;
export const SESSION_GUEST_QR_TTL_MS = 30 * 60 * 1000;
export const SESSION_GUEST_MAX_PAYMENTS_PER_SESSION = 20;
export const SESSION_GUEST_MAX_PENDING_PER_SESSION = 10;
export const SESSION_WARN_BEFORE_MS = 15 * 60 * 1000;
/* Hết buổi vẫn gia hạn/đánh thức được trong 24h (world + container giữ nguyên). */
export const SESSION_WAKE_GRACE_MS = 24 * 60 * 60 * 1000;
export const SESSION_MAX_ACTIVE_BUNDLES = 10;
/** M9: concurrent active (running) sessions per host. */
export const SESSION_MAX_ACTIVE_PER_HOST = 10;
/** M9: ended-session world/container retention after the 24h wake grace. */
export const SESSION_RETENTION_MS = 7 * 86_400_000;
/* H6: session clock pauses until provisioning succeeds; if the service is
   not provisioned within this window every share is auto-refunded. */
export const SESSION_PROVISION_WINDOW_MS = 30 * 60 * 1000;
export const SESSION_MIN_PRICE_VND = 8_000;
/* Sàn buổi 8.000 ₫ (tier ≤4GB, 3h, giá đã duyệt 2026-12-26): chia mặc
   định 4 người = 2.000 ₫/người. Giá theo RAM ở server/pricing.ts,
   admin sửa trong Admin > Mã giảm giá & giá; override từng gói qua
   provision_config.session3hPriceVnd / sessionExtendHourlyVnd. */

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
  bundle_id: string | null;
  warned_15m_at: number | null;
  power_synced_at: number | null;
  power_attempts: number;
  provisioned_at: number | null;
  provision_deadline_at: number | null;
  is_promo?: number;
}

export type SessionBundleStatus = 'active' | 'exhausted' | 'expired' | 'refunded';

export interface SessionBundle {
  id: string;
  account_id: number;
  product_id: string;
  product_name: string;
  cpu: string;
  ram: string;
  disk: string;
  location: string;
  monthly_price: number;
  session_hours: number;
  sessions_total: number;
  sessions_used: number;
  list_per_session: number;
  price_per_session: number;
  price_paid: number;
  status: SessionBundleStatus;
  expires_at: number;
  created_at: number;
  updated_at: number;
  /** Bughunt49: provisioned version/type of the bundle plan, shown
   *  at the redeem choice point (ux16 labelled buy/create/join/
   *  guest but the owned-bundle row and APIs dropped it). */
  version_label: string | null;
}

export type SessionPaymentKind = 'guest_share' | 'extend';
export type SessionPaymentStatus = 'pending' | 'credited' | 'wallet_credited' | 'refunded' | 'expired';

export interface RentalSessionPayment {
  id: string;
  session_id: string;
  kind: SessionPaymentKind;
  account_id: number | null;
  display_name: string;
  amount: number;
  extend_hours: number | null;
  invoice_id: string | null;
  link_jti: string | null;
  guest_key_hash: string | null;
  status: SessionPaymentStatus;
  created_at: number;
  credited_at: number | null;
}

export interface RentalSessionNotice {
  id: string;
  account_id: number;
  session_id: string;
  kind: string;
  title: string;
  body: string;
  created_at: number;
  read_at: number | null;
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
  /** Đã gom gồm cả khoản khách mời đã ghi nhận. */
  paid_total: number;
  guest_paid_total: number;
  guest_payments: RentalSessionPayment[];
  remaining_amount: number;
  is_host: boolean;
  my_member: RentalMember | null;
  service_status: string | null;
  has_guest_link: boolean;
  /** Bughunt42: public join address for the host and paid members.
   *  The panel is host-only, so without this a paid friend had no way
   *  to actually join the game. Unpaid members get null. */
  service_address: string | null;
  /** Ux16: provisioned version/type of the session plan. */
  version_label: string | null;
  /** Bughunt51: shipped player-slot maximum of the session game. */
  slot_default: SessionSlotDefault | null;
}

/**
 * Giá buổi theo RAM gói (không còn suy từ giá tháng/240: công thức cũ cho
 * buổi rẻ hơn chi phí node và phá giá session — pricing-2026-12-26 mục 4.3).
 * `ram` là chuỗi spec ("4 GB") hoặc số GB; override3hVnd là giá buổi 3h
 * admin đặt riêng cho sản phẩm.
 */
export function sessionPriceVnd(
  ram: string | number,
  hours: number,
  override3hVnd?: number | null,
): number {
  if (!Number.isSafeInteger(hours) || hours < SESSION_MIN_HOURS || hours > SESSION_MAX_HOURS) {
    throw new Error('invalid duration');
  }
  return sessionPriceForRamVnd(ram, hours, getPricingConfig(), override3hVnd);
}

/** Gia hạn +N giờ trong buổi: 5–13k/giờ theo RAM, không chạm sàn buổi. */
export function sessionExtendVnd(
  ram: string | number,
  extraHours: number,
  overrideHourlyVnd?: number | null,
): number {
  if (!Number.isSafeInteger(extraHours) || extraHours < SESSION_MIN_HOURS || extraHours > SESSION_MAX_HOURS) {
    throw new Error('invalid duration');
  }
  return sessionExtendPriceVnd(ram, extraHours, getPricingConfig(), overrideHourlyVnd);
}

/** Override giá buổi admin đặt trên sản phẩm (provision_config JSON). */
export function sessionPriceOverrides(provisionConfig: string | null | undefined): {
  session3hPriceVnd: number | null;
  sessionExtendHourlyVnd: number | null;
} {
  const out = { session3hPriceVnd: null as number | null, sessionExtendHourlyVnd: null as number | null };
  if (!provisionConfig) return out;
  try {
    const raw = JSON.parse(provisionConfig) as Record<string, unknown>;
    const pos = (v: unknown) => {
      const n = Number(v);
      return Number.isSafeInteger(n) && n > 0 && n <= 100_000_000 ? n : null;
    };
    out.session3hPriceVnd = pos(raw.session3hPriceVnd);
    out.sessionExtendHourlyVnd = pos(raw.sessionExtendHourlyVnd);
  } catch { /* config hỏng -> giá mặc định theo RAM */ }
  return out;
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

/** Các gói buổi bán sẵn: mua càng nhiều buổi chiết khấu càng sâu, hạn càng dài. */
/* Chiết khấu gói buổi -5/-10/-15% (giảm từ -10/-20/-30%: bundle-20 ở -30%
   = 14k/buổi cần ~70% slot-đêm mới hòa vốn node — pricing mục 4.3).
   discountBps ở đây là mặc định hiển thị; giá thật đọc config admin. */
export const SESSION_BUNDLE_PACKS = [
  { sessions: 5, discountBps: 500, validDays: 90 },
  { sessions: 10, discountBps: 1_000, validDays: 180 },
  { sessions: 20, discountBps: 1_500, validDays: 365 },
] as const;

export function sessionBundlePacks() {
  const cfg = getPricingConfig();
  const bps = [cfg.bundleDiscountBps.sessions5, cfg.bundleDiscountBps.sessions10, cfg.bundleDiscountBps.sessions20];
  return SESSION_BUNDLE_PACKS.map((pack, i) => ({ ...pack, discountBps: bps[i] }));
}

export interface BundlePrice {
  sessions: number;
  discountBps: number;
  validDays: number;
  listPerSession: number;
  pricePerSession: number;
  total: number;
  saved: number;
}

/**
 * Giá gói buổi cố định tại thời điểm mua. Giá/buổi làm tròn XUỐNG tới 100 ₫
 * nên tổng = giá/buổi × số buổi chia hết, hoàn phần chưa dùng không lẻ tiền.
 */
export function bundlePriceVnd(
  ram: string | number,
  hours: number,
  sessions: number,
  override3hVnd?: number | null,
): BundlePrice {
  const pack = sessionBundlePacks().find((p) => p.sessions === sessions);
  if (!pack) throw new Error('invalid bundle pack');
  const listPerSession = sessionPriceVnd(ram, hours, override3hVnd);
  const pricePerSession = Math.min(listPerSession, Math.max(100, Math.floor((listPerSession * (10_000 - pack.discountBps)) / 10_000 / 100) * 100)); // hunt57: never above list
  const total = pricePerSession * sessions;
  return {
    sessions,
    discountBps: pack.discountBps,
    validDays: pack.validDays,
    listPerSession,
    pricePerSession,
    total,
    saved: listPerSession * sessions - total,
  };
}

/* Khoá theo instance DB: test đổi MICAHOST_DB + closeDatabase trong cùng
   process thì DB mới vẫn được tạo bảng, không kẹt cờ boolean cũ. */
let tablesReadyFor: ReturnType<typeof database> | null = null;
export function ensureSessionRentalTables() {
  const db = database();
  if (tablesReadyFor === db) return;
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
    -- Perf 2026-12-27: quota soldMonthlyRam excludes rental services via
    -- NOT EXISTS on service_id; unindexed it scanned every session per service.
    CREATE INDEX IF NOT EXISTS rental_sessions_service ON rental_sessions(service_id);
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
    CREATE TABLE IF NOT EXISTS session_bundles (
      id TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id),
      product_id TEXT NOT NULL REFERENCES catalog_products(id),
      product_name TEXT NOT NULL,
      cpu TEXT NOT NULL,
      ram TEXT NOT NULL,
      disk TEXT NOT NULL,
      location TEXT NOT NULL DEFAULT '',
      monthly_price INTEGER NOT NULL CHECK (monthly_price > 0),
      session_hours INTEGER NOT NULL CHECK (session_hours BETWEEN 1 AND 12),
      sessions_total INTEGER NOT NULL CHECK (sessions_total > 0),
      sessions_used INTEGER NOT NULL DEFAULT 0 CHECK (sessions_used >= 0),
      list_per_session INTEGER NOT NULL CHECK (list_per_session > 0),
      price_per_session INTEGER NOT NULL CHECK (price_per_session > 0),
      price_paid INTEGER NOT NULL CHECK (price_paid > 0),
      status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'exhausted', 'expired', 'refunded')),
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS session_bundles_account ON session_bundles(account_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS rental_guest_links (
      jti TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES rental_sessions(id) ON DELETE CASCADE,
      created_by INTEGER NOT NULL REFERENCES accounts(id),
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS rental_guest_links_session ON rental_guest_links(session_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS rental_session_payments (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES rental_sessions(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('guest_share', 'extend')),
      account_id INTEGER REFERENCES accounts(id),
      display_name TEXT NOT NULL DEFAULT '',
      amount INTEGER NOT NULL CHECK (amount > 0),
      extend_hours INTEGER,
      invoice_id TEXT REFERENCES invoices(id),
      link_jti TEXT,
      guest_key_hash TEXT,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'credited', 'wallet_credited', 'refunded', 'expired')),
      created_at INTEGER NOT NULL,
      credited_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS rental_payments_session ON rental_session_payments(session_id, created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS rental_payments_guest_key
      ON rental_session_payments(link_jti, guest_key_hash)
      WHERE kind = 'guest_share' AND guest_key_hash IS NOT NULL AND status IN ('pending', 'credited');
    CREATE TABLE IF NOT EXISTS rental_session_notices (
      id TEXT PRIMARY KEY,
      account_id INTEGER NOT NULL REFERENCES accounts(id),
      session_id TEXT NOT NULL REFERENCES rental_sessions(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      read_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS rental_notices_account ON rental_session_notices(account_id, read_at, created_at DESC);
  `);
  /* Cột round 2 cho DB đã có từ prototype (CREATE TABLE ở trên không thêm cột). */
  const columns = new Set(
    db.query<{ name: string }, []>('PRAGMA table_info(rental_sessions)').all().map((row) => row.name),
  );
  const addColumn = (name: string, ddl: string) => {
    if (!columns.has(name)) db.run(`ALTER TABLE rental_sessions ADD COLUMN ${ddl}`);
  };
  addColumn('bundle_id', 'bundle_id TEXT');
  addColumn('warned_15m_at', 'warned_15m_at INTEGER');
  addColumn('power_synced_at', 'power_synced_at INTEGER');
  addColumn('power_attempts', 'power_attempts INTEGER NOT NULL DEFAULT 0');
  addColumn('power_claim_until', 'power_claim_until INTEGER');
  addColumn('provisioned_at', 'provisioned_at INTEGER');
  addColumn('provision_deadline_at', 'provision_deadline_at INTEGER');
  // M6: đánh dấu buổi giá promo để chỉ một buổi promo đang gom/tài khoản.
  addColumn('is_promo', 'is_promo INTEGER NOT NULL DEFAULT 0');
  ensureGuestRefundHoldSchema(db);
  tablesReadyFor = db;
}

const INVITE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newInviteCode(): string {
  // M4: rejection sampling — 248 = 8*31 is the largest multiple of the
  // alphabet size in a byte, so accepted bytes map uniformly (no modulo bias).
  const limit = 256 - (256 % INVITE_ALPHABET.length);
  let code = '';
  while (code.length < 8) {
    for (const byte of randomBytes(16)) {
      if (byte >= limit) continue;
      code += INVITE_ALPHABET[byte % INVITE_ALPHABET.length];
      if (code.length === 8) break;
    }
  }
  return code;
}

export function normalizeInviteCode(value: string): string {
  return value.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 16);
}

/** Mã mời mới không trùng mã đang dùng (tạo buổi/đổi mã/kick). */
function freshInviteCode(db: ReturnType<typeof database>, exclude?: string): string {
  let inviteCode = newInviteCode();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const clash = db.query<{ id: string }, [string]>(
      'SELECT id FROM rental_sessions WHERE invite_code = ?',
    ).get(inviteCode);
    if (!clash && inviteCode !== exclude) break;
    inviteCode = newInviteCode();
  }
  return inviteCode;
}

function getSessionRow(db: ReturnType<typeof database>, sessionId: string): RentalSession | null {
  return db.query<RentalSession, [string]>('SELECT * FROM rental_sessions WHERE id = ?').get(sessionId) ?? null;
}

function listMembers(db: ReturnType<typeof database>, sessionId: string): RentalMember[] {
  return db.query<RentalMember, [string]>(`
    SELECT m.*,
      CASE
        WHEN TRIM(COALESCE(a.username, '')) <> '' THEN a.username
        WHEN TRIM(COALESCE(a.full_name, '')) <> '' THEN a.full_name
        ELSE 'Người dùng Micahost'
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

/** Tổng khoản khách mời đã ghi nhận vào buổi (không qua ví thành viên nào). */
function guestCreditedTotal(db: ReturnType<typeof database>, sessionId: string): number {
  return db.query<{ total: number }, [string]>(
    `SELECT COALESCE(SUM(amount), 0) AS total FROM rental_session_payments
     WHERE session_id = ? AND kind = 'guest_share' AND status = 'credited'`,
  ).get(sessionId)?.total ?? 0;
}

/** A4: QR khách đang chờ giữ chỗ số tiền còn thiếu — không tạo 10 QR
 *  cùng mệnh giá rẻ rồi tất cả cùng mua giờ promo khi thanh toán. */
function guestPendingTotal(db: ReturnType<typeof database>, sessionId: string): number {
  return db.query<{ total: number }, [string]>(
    `SELECT COALESCE(SUM(amount), 0) AS total FROM rental_session_payments
     WHERE session_id = ? AND kind = 'guest_share' AND status = 'pending'`,
  ).get(sessionId)?.total ?? 0;
}

function listSessionPayments(db: ReturnType<typeof database>, sessionId: string): RentalSessionPayment[] {
  return db.query<RentalSessionPayment, [string]>(
    'SELECT * FROM rental_session_payments WHERE session_id = ? ORDER BY created_at ASC',
  ).all(sessionId);
}

/*
 * Điểm tiêm phụ thuộc cho test: dừng/mở container thật và gửi email.
 * Mặc định dùng syncServiceCorePower (Docker/Mica Agent/Proxmox) và
 * emailCustomer (SMTP hiện có) — test thay bằng bản ghi lại lời gọi để
 * kiểm chứng đường đi mà không cần Docker/SMTP thật.
 */
type PowerSyncFn = (serviceId: string, mode: 'suspend' | 'restore') => Promise<{ attempted: string[]; failures: string[] }>;
type SessionMailerFn = (accountId: number, subject: string, body: string, path?: string) => Promise<boolean>;
let powerSyncImpl: PowerSyncFn = syncServiceCorePower;
let sessionMailerImpl: SessionMailerFn = emailCustomer;
export function setSessionPowerSyncForTests(fn: PowerSyncFn | null) {
  powerSyncImpl = fn ?? syncServiceCorePower;
}
export function setSessionMailerForTests(fn: SessionMailerFn | null) {
  sessionMailerImpl = fn ?? emailCustomer;
}
type SessionProvisionFn = (serviceId: string, hostAccountId: number) => Promise<unknown>;
let sessionProvisionImpl: SessionProvisionFn | null = null;
/** Bughunt26: orderable session fixtures carry a real Docker image, so
 *  background provisioning would fail against the absent test node and
 *  refund mid-lifecycle; tests inject the pending outcome instead. */
export function setSessionProvisionForTests(fn: SessionProvisionFn | null) {
  sessionProvisionImpl = fn;
}
type SessionDeleteFn = (serviceId: string) => Promise<void>;
let sessionDeleteImpl: SessionDeleteFn | null = null;
export function setSessionDeleteForTests(fn: SessionDeleteFn | null) {
  sessionDeleteImpl = fn;
}
async function deleteSessionContainer(serviceId: string): Promise<void> {
  if (sessionDeleteImpl) return sessionDeleteImpl(serviceId);
  const svc = database().query<{ docker_container_id: string | null; infra_node_id: string | null }, [string]>(
    'SELECT docker_container_id, infra_node_id FROM services WHERE id = ?',
  ).get(serviceId);
  if (!svc?.docker_container_id || !svc.infra_node_id) return;
  const node = getInfraNodeWithToken(svc.infra_node_id);
  if (!node) throw new Error('infra node missing');
  await deleteContainerCore(node, svc.docker_container_id);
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
  referenceType = 'rental_session',
) {
  db.query(`INSERT INTO wallet_transactions
    (id, account_id, type, amount, balance_after, reference_type, reference_id, note, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(randomUUID(), accountId, type, amount, balanceAfter, referenceType, sessionId, note, now);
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
 * Buổi active đã qua ends_at nhưng sweep chưa kịp kết thúc (sync QR chạy
 * không qua sweep) phải được coi như đã ended: cộng giờ vào mốc quá khứ
 * là mất giờ đã trả. Buổi chưa provision xong thì đồng hồ đang dừng
 * (H6) nên ends_at quá khứ chưa phải hết giờ thật.
 */
function sessionEffectivelyEnded(session: RentalSession, now: number): boolean {
  return session.status === 'active' && session.provisioned_at !== null
    && session.ends_at !== null && session.ends_at <= now;
}

function sessionServiceStatus(
  db: ReturnType<typeof database>, session: RentalSession,
): { status: string; status_note: string | null } | null {
  if (!session.service_id) return null;
  return db.query<{ status: string; status_note: string | null }, [string]>(
    'SELECT status, status_note FROM services WHERE id = ?',
  ).get(session.service_id) ?? null;
}

/**
 * Chỉ nhận tiền phần chia/khách/cover khi buổi còn chạy thật: đang gom
 * (chưa có service), service active, hoặc pending/provisioning còn trong
 * cửa sổ cấp phát. Service failed/terminated/suspended (admin) hoặc quá
 * cửa sổ cấp phát thì tiền phải ở lại ví người trả / vào refund hold,
 * không cộng giờ cho một server sẽ không chạy.
 */
function sessionAcceptsShareMoney(
  db: ReturnType<typeof database>, session: RentalSession, now: number,
): boolean {
  if (session.status === 'collecting') return !session.service_id;
  if (session.status !== 'active' || sessionEffectivelyEnded(session, now)) return false;
  const svc = sessionServiceStatus(db, session);
  if (!svc) return false;
  if (svc.status === 'active') return true;
  if ((svc.status === 'pending' || svc.status === 'provisioning')
    && (session.provision_deadline_at === null || session.provision_deadline_at > now)) {
    return true;
  }
  return false;
}

/**
 * M2: cancel pending guest QRs (revoke/rotate/close) so a revoked link's
 * QR can no longer be paid into the session; any partial amount already
 * received for such an invoice goes to a refund hold, never the host wallet.
 */
function cancelPendingGuestPayments(
  db: ReturnType<typeof database>,
  session: RentalSession,
  now: number,
  reason: string,
): void {
  const pending = listSessionPayments(db, session.id)
    .filter((payment) => payment.kind === 'guest_share' && payment.status === 'pending');
  for (const payment of pending) {
    let invoicePaid = false;
    if (payment.invoice_id) {
      invoicePaid = db.query<{ status: string }, [string]>(
        'SELECT status FROM invoices WHERE id = ?',
      ).get(payment.invoice_id)?.status === 'paid';
      const partial = db.query<{ total: number }, [string]>(
        `SELECT COALESCE(SUM(amount_vnd), 0) AS total FROM gateway_payment_ledger
         WHERE invoice_id = ? AND disposition = 'partial'`,
      ).get(payment.invoice_id)?.total ?? 0;
      if (invoicePaid) {
        /* A1: QR đã được xác nhận paid nhưng chưa sync ghi nhận vào buổi
           mà link bị thu hồi/đổi hoặc buổi đóng: toàn bộ số tiền khách
           đã trả vào refund hold (phần partial nếu còn là một phần của
           khoản này, không hold trùng), payment về trạng thái cuối
           'refunded' để sync sau không ghi nhận/nhân đôi nữa. */
        recordGuestRefundHold(db, {
          sessionId: session.id, paymentId: payment.id, invoiceId: payment.invoice_id,
          hostAccountId: session.host_account_id, displayName: payment.display_name,
          amount: payment.amount, reason: `${reason}:paid_unsynced`, now,
        });
        if (partial > 0) {
          db.query(`UPDATE gateway_payment_ledger SET disposition = 'guest_refund_hold'
            WHERE invoice_id = ? AND disposition = 'partial'`).run(payment.invoice_id);
        }
      } else if (partial > 0) {
        recordGuestRefundHold(db, {
          sessionId: session.id, paymentId: payment.id, invoiceId: payment.invoice_id,
          hostAccountId: session.host_account_id, displayName: payment.display_name,
          amount: partial, reason: `${reason}:partial`, now,
        });
        db.query(`UPDATE gateway_payment_ledger SET disposition = 'guest_refund_hold'
          WHERE invoice_id = ? AND disposition = 'partial'`).run(payment.invoice_id);
      }
      db.query("UPDATE invoices SET status = 'cancelled' WHERE id = ? AND status = 'unpaid'")
        .run(payment.invoice_id);
      db.query("UPDATE payments SET status = 'rejected', reviewed_at = ? WHERE invoice_id = ? AND status = 'pending'")
        .run(now, payment.invoice_id);
    }
    db.query(`UPDATE rental_session_payments
      SET status = ?, credited_at = CASE WHEN ? = 1 THEN ? ELSE credited_at END
      WHERE id = ? AND status = 'pending'`)
      .run(invoicePaid ? 'refunded' : 'expired', invoicePaid ? 1 : 0, now, payment.id);
  }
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
        `Hoàn phần chia buổi chơi (${status === 'expired' ? 'hết hạn chờ gom tiền' : 'host đã huỷ buổi'})`, now);
      db.query("UPDATE rental_session_members SET status = 'refunded' WHERE id = ?").run(member.id);
    }
    if (member.invoice_id) {
      db.query("UPDATE invoices SET status = 'cancelled' WHERE id = ? AND status = 'unpaid'").run(member.invoice_id);
    }
  }
  /*
   * M2: guest money goes to an escrow refund hold (admin/manual refund),
   * NEVER the host's spendable wallet. Pending guest QRs are cancelled so
   * late money cannot credit a closed session (settle path also holds it).
   */
  cancelPendingGuestPayments(db, session, now, `session_${status}`);
  const guestPayments = listSessionPayments(db, session.id);
  for (const payment of guestPayments) {
    if (payment.kind === 'guest_share' && payment.status === 'credited') {
      recordGuestRefundHold(db, {
        sessionId: session.id, paymentId: payment.id, invoiceId: payment.invoice_id,
        hostAccountId: session.host_account_id, displayName: payment.display_name,
        amount: payment.amount, reason: `session_${status}`, now,
      });
      db.query("UPDATE rental_session_payments SET status = 'refunded' WHERE id = ?").run(payment.id);
    } else if (payment.kind === 'extend' && payment.status === 'credited') {
      /* Gia hạn đã ghi nhận mà buổi đóng trước khi chạy (vd cấp phát
         thất bại đã xử lý riêng thì trạng thái đã là 'refunded'). */
      const balanceAfter = creditWallet(db, session.host_account_id, payment.amount);
      walletLedger(db, session.host_account_id, 'refund', payment.amount, balanceAfter, session.id,
        'Hoàn khoản gia hạn buổi chơi (buổi đã đóng)', now);
      db.query("UPDATE rental_session_payments SET status = 'refunded' WHERE id = ?").run(payment.id);
    } else if (payment.kind === 'extend' && payment.status === 'pending') {
      /* A1: QR gia hạn đã paid nhưng chưa sync thì hoàn đủ vào ví host
         và chốt 'wallet_credited', không expire làm kẹt tiền; sync sau
         chỉ nhặt 'pending' nên không hoàn hai lần. */
      const invoicePaid = payment.invoice_id
        ? db.query<{ status: string }, [string]>(
          'SELECT status FROM invoices WHERE id = ?',
        ).get(payment.invoice_id)?.status === 'paid'
        : false;
      if (invoicePaid) {
        const claimed = db.query(
          "UPDATE rental_session_payments SET status = 'wallet_credited', credited_at = ? WHERE id = ? AND status = 'pending'",
        ).run(now, payment.id);
        if (claimed.changes === 1) {
          const balanceAfter = creditWallet(db, session.host_account_id, payment.amount);
          walletLedger(db, session.host_account_id, 'refund', payment.amount, balanceAfter, session.id,
            'Hoàn ví khoản gia hạn QR buổi chơi (buổi đã đóng trước khi ghi nhận)', now);
        }
      } else {
        if (payment.invoice_id) {
          db.query("UPDATE invoices SET status = 'cancelled' WHERE id = ? AND status = 'unpaid'").run(payment.invoice_id);
        }
        db.query("UPDATE rental_session_payments SET status = 'expired' WHERE id = ?").run(payment.id);
      }
    }
  }
  db.query("UPDATE rental_guest_links SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL")
    .run(now, session.id);
  /* A8: buổi đã có service mà bị đóng (hoàn tiền cấp phát thất bại) vẫn
     phải được sweep dừng container: reset dấu power để stop sweep nhặt. */
  db.query(`UPDATE rental_sessions
    SET status = ?, updated_at = ?,
      power_synced_at = CASE WHEN service_id IS NOT NULL THEN NULL ELSE power_synced_at END,
      power_attempts = CASE WHEN service_id IS NOT NULL THEN 0 ELSE power_attempts END
    WHERE id = ?`).run(status, now, session.id);
}

/**
 * Đủ tiền -> tạo order/invoice/service thật và kích hoạt buổi.
 * Chạy trong transaction của caller; trả serviceId để caller gọi
 * autoProvisionService sau khi commit.
 */
function activateSession(db: ReturnType<typeof database>, session: RentalSession, now: number, paidAmount: number): string {
  // M9: cap concurrent active sessions per host (rolls back the payment
  // transaction that triggered activation when exceeded).
  const activeCount = db.query<{ n: number }, [number, string]>(
    "SELECT COUNT(*) AS n FROM rental_sessions WHERE host_account_id = ? AND status = 'active' AND id <> ?",
  ).get(session.host_account_id, session.id)?.n ?? 0;
  if (activeCount >= SESSION_MAX_ACTIVE_PER_HOST) throw new Error('too many active sessions');
  // Bughunt45: a collecting session holds no place (free sessions must
  // not block monthly sales), so activation is the stock gate. The
  // throw rolls back the triggering payment: wallet shares are not
  // debited, QR topups stay in the member wallet / guest payment
  // stays pending for the next sync, bundle credit is not consumed.
  assertLocationStock(db, session.product_id, session.location, now);
  const startsAt = now;
  /* Giờ chơi tỉ lệ tiền đã gom: host trả trước thì chơi trước phần giờ đó,
     bạn bè trả thêm sẽ cộng giờ (xem afterSharePayment). Khách mời trả hơn
     phần chia (QR tối thiểu 2.000 ₫) thì phần hơn cũng thành giờ chơi nên
     không chặn trần ở duration_hours. */
  const endsAt = now + Math.round(session.duration_hours * 3_600_000 * (paidAmount / session.total_amount));
  const orderId = randomUUID();
  const invoiceId = randomUUID();
  const serviceId = randomUUID();
  const number = `MICA-${new Date(now).toISOString().slice(0, 10).replaceAll('-', '')}-${randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`;
  const product = db.query<{ kind: string; panel_type: string }, [string]>(
    'SELECT kind, panel_type FROM catalog_products WHERE id = ?',
  ).get(session.product_id);
  db.query(`INSERT INTO orders
    (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at, billing_anchor_at)
    VALUES (?, ?, ?, ?, ?, 'game', ?, ?, ?, ?, 1, ?, ?, 'provisioning', ?, ?)`)
    .run(orderId, session.host_account_id, session.product_id,
      `${session.product_name} · Buổi ${session.duration_hours}h`,
      product?.kind ?? 'hosting', session.location || 'Buổi chơi', session.cpu, session.ram, session.disk,
      session.monthly_price, paidAmount, now, now);
  db.query(`INSERT INTO invoices
    (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, paid_at, period_start, period_end)
    VALUES (?, ?, ?, ?, ?, 'paid', 'session', 1, ?, ?, ?, ?)`)
    .run(invoiceId, orderId, session.host_account_id, number, paidAmount, startsAt, now, startsAt, endsAt);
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
      `Buổi chơi chia tiền: chủ buổi đã trả, server bật với ${paidAmount}/${session.total_amount} ₫ đã gom`, now);
  db.query(`UPDATE rental_sessions
    SET status = 'active', service_id = ?, order_id = ?, starts_at = ?, ends_at = ?,
        provisioned_at = NULL, provision_deadline_at = ?, updated_at = ?
    WHERE id = ?`)
    .run(serviceId, orderId, startsAt, endsAt, now + SESSION_PROVISION_WINDOW_MS, now, session.id);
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
    return activateSession(db, fresh, now, paidTotal(members) + guestCreditedTotal(db, fresh.id));
  }
  if (fresh.status === 'active' && fresh.ends_at && fresh.service_id) {
    /* A2/A3 phòng thủ cuối: buổi đã qua ends_at (sweep chưa kết thúc)
       hoặc service không còn chạy thì không cộng giờ vào quá khứ/server
       chết. Các đường thu tiền đã chặn trước khi trừ/ghi nhận. */
    if (!sessionAcceptsShareMoney(db, fresh, now)) return null;
    const extraMs = Math.round(fresh.duration_hours * 3_600_000 * (amountJustPaid / fresh.total_amount));
    if (extraMs > 0) {
      const newEndsAt = fresh.ends_at + extraMs;
      /* Cộng giờ đẩy buổi ra khỏi vùng cảnh báo 15 phút thì xoá dấu đã cảnh
         báo để lần sắp hết giờ tiếp theo lại được nhắc. */
      const clearWarn = newEndsAt - now > SESSION_WARN_BEFORE_MS;
      db.query(`UPDATE rental_sessions SET ends_at = ?, updated_at = ?,
        warned_15m_at = CASE WHEN ? = 1 THEN NULL ELSE warned_15m_at END WHERE id = ?`)
        .run(newEndsAt, now, clearWarn ? 1 : 0, fresh.id);
      db.query('UPDATE services SET expires_at = ? WHERE id = ?').run(newEndsAt, fresh.service_id);
      if (fresh.order_id) db.query('UPDATE orders SET amount = amount + ? WHERE id = ?').run(amountJustPaid, fresh.order_id);
    }
  }
  return null;
}

/**
 * H6: reconcile a session whose provisioning just finished (or was done
 * manually by an admin). Success shifts the whole clock by the provision
 * delay so paid play time is never burned while pending; failure refunds
 * every share (and restores a bundle credit) instead of stranding money.
 */
export function settleSessionProvisioning(serviceId: string, now = Date.now()): 'provisioned' | 'refunded' | 'pending' | 'none' {
  ensureSessionRentalTables();
  const db = database();
  const run = db.transaction((): 'provisioned' | 'refunded' | 'pending' | 'none' => {
    const session = db.query<RentalSession, [string]>(
      'SELECT * FROM rental_sessions WHERE service_id = ?',
    ).get(serviceId);
    if (!session) return 'none';
    const svc = db.query<{ status: string }, [string]>(
      'SELECT status FROM services WHERE id = ?',
    ).get(serviceId);
    if (!svc) return 'none';
    /* A8: cấp phát xong muộn sau khi buổi đã hoàn tiền/đóng — container
       đang chạy cho một buổi cancelled phải bị tạm ngưng + dừng thật,
       không để chạy miễn phí ngoài sweep. */
    if (session.status === 'cancelled' || session.status === 'expired') {
      if (['active', 'pending', 'provisioning', 'failed'].includes(svc.status)) {
        db.query(`UPDATE services SET status = 'suspended',
          status_note = 'Buổi chơi đã hoàn tiền do không cấp phát được'
          WHERE id = ?`).run(serviceId);
        db.query(`UPDATE rental_sessions
          SET power_synced_at = NULL, power_attempts = 0, updated_at = ?
          WHERE id = ?`).run(now, session.id);
        return 'refunded';
      }
      return svc.status === 'suspended' && !session.power_synced_at ? 'refunded' : 'none';
    }
    if (session.status !== 'active' || session.provisioned_at) return 'none';
    if (svc.status === 'active') {
      const delay = Math.max(0, now - (session.starts_at ?? now));
      if (delay > 0 && session.ends_at) {
        const newEndsAt = session.ends_at + delay;
        db.query('UPDATE rental_sessions SET starts_at = ?, ends_at = ?, provisioned_at = ?, updated_at = ? WHERE id = ?')
          .run(now, newEndsAt, now, now, session.id);
        db.query('UPDATE services SET expires_at = ? WHERE id = ?').run(newEndsAt, serviceId);
      } else {
        db.query('UPDATE rental_sessions SET provisioned_at = ?, updated_at = ? WHERE id = ?')
          .run(now, now, session.id);
      }
      return 'provisioned';
    }
    if (svc.status === 'failed' || svc.status === 'terminated') {
      refundUnprovisionedSession(db, session, now, 'cấp phát thất bại');
      return 'refunded';
    }
    return 'pending';
  });
  const outcome = run.immediate();
  /* A8: hoàn tiền xong phải dừng container thật ngay (không chờ sweep
     định kỳ); sweep stop cũng nhặt cancelled nên lỗi ở đây được thử lại. */
  if (outcome === 'refunded') {
    void stopEndedSessionContainers(now).catch(() => undefined);
  }
  return outcome;
}

function refundUnprovisionedSession(
  db: ReturnType<typeof database>,
  session: RentalSession,
  now: number,
  reason: string,
) {
  if (session.bundle_id) {
    /* Give the bundle credit back: the session never ran.
       A7: chỉ bundle còn hạn (active/exhausted chưa quá expires_at) mới
       nhận lại credit dùng tiếp. Bundle đã refunded (phần chưa dùng đã
       hoàn tiền, credit này chưa), đã expired, hoặc exhausted-quá-hạn
       thì hoàn riêng credit này vào ví theo price_per_session — không
       revive toàn bộ credit còn lại đã hết hạn, không để mất credit. */
    const bundle = db.query<{
      status: SessionBundleStatus; expires_at: number; price_per_session: number;
    }, [string]>(
      'SELECT status, expires_at, price_per_session FROM session_bundles WHERE id = ?',
    ).get(session.bundle_id);
    if (bundle && (bundle.status === 'active' || bundle.status === 'exhausted')
      && bundle.expires_at > now) {
      db.query(`UPDATE session_bundles
        SET sessions_used = MAX(0, sessions_used - 1), status = 'active', updated_at = ?
        WHERE id = ?`).run(now, session.bundle_id);
    } else if (bundle) {
      const balanceAfter = creditWallet(db, session.host_account_id, bundle.price_per_session);
      walletLedger(db, session.host_account_id, 'refund', bundle.price_per_session,
        balanceAfter, session.bundle_id,
        'Hoàn 1 buổi gói chưa chạy được (server không cấp phát được)', now, 'session_bundle');
    }
    // Bundle host member "paid" with a credit, not wallet money: refunding
    // it to the wallet would mint money. Mark refunded without credit.
    db.query(`UPDATE rental_session_members SET status = 'refunded'
      WHERE session_id = ? AND is_host = 1 AND status = 'paid'`).run(session.id);
  }
  // L13: extension payments (wallet or QR) made during the unprovisioned
  // window are refunded too — the session never ran.
  for (const payment of listSessionPayments(db, session.id)) {
    if (payment.kind === 'extend' && payment.status === 'credited') {
      const balanceAfter = creditWallet(db, session.host_account_id, payment.amount);
      walletLedger(db, session.host_account_id, 'refund', payment.amount, balanceAfter, session.id,
        'Hoàn khoản gia hạn buổi chơi (server không cấp phát được)', now);
      db.query("UPDATE rental_session_payments SET status = 'refunded' WHERE id = ?").run(payment.id);
    }
  }
  refundAndClose(db, session, 'cancelled', now);
  if (session.service_id) {
    db.query(`UPDATE services SET status = 'suspended',
      status_note = 'Buổi chơi đã hoàn tiền do không cấp phát được'
      WHERE id = ? AND status IN ('pending', 'provisioning', 'active', 'failed')`)
      .run(session.service_id);
    try {
      db.query(`INSERT INTO service_events (service_id, actor_account_id, event_type, from_status, to_status, note, created_at)
        VALUES (?, NULL, 'status', 'pending', 'suspended', ?, ?)`)
        .run(session.service_id, `Buổi chơi hoàn tiền toàn bộ: ${reason}, đồng hồ chơi chưa từng chạy`, now);
    } catch { /* best-effort */ }
  }
}

function provisionInBackground(serviceId: string | null, hostAccountId: number) {
  if (!serviceId) return;
  void (async () => {
    try {
      if (sessionProvisionImpl) await sessionProvisionImpl(serviceId, hostAccountId);
      else await autoProvisionService(serviceId, hostAccountId, false);
    } catch { /* settle below reads the resulting service status */ }
    try { settleSessionProvisioning(serviceId); } catch { /* sweep retries */ }
  })();
}

export interface SessionProductOption {
  id: string;
  name: string;
  cpu: string;
  ram: string;
  disk: string;
  monthly_price: number;
  locations: string[];
  /** Ux14: same per-location stock truth as the order pages. */
  location_remaining: Record<string, number | null>;
  /** Giá buổi 3h/5h + gia hạn/giờ theo RAM (đã gồm override admin). */
  session_3h_vnd: number;
  session_5h_vnd: number;
  session_extend_hourly_vnd: number;
  /** Ux16: provisioned version/type, e.g. "Minecraft Folia 1.21.4". */
  version_label: string | null;
}


/**
 * Bughunt24: licensing hold applies to legacy sessions/bundles too —
 * share payments, host cover, guest QR, extension and bundle redeem
 * are all new money for hosting the game. Creation paths were guarded
 * in the licensing rounds; these continuation paths were not.
 */
function sessionProductSellable(db: ReturnType<typeof database>, productId: string): boolean {
  const row = db.query<{ provision_config: string | null }, [string]>(
    'SELECT provision_config FROM catalog_products WHERE id = ?',
  ).get(productId);
  // Product row gone: the session snapshot cannot prove sellability,
  // but deleting a product must not strand paid sessions' refunds —
  // only a known non-sellable egg blocks.
  if (!row) return true;
  return gspPolicyForEggId(eggIdFromProvisionConfig(row.provision_config)).sellable;
}

/** Bughunt26: a session plan must actually provision — readable RAM
 *  (list pricing throws on legacy '—' rows and 500'd the whole
 *  catalog), a real location, and a Docker image. */
function sessionProductLocations(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
        .map((v) => v.trim());
    }
  } catch { /* locations hỏng -> chưa bán buổi */ }
  return [];
}

function sessionProductOrderable(row: {
  ram: string; locations: string; provision_config: string | null;
}): boolean {
  if (parseRamGb(row.ram) === null) return false;
  if (!sessionProductLocations(row.locations).length) return false;
  try {
    const prov = JSON.parse(row.provision_config ?? '{}') as Record<string, unknown>;
    return Boolean(String(prov.dockerImage ?? prov.image ?? '').trim());
  } catch { return false; }
}

/** Ux16: provisioned version/type label for a session product, so
 *  host/friend/guest see e.g. "Minecraft Folia 1.21.4" before paying,
 *  not just the plan name. Null when the product row/config is gone. */
function sessionVersionLabel(db: ReturnType<typeof database>, productId: string): string | null {
  const row = db.query<{ provision_config: string | null }, [string]>(
    'SELECT provision_config FROM catalog_products WHERE id = ?',
  ).get(productId);
  return provisionedVersionLabelFromJson(row?.provision_config);
}

/** Bughunt51: shipped player-slot maximum of the session's game, so
 *  a friend paying a share sees the real cap (Rust ships 50, not the
 *  2-100 guidance range) before paying. Null when Micahost presets
 *  no number for the game. */
export interface SessionSlotDefault { max: number; mode: SlotMode }
function sessionSlotDefault(
  db: ReturnType<typeof database>, productId: string,
): SessionSlotDefault | null {
  const row = db.query<{ provision_config: string | null }, [string]>(
    'SELECT provision_config FROM catalog_products WHERE id = ?',
  ).get(productId);
  if (!row?.provision_config) return null;
  let cfg: Record<string, unknown>;
  try { cfg = JSON.parse(row.provision_config) as Record<string, unknown>; }
  catch { return null; }
  const eggId = typeof cfg.eggId === 'string' ? cfg.eggId : null;
  if (!eggId) return null;
  const env = resolvedProvisionEnv({
    eggId,
    env: typeof cfg.env === 'string' ? cfg.env : undefined,
    environmentJson: typeof cfg.environmentJson === 'string' ? cfg.environmentJson : undefined,
  });
  const info = slotInfoForEgg(gameEggById(eggId), env);
  return info ? { max: info.max, mode: info.mode } : null;
}

function assertSessionSellable(db: ReturnType<typeof database>, productId: string) {
  if (!sessionProductSellable(db, productId)) {
    throw new Error('game licensing hold');
  }
}

export function listSessionProducts(): SessionProductOption[] {
  ensureSessionRentalTables();
  const rows = database().query<{
    id: string; name: string; cpu: string; ram: string; disk: string;
    monthly_price: number; locations: string; provision_config: string | null;
    location_stock: string | null;
  }, []>(`
    SELECT id, name, cpu, ram, disk, monthly_price, locations, provision_config, location_stock FROM catalog_products
    WHERE panel_type = 'game' AND enabled = 1 AND is_template = 0 AND monthly_price > 0
    ORDER BY monthly_price ASC, name ASC
  `).all();
  // GSP: non-sellable games (licensing hold) never appear as session
  // products, even if a legacy product row is enabled.
  return rows.filter((row) =>
    gspPolicyForEggId(eggIdFromProvisionConfig(row.provision_config)).sellable
    && sessionProductOrderable(row),
  ).map((row) => {
    const locations = sessionProductLocations(row.locations);
    const overrides = sessionPriceOverrides(row.provision_config);
    const { provision_config: _ignored, location_stock: _stock, ...rest } = row;
    // Ux14 + bughunt45: same live-reservation remaining truth as the
    // order pages (expired/retained services hold no place).
    const location_remaining = locationRemaining(database(), row.id, locations, row.location_stock);
    return {
      ...rest,
      locations,
      location_remaining,
      session_3h_vnd: sessionPriceVnd(row.ram, 3, overrides.session3hPriceVnd),
      session_5h_vnd: sessionPriceVnd(row.ram, 5, overrides.session3hPriceVnd),
      session_extend_hourly_vnd: sessionExtendVnd(row.ram, 1, overrides.sessionExtendHourlyVnd),
      version_label: provisionedVersionLabelFromJson(row.provision_config),
    };
  });
}

/** Promo buổi đầu còn dùng được không (cùng điều kiện createRentalSession
 *  áp giá) — UI xem trước giá phải khớp số tiền thật sẽ thu. */
export function firstSessionPromoEligible(accountId: number): boolean {
  ensureSessionRentalTables();
  const cfg = getPricingConfig();
  if (!cfg.promo.firstSessionEnabled) return false;
  const db = database();
  const paidBefore = db.query<{ n: number }, [number, number, number]>(`
        SELECT COUNT(*) AS n FROM rental_session_members m
        JOIN rental_sessions s ON s.id = m.session_id
        WHERE m.account_id = ? AND m.is_host = 1 AND m.status = 'paid'
        UNION ALL SELECT COUNT(*) FROM rental_sessions
          WHERE host_account_id = ? AND is_promo = 1
            AND status IN ('cancelled', 'expired')
            AND EXISTS (SELECT 1 FROM rental_session_members m2
              WHERE m2.session_id = rental_sessions.id AND m2.is_host = 1
                AND m2.paid_amount > 0)
        UNION ALL SELECT COUNT(*) FROM session_bundles
          WHERE account_id = ? AND status <> 'refunded'
      `).all(accountId, accountId, accountId)
        .reduce((sum, row) => sum + row.n, 0);
  const promoCollecting = db.query<{ n: number }, [number]>(
    `SELECT COUNT(*) AS n FROM rental_sessions
         WHERE host_account_id = ? AND is_promo = 1 AND status = 'collecting'`,
  ).get(accountId)?.n ?? 0;
  return paidBefore === 0 && promoCollecting === 0;
}

export function createRentalSession(input: {
  hostAccountId: number;
  productId: string;
  durationHours: number;
  splitCount: number;
  title?: string;
  location?: string;
  now?: number;
  idempotencyKey?: string;
}): RentalSession {
  // M6/M9: double-submit tạo buổi dùng chung một key, không tạo 2 buổi.
  if (input.idempotencyKey) return runIdempotentSync(
    { accountId: input.hostAccountId, action: 'session-create', key: input.idempotencyKey,
      fingerprint: idempotencyFingerprint([input.productId, input.durationHours, input.splitCount, input.title ?? '', input.location ?? '']) },
    () => createRentalSession({ ...input, idempotencyKey: undefined }),
  );
  ensureSessionRentalTables();
  const db = database();
  const now = input.now ?? Date.now();
  const title = (input.title ?? '').trim().replace(/\s+/g, ' ').slice(0, 80);
  if (/[<>]/.test(title)) throw new Error('invalid title');
  sessionPriceVnd(4, input.durationHours); // validate duration range
  splitShares(1_000_000, input.splitCount); // validate split range

  const run = db.transaction(() => {
    const collecting = db.query<{ n: number }, [number]>(
      "SELECT COUNT(*) AS n FROM rental_sessions WHERE host_account_id = ? AND status = 'collecting'",
    ).get(input.hostAccountId)?.n ?? 0;
    if (collecting >= SESSION_MAX_COLLECTING_PER_HOST) throw new Error('too many collecting sessions');
    const product = db.query<{
      id: string; name: string; cpu: string; ram: string; disk: string;
      monthly_price: number | null; locations: string; provision_config: string | null;
    }, [string]>(`
      SELECT id, name, cpu, ram, disk, monthly_price, locations, provision_config FROM catalog_products
      WHERE id = ? AND panel_type = 'game' AND enabled = 1 AND is_template = 0 AND monthly_price > 0
    `).get(input.productId);
    if (!product || !product.monthly_price) throw new Error('product unavailable');
    // GSP licensing hold: session rental is still selling hosting.
    if (!gspPolicyForEggId(eggIdFromProvisionConfig(product.provision_config)).sellable) {
      throw new Error('game licensing hold');
    }
    if (!sessionProductOrderable(product)) throw new Error('product unavailable');
    const locations = sessionProductLocations(product.locations);
    // Bughunt45: sold-out/invalid location is refused, never silently
    // substituted with locations[0].
    const location = resolveStockedLocation(db, product.id, locations, input.location, now);
    const overrides = sessionPriceOverrides(product.provision_config);
    let totalAmount = sessionPriceVnd(product.ram, input.durationHours, overrides.session3hPriceVnd);
    /* Promo buổi đầu 9.000 ₫ (≤4GB, 3h, một lần/tài khoản): chỉ khi host
       chưa từng trả tiền buổi nào (kể cả đổi gói buổi) — pricing mục 5. */
    const cfg = getPricingConfig();
    const ramGb = parseRamGb(product.ram);
    let isPromo = 0;
    if (cfg.promo.firstSessionEnabled && input.durationHours === 3
      && ramGb !== null && ramGb <= 4 && totalAmount > cfg.promo.firstSessionVnd) {
      if (firstSessionPromoEligible(input.hostAccountId)) {
        totalAmount = cfg.promo.firstSessionVnd;
        isPromo = 1;
      }
    }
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
       collect_deadline_at, created_at, updated_at, is_promo)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'collecting', ?, ?, ?, ?, ?)`)
      .run(sessionId, input.hostAccountId, product.id, product.name, product.cpu, product.ram,
        product.disk, location, title, input.durationHours, input.splitCount,
        product.monthly_price, totalAmount, inviteCode,
        now + SESSION_COLLECT_WINDOW_MS, now, now, isPromo);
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
  version_label: string | null;
  slot_default: SessionSlotDefault | null;
  host_display_name: string;
  member_count: number;
  friend_share: number;
  paid_total: number;
  already_member: boolean;
}

let lastPreviewSweepAt = 0;
/* Web-surface bughunt: anonymous join-preview limiter must live at
 * module level — a limiter created in Astro frontmatter is rebuilt
 * empty on every request and never trips. */
const joinPreviewLimiter = new RateLimiter();
export function joinPreviewRateLimited(ip: string): boolean {
  return !joinPreviewLimiter.allow(`join-preview:${ip || 'unknown'}`, 60, 60_000);
}
export function getInvitePreview(code: string, accountId: number, now = Date.now()): InvitePreview | null {
  ensureSessionRentalTables();
  // L5: preview is reachable anonymously; the multi-table sweep runs
  // at most once a minute on this path (the scheduler sweeps anyway),
  // so anon hits cannot amplify into repeated full scans/writes.
  if (now - lastPreviewSweepAt >= 60_000) {
    lastPreviewSweepAt = now;
    sweepRentalSessions(now);
  }
  const db = database();
  const session = db.query<RentalSession, [string]>(
    'SELECT * FROM rental_sessions WHERE invite_code = ?',
  ).get(normalizeInviteCode(code)) ?? null;
  if (!session) return null;
  const members = listMembers(db, session.id);
  // M4: preview is an oracle for ended sessions — only joinable sessions
  // (collecting before deadline, or active) and existing members may preview.
  const alreadyMember = members.some((m) => m.account_id === accountId);
  const joinable = session.status === 'active'
    || (session.status === 'collecting' && now <= session.collect_deadline_at);
  if (!alreadyMember && !joinable) return null;
  const host = members.find((m) => m.is_host === 1);
  return {
    session,
    version_label: sessionVersionLabel(db, session.product_id),
    slot_default: sessionSlotDefault(db, session.product_id),
    host_display_name: host ? shortDisplayName(host.display_name) : 'Chủ buổi',
    member_count: members.length,
    /* Ux13: bundle seats are host-covered (join charges 0), and guest
       QR money already collected counts toward the preview total. */
    friend_share: session.bundle_id
      ? 0
      : splitShares(session.total_amount, session.split_count).friendShare,
    paid_total: paidTotal(members) + guestCreditedTotal(db, session.id),
    already_member: alreadyMember,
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
    assertSessionSellable(db, session.product_id);
    if (!['collecting', 'active'].includes(session.status)) throw new Error('session not collecting');
    if (session.status === 'collecting' && now > session.collect_deadline_at) throw new Error('session not collecting');
    if (members.length >= session.split_count) throw new Error('session full');
    /* Buổi đổi từ gói: chủ buổi đã bao trọn, bạn vào theo ghế không phải trả. */
    const friendShare = session.bundle_id
      ? 0
      : splitShares(session.total_amount, session.split_count).friendShare;
    const memberStatus = session.bundle_id ? 'paid' : 'unpaid';
    /* Người từng rời buổi quay lại: hồi sinh dòng member cũ (UNIQUE session+account). */
    const left = db.query<{ id: string }, [string, number]>(
      "SELECT id FROM rental_session_members WHERE session_id = ? AND account_id = ? AND status = 'left'",
    ).get(session.id, accountId);
    if (left) {
      db.query(`UPDATE rental_session_members
        SET status = ?, share_amount = ?, paid_amount = 0, invoice_id = NULL, paid_at = ?, joined_at = ?
        WHERE id = ?`).run(memberStatus, friendShare, session.bundle_id ? now : null, now, left.id);
    } else {
      db.query(`INSERT INTO rental_session_members
        (id, session_id, account_id, is_host, share_amount, status, paid_at, joined_at)
        VALUES (?, ?, ?, 0, ?, ?, ?, ?)`)
        .run(randomUUID(), session.id, accountId, friendShare, memberStatus,
          session.bundle_id ? now : null, now);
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

let lastViewSweepAt = 0;
function sweepForRead(nowMs: number) {
  // L16 (bughunt13): read paths throttle sweeps like the list does;
  // scheduler + action paths still sweep immediately.
  if (nowMs - lastViewSweepAt >= 5_000) {
    lastViewSweepAt = nowMs;
    sweepRentalSessions(nowMs);
  }
}

function sessionServiceAddress(
  db: ReturnType<typeof database>,
  session: RentalSession,
  canSee: boolean,
): string | null {
  if (!session.service_id || session.status !== 'active') return null;
  if (!canSee) return null;
  const row = db.query<{ hostname: string | null; ip_address: string | null; published_host_port: number | null; node_nat_public_host: string | null; nat_public_host: string | null }, [string]>(
    `SELECT s.hostname, s.ip_address, s.published_host_port, s.nat_public_host,
       n.nat_public_host AS node_nat_public_host
     FROM services s LEFT JOIN infra_nodes n ON n.id = s.infra_node_id
     WHERE s.id = ?`,
  ).get(session.service_id);
  if (!row) return null;
  let syncedAddress: string | null = null;
  try {
    const subdomain = getGameSubdomain(session.service_id);
    if (subdomain.enabled && subdomain.providerConfigured
      && subdomain.syncStatus === 'synced') syncedAddress = subdomain.address;
  } catch { /* subdomain table unavailable: fall back to host/IP */ }
  return selectPublicWakeAddress({
    syncedAddress,
    publicHost: row.node_nat_public_host || row.nat_public_host,
    hostname: row.hostname,
    ipAddress: row.ip_address,
    port: row.published_host_port,
  });
}

export function getRentalSessionView(sessionId: string, accountId: number): RentalSessionView | null {
  ensureSessionRentalTables();
  sweepForRead(Date.now());
  syncSessionSharePayments(sessionId);
  const db = database();
  const session = getSessionRow(db, sessionId);
  if (!session) return null;
  const members = listMembers(db, session.id);
  const me = members.find((m) => m.account_id === accountId) ?? null;
  if (!me) return null;
  const guestPaid = guestCreditedTotal(db, session.id);
  const paid = paidTotal(members) + guestPaid;
  const serviceStatus = session.service_id
    ? db.query<{ status: string }, [string]>('SELECT status FROM services WHERE id = ?')
      .get(session.service_id)?.status ?? null
    : null;
  const hasGuestLink = Boolean(db.query<{ jti: string }, [string, number]>(
    `SELECT jti FROM rental_guest_links
     WHERE session_id = ? AND revoked_at IS NULL AND expires_at > ? LIMIT 1`,
  ).get(session.id, Date.now()));
  return {
    session,
    members,
    paid_total: paid,
    guest_paid_total: guestPaid,
    /* Ux13: pending/expired guest QRs are not paid rows. */
    guest_payments: listSessionPayments(db, session.id).filter((p) => p.kind === 'guest_share' && p.status === 'credited'),
    remaining_amount: Math.max(0, session.total_amount - paid),
    is_host: session.host_account_id === accountId,
    my_member: me,
    service_status: serviceStatus,
    has_guest_link: hasGuestLink,
    service_address: sessionServiceAddress(db, session, me.is_host === 1 || me.status === 'paid'),
    version_label: sessionVersionLabel(db, session.product_id),
    slot_default: sessionSlotDefault(db, session.product_id),
  };
}

let lastListSweepAt = 0;
let lastListSyncAt = 0;
export function listMyRentalSessions(accountId: number): RentalSessionView[] {
  ensureSessionRentalTables();
  // L13: list views re-swept the whole table per render; scheduler and
  // action paths still sweep immediately, list is throttled to 10s.
  const nowMs = Date.now();
  if (nowMs - lastListSweepAt >= 10_000) {
    lastListSweepAt = nowMs;
    sweepRentalSessions(nowMs);
  }
  const db = database();
  const idRows = db.query<{ id: string }, [number]>(`
    SELECT s.id FROM rental_sessions s
    JOIN rental_session_members m ON m.session_id = s.id AND m.account_id = ? AND m.status <> 'left'
    ORDER BY s.created_at DESC LIMIT 50
  `).all(accountId);
  if (!idRows.length) return [];
  // Perf 2026-12-27: was getRentalSessionView() per row — each re-ran
  // syncSessionSharePayments(sessionId) plus ~6 queries (~400 queries,
  // 67ms median for 50 sessions seeded). One global sync (same sweep
  // the 60s scheduler runs) + batched reads build identical views.
  // B7: global sync throttled like the sweep — a list render must not
  // re-sync every session in the system; detail view syncs its own.
  if (nowMs - lastListSyncAt >= 10_000) {
    lastListSyncAt = nowMs;
    syncSessionSharePayments(undefined, nowMs);
  }
  const ids = idRows.map((row) => row.id);
  const marks = ids.map(() => '?').join(', ');
  const sessions = new Map(
    db.query<RentalSession, string[]>(`SELECT * FROM rental_sessions WHERE id IN (${marks})`)
      .all(...ids).map((row) => [row.id, row]),
  );
  const membersBySession = new Map<string, RentalMember[]>();
  for (const member of db.query<RentalMember, string[]>(`
    SELECT m.*,
      CASE
        WHEN TRIM(COALESCE(a.username, '')) <> '' THEN a.username
        WHEN TRIM(COALESCE(a.full_name, '')) <> '' THEN a.full_name
        ELSE 'Người dùng Micahost'
      END AS display_name
    FROM rental_session_members m
    JOIN accounts a ON a.id = m.account_id
    WHERE m.session_id IN (${marks}) AND m.status <> 'left'
    ORDER BY m.session_id, m.is_host DESC, m.joined_at ASC
  `).all(...ids)) {
    const list = membersBySession.get(member.session_id) ?? [];
    list.push(member);
    membersBySession.set(member.session_id, list);
  }
  const guestPaymentsBySession = new Map<string, RentalSessionPayment[]>();
  const guestPaidBySession = new Map<string, number>();
  for (const payment of db.query<RentalSessionPayment, string[]>(
    `SELECT * FROM rental_session_payments WHERE session_id IN (${marks}) ORDER BY session_id, created_at ASC`,
  ).all(...ids)) {
    if (payment.kind !== 'guest_share' || payment.status !== 'credited') continue;
    const list = guestPaymentsBySession.get(payment.session_id) ?? [];
    list.push(payment);
    guestPaymentsBySession.set(payment.session_id, list);
    if (payment.status === 'credited') {
      guestPaidBySession.set(payment.session_id, (guestPaidBySession.get(payment.session_id) ?? 0) + payment.amount);
    }
  }
  const serviceIds = [...sessions.values()].map((row) => row.service_id).filter((id): id is string => Boolean(id));
  const serviceStatus = new Map<string, string>();
  if (serviceIds.length) {
    for (const row of db.query<{ id: string; status: string }, string[]>(
      `SELECT id, status FROM services WHERE id IN (${serviceIds.map(() => '?').join(', ')})`,
    ).all(...serviceIds)) serviceStatus.set(row.id, row.status);
  }
  const guestLinkSessions = new Set(
    db.query<{ session_id: string }, (string | number)[]>(
      `SELECT DISTINCT session_id FROM rental_guest_links
       WHERE session_id IN (${marks}) AND revoked_at IS NULL AND expires_at > ?`,
    ).all(...ids, nowMs).map((row) => row.session_id),
  );
  const views: RentalSessionView[] = [];
  for (const id of ids) {
    const session = sessions.get(id);
    if (!session) continue;
    const members = membersBySession.get(id) ?? [];
    const me = members.find((m) => m.account_id === accountId) ?? null;
    if (!me) continue;
    const guestPaid = guestPaidBySession.get(id) ?? 0;
    const paid = paidTotal(members) + guestPaid;
    views.push({
      session,
      members,
      paid_total: paid,
      guest_paid_total: guestPaid,
      guest_payments: guestPaymentsBySession.get(id) ?? [],
      remaining_amount: Math.max(0, session.total_amount - paid),
      is_host: session.host_account_id === accountId,
      my_member: me,
      service_status: session.service_id ? serviceStatus.get(session.service_id) ?? null : null,
      has_guest_link: guestLinkSessions.has(id),
      service_address: null,
      version_label: sessionVersionLabel(db, session.product_id),
    slot_default: sessionSlotDefault(db, session.product_id),
    });
  }
  return views;
}

/** Trả phần của mình bằng số dư ví. Kích hoạt buổi nếu đủ tiền. */
export function payShareWithWallet(sessionId: string, accountId: number, now = Date.now(), idempotencyKey?: string): { alreadyPaid: boolean; activatedServiceId: string | null } {
  if (idempotencyKey) return runIdempotentSync(
    { accountId, action: 'session-pay-wallet', key: idempotencyKey, fingerprint: idempotencyFingerprint([sessionId]) },
    () => payShareWithWallet(sessionId, accountId, now),
  );
  ensureSessionRentalTables();
  sweepRentalSessions(now);
  const db = database();
  const run = db.transaction(() => {
    const { session, me } = requireMemberSession(db, sessionId, accountId);
    assertSessionSellable(db, session.product_id);
    if (!['collecting', 'active'].includes(session.status)) throw new Error('session not collecting');
    if (me.status === 'paid') return { alreadyPaid: true, activatedServiceId: null as string | null };
    if (me.status !== 'unpaid') throw new Error('member not payable');
    // A2/A3: không thu tiền cho buổi đã qua giờ/service đã chết.
    if (!sessionAcceptsShareMoney(db, session, now)) throw new Error('session not collecting');
    const balanceAfter = debitWallet(db, accountId, me.share_amount);
    walletLedger(db, accountId, 'payment', -me.share_amount, balanceAfter, session.id,
      `Trả phần chia buổi chơi (${session.product_name} ${session.duration_hours}h)`, now);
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
  // Bughunt24: licensing error wins over checkout-unavailable so the
  // customer sees the real reason (UI maps it to plain copy).
  assertSessionSellable(database(), requireMemberSession(database(), sessionId, accountId).session.product_id);
  if (!isCheckoutAvailable()) throw new Error('checkout unavailable');
  const db = database();
  const run = db.transaction(() => {
    const { session, me } = requireMemberSession(db, sessionId, accountId);
    assertSessionSellable(db, session.product_id);
    if (!['collecting', 'active'].includes(session.status)) throw new Error('session not collecting');
    if (me.status === 'paid') throw new Error('already paid');
    if (me.status !== 'unpaid') throw new Error('member not payable');
    if (!sessionAcceptsShareMoney(db, session, now)) throw new Error('session not collecting');
    if (me.invoice_id) {
      const existing = db.query<{ id: string; number: string; amount: number; status: string }, [string]>(
        'SELECT id, number, amount, status FROM invoices WHERE id = ?',
      ).get(me.invoice_id);
      if (existing && existing.status === 'unpaid' && existing.amount === Math.max(me.share_amount, SESSION_QR_MIN_TOPUP_VND)) {
        return { invoiceId: existing.id, number: existing.number, amount: existing.amount, shareAmount: me.share_amount, reused: true };
      }
      if (existing && existing.status === 'paid') throw new Error('payment syncing');
    }
    db.query(`INSERT OR IGNORE INTO catalog_products
      (id, kind, panel_type, name, cpu, ram, disk, use_case, monthly_price, locations, enabled, is_template, updated_at)
      VALUES (?, 'hosting', 'wallet', 'Nạp tiền vào ví Micahost', '-', '-', '-', 'Nạp số dư ví trả trước', NULL, '[]', 0, 0, ?)`)
      .run(walletTopupProductId, now);
    const topupAmount = Math.max(me.share_amount, SESSION_QR_MIN_TOPUP_VND);
    const orderId = randomUUID();
    const invoiceId = randomUUID();
    const number = `MICA-${new Date(now).toISOString().slice(0, 10).replaceAll('-', '')}-${randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`;
    db.query(`INSERT INTO orders
      (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
      VALUES (?, ?, ?, ?, 'hosting', 'wallet', 'Ví tài khoản', '-', '-', '-', 1, ?, ?, 'pending_payment', ?)`)
      .run(orderId, accountId, walletTopupProductId,
        'Phần chia buổi chơi', topupAmount, topupAmount, now);
    // L4: QR phần chia buổi không hưởng bonus nạp ví (snapshot 0).
    db.query(`INSERT INTO invoices
      (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end, topup_bonus_vnd)
      VALUES (?, ?, ?, ?, ?, 'unpaid', 'topup', 1, ?, ?, ?, 0)`)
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
        // Bughunt24: licensing-held session — do not debit the share;
        // the QR topup stays in the member's wallet.
        if (!sessionProductSellable(db, session.product_id)) return null;
        // A2/A3: buổi đã qua ends_at hoặc service failed/terminated/
        // suspended/quá cửa sổ cấp phát thì không trừ ví; tiền nạp ở lại
        // ví member (host đánh thức lại trong grace thì sync sau trừ).
        if (!sessionAcceptsShareMoney(db, session, now)) return null;
        const member = db.query<RentalMember, [string]>(
          "SELECT *, '' AS display_name FROM rental_session_members WHERE id = ?",
        ).get(row.member_id);
        if (!member || member.status !== 'unpaid') return null;
        const balanceAfter = debitWallet(db, member.account_id, member.share_amount);
        walletLedger(db, member.account_id, 'payment', -member.share_amount, balanceAfter, session.id,
          'Trả phần chia buổi chơi qua VietQR', now);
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
  /* Khoản khách mời/gia hạn QR đi cùng vòng đồng bộ này. */
  return synced + syncSessionPayments(sessionId, now);
}

/** Host trả nốt phần còn thiếu (vd bạn bè chưa đủ người) bằng ví. */
export function coverRemainingWithWallet(sessionId: string, accountId: number, now = Date.now(), idempotencyKey?: string): { covered: number; activatedServiceId: string | null } {
  if (idempotencyKey) return runIdempotentSync(
    { accountId, action: 'session-cover', key: idempotencyKey, fingerprint: idempotencyFingerprint([sessionId]) },
    () => coverRemainingWithWallet(sessionId, accountId, now),
  );
  ensureSessionRentalTables();
  sweepRentalSessions(now);
  syncSessionSharePayments(sessionId, now);
  const db = database();
  const run = db.transaction(() => {
    const { session, members, me } = requireMemberSession(db, sessionId, accountId);
    assertSessionSellable(db, session.product_id);
    if (session.host_account_id !== accountId) throw new Error('host only');
    if (!['collecting', 'active'].includes(session.status)) throw new Error('session not collecting');
    const remaining = session.total_amount - paidTotal(members) - guestCreditedTotal(db, session.id);
    if (remaining <= 0) {
      /* A5: bạn bè/khách đã trả đủ 100% nhưng host chưa trả phần mình:
         đánh dấu host đã trả (không trừ ví host — tiền đã gom đủ) rồi
         kích hoạt, thay vì trả ok mà buổi không bao giờ bật. */
      if (session.status === 'collecting' && me.status !== 'paid') {
        db.query("UPDATE rental_session_members SET status = 'paid', paid_at = COALESCE(paid_at, ?) WHERE id = ?")
          .run(now, me.id);
      }
      return { covered: 0, activatedServiceId: afterSharePayment(db, session, 0, now) };
    }
    // A2/A3: không cover cho buổi đã qua giờ/service đã chết.
    if (!sessionAcceptsShareMoney(db, session, now)) throw new Error('session not collecting');
    const balanceAfter = debitWallet(db, accountId, remaining);
    walletLedger(db, accountId, 'payment', -remaining, balanceAfter, session.id,
      'Host trả nốt phần còn thiếu buổi chơi', now);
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

/**
 * Bughunt42: host rotates the invite code (leaked code / free bundle
 * seats). The old code stops joining/previewing immediately; existing
 * members stay. Host-only, collecting/active only.
 */
export function rotateInviteCode(sessionId: string, accountId: number, now = Date.now()): { inviteCode: string } {
  ensureSessionRentalTables();
  const db = database();
  const run = db.transaction(() => {
    const { session } = requireMemberSession(db, sessionId, accountId);
    if (session.host_account_id !== accountId) throw new Error('host only');
    if (!['collecting', 'active'].includes(session.status)) throw new Error('session not collecting');
    const inviteCode = freshInviteCode(db, session.invite_code);
    db.query('UPDATE rental_sessions SET invite_code = ?, updated_at = ? WHERE id = ?')
      .run(inviteCode, now, session.id);
    return { inviteCode };
  });
  return run.immediate();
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
    /* B10: ghế bundle miễn phí có status 'paid' nhưng paid_amount = 0 —
       rời/bị đuổi được như member chưa trả; member đã trả tiền thật
       vẫn không rời được (tránh mất tiền/đòi hoàn ngoài luồng). */
    const freeBundleSeat = Boolean(session.bundle_id) && target.paid_amount === 0;
    if (target.status === 'paid' && !freeBundleSeat) throw new Error('paid member cannot leave');
    if (target.invoice_id) {
      db.query("UPDATE invoices SET status = 'cancelled' WHERE id = ? AND status = 'unpaid'")
        .run(target.invoice_id);
    }
    db.query("UPDATE rental_session_members SET status = 'left', invoice_id = NULL WHERE id = ?")
      .run(target.id);
    /* B5: host đuổi member thì đổi mã mời ngay trong cùng transaction —
       người bị đuổi không vào lại được bằng mã cũ; member tự rời thì
       mã giữ nguyên nên vẫn quay lại được. Host nhận thông báo (không
       chứa mã mới) và xem mã mới trên trang buổi chơi. */
    const kicked = target.account_id !== accountId;
    if (kicked) {
      db.query('UPDATE rental_sessions SET invite_code = ?, updated_at = ? WHERE id = ?')
        .run(freshInviteCode(db, session.invite_code), now, session.id);
      db.query(`INSERT INTO rental_session_notices
        (id, account_id, session_id, kind, title, body, created_at)
        VALUES (?, ?, ?, 'invite_rotated', ?, ?, ?)`)
        .run(randomUUID(), session.host_account_id, session.id,
          'Mã mời đã được đổi',
          'Mã mời của buổi chơi đã tự động đổi sau khi đuổi thành viên, mã cũ không còn dùng được. Xem mã mới trên trang buổi chơi để chia sẻ lại.',
          now);
    } else {
      db.query('UPDATE rental_sessions SET updated_at = ? WHERE id = ?').run(now, session.id);
    }
    return { left: true, inviteRotated: kicked };
  });
  return run.immediate();
}

/**
 * Áp gia hạn vào buổi đang chạy, hoặc ĐÁNH THỨC buổi vừa hết giờ trong
 * 24h: buổi quay lại active, service hết suspended, caller mở container lại
 * qua power sync restore (world giữ nguyên vì lúc hết buổi chỉ stop).
 * Trong transaction của caller.
 */
function applyExtension(
  db: ReturnType<typeof database>,
  session: RentalSession,
  extraHours: number,
  price: number,
  now: number,
  sourceLabel: string,
): { endsAt: number; woke: boolean; serviceId: string } {
  if (!session.ends_at || !session.service_id || !session.order_id) {
    throw new Error('session not active');
  }
  /* A2: active đã qua ends_at (sync QR không qua sweep) coi như ended —
     gia hạn tính từ now (wake), không cộng giờ vào quá khứ. Buổi chưa
     provision xong đồng hồ đang dừng nên vẫn gia hạn từ ends_at. */
  const woke = session.status === 'ended' || sessionEffectivelyEnded(session, now);
  if (woke && now - session.ends_at > SESSION_WAKE_GRACE_MS) throw new Error('session not active');
  if (woke) {
    const activeCount = db.query<{ n: number }, [number, string]>(
      "SELECT COUNT(*) AS n FROM rental_sessions WHERE host_account_id = ? AND status = 'active' AND id <> ?",
    ).get(session.host_account_id, session.id)?.n ?? 0;
    if (activeCount >= SESSION_MAX_ACTIVE_PER_HOST) throw new Error('too many active sessions');
    // Bughunt45: the ended session freed its place at expiry; waking
    // must not retake a place that was resold meanwhile.
    assertLocationStock(db, session.product_id, session.location, now, session.order_id);
  }
  if (!woke && session.status !== 'active') throw new Error('session not active');
  // L6 (bughunt13): extension must not resurrect a terminated service or
  // unsuspend an admin/abuse suspension — only the session-ended
  // suspension is lifted by waking.
  const svc = db.query<{ status: string; status_note: string | null }, [string]>(
    'SELECT status, status_note FROM services WHERE id = ?',
  ).get(session.service_id);
  // A3: failed cũng như terminated — không thu tiền gia hạn cho server chết;
  // pending/provisioning chỉ nhận trong cửa sổ cấp phát.
  if (!svc || svc.status === 'terminated' || svc.status === 'failed') {
    throw new Error('session not active');
  }
  if ((svc.status === 'pending' || svc.status === 'provisioning')
    && session.provision_deadline_at !== null && session.provision_deadline_at <= now) {
    throw new Error('session not active');
  }
  const sessionEndedSuspend = svc.status === 'suspended'
    && /Hết buổi chơi|Hết giờ buổi chơi/.test(svc.status_note ?? '');
  if (svc.status === 'suspended' && !sessionEndedSuspend) {
    throw new Error('service suspended');
  }
  const periodStart = woke ? now : session.ends_at;
  const newEndsAt = periodStart + extraHours * 3_600_000;
  db.query(`UPDATE rental_sessions
    SET status = 'active', ends_at = ?, updated_at = ?, power_synced_at = NULL, power_attempts = 0,
      warned_15m_at = CASE WHEN ? - ? > ${SESSION_WARN_BEFORE_MS} THEN NULL ELSE warned_15m_at END
    WHERE id = ?`)
    .run(newEndsAt, now, newEndsAt, now, session.id);
  db.query(`UPDATE services SET expires_at = ?,
      status = CASE WHEN status = 'suspended' AND ? = 1 THEN 'active' ELSE status END,
      status_note = CASE WHEN status = 'suspended' AND ? = 1 THEN NULL ELSE status_note END
    WHERE id = ?`).run(newEndsAt, sessionEndedSuspend ? 1 : 0, sessionEndedSuspend ? 1 : 0, session.service_id);
  db.query('UPDATE orders SET amount = amount + ? WHERE id = ?').run(price, session.order_id);
  db.query(`INSERT INTO service_events (service_id, actor_account_id, event_type, from_status, to_status, note, created_at)
    SELECT id, ?, 'renewal', status, status, ?, ? FROM services WHERE id = ?`)
    .run(session.host_account_id,
      `${woke ? 'Đánh thức buổi chơi' : 'Gia hạn buổi chơi'} thêm ${extraHours}h (${price} ₫ ${sourceLabel})`,
      now, session.service_id);
  return { endsAt: newEndsAt, woke, serviceId: session.service_id };
}

function restorePowerInBackground(serviceId: string | null) {
  if (!serviceId) return;
  void powerSyncImpl(serviceId, 'restore').catch(() => undefined);
}

/** hunt57: display price must include the per-product extend override
 *  the charge path applies — SessionRental quoted the RAM ladder. */
export function sessionExtendVndForProduct(productId: string, ram: string, hours: number): number {
  return sessionExtendVnd(ram, hours, extendOverrideFor(database(), productId));
}

function extendOverrideFor(db: ReturnType<typeof database>, productId: string): number | null {
  const row = db.query<{ provision_config: string | null }, [string]>(
    'SELECT provision_config FROM catalog_products WHERE id = ?',
  ).get(productId);
  return sessionPriceOverrides(row?.provision_config).sessionExtendHourlyVnd;
}

/** Gia hạn buổi đang chạy (hoặc đánh thức buổi vừa hết) — host trả bằng ví. */
export function extendRentalSession(
  sessionId: string,
  accountId: number,
  extraHours: number,
  now = Date.now(),
  idempotencyKey?: string,
): { price: number; endsAt: number; woke: boolean; serviceId: string } {
  if (idempotencyKey) return runIdempotentSync(
    { accountId, action: 'session-extend', key: idempotencyKey, fingerprint: idempotencyFingerprint([sessionId, extraHours]) },
    () => extendRentalSession(sessionId, accountId, extraHours, now),
  );
  ensureSessionRentalTables();
  sweepRentalSessions(now);
  const db = database();
  const run = db.transaction(() => {
    const { session } = requireMemberSession(db, sessionId, accountId);
    assertSessionSellable(db, session.product_id);
    if (session.host_account_id !== accountId) throw new Error('host only');
    if (!['active', 'ended'].includes(session.status)) throw new Error('session not active');
    /* Kiểm tra điều kiện gia hạn/đánh thức TRƯỚC khi trừ ví (như đường QR
       createExtendQrInvoice): buổi quá 24h đánh thức phải báo 'session not
       active', không bị lỗi thiếu số dư che mất khi ví host đang thấp. */
    if (!session.ends_at || !session.service_id || !session.order_id) {
      throw new Error('session not active');
    }
    if ((session.status === 'ended' || sessionEffectivelyEnded(session, now))
      && now - session.ends_at > SESSION_WAKE_GRACE_MS) {
      throw new Error('session not active');
    }
    const price = sessionExtendVnd(session.ram, extraHours, extendOverrideFor(db, session.product_id));
    const balanceAfter = debitWallet(db, accountId, price);
    walletLedger(db, accountId, 'payment', -price, balanceAfter, session.id,
      `Gia hạn buổi chơi thêm ${extraHours}h`, now);
    const applied = applyExtension(db, session, extraHours, price, now, 'từ ví');
    const invoiceId = randomUUID();
    const number = `MICA-${new Date(now).toISOString().slice(0, 10).replaceAll('-', '')}-${randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`;
    db.query(`INSERT INTO invoices
      (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, paid_at, period_start, period_end)
      VALUES (?, ?, ?, ?, ?, 'paid', 'session', 1, ?, ?, ?, ?)`)
      .run(invoiceId, session.order_id, accountId, number, price, now, now,
        applied.woke ? now : session.ends_at, applied.endsAt);
    // L13: record wallet extensions like QR ones so provision-failure
    // refund can return them.
    db.query(`INSERT INTO rental_session_payments
      (id, session_id, kind, account_id, display_name, amount, extend_hours, invoice_id, status, created_at, credited_at)
      VALUES (?, ?, 'extend', ?, '', ?, ?, ?, 'credited', ?, ?)`)
      .run(randomUUID(), session.id, accountId, price, extraHours, invoiceId, now, now);
    return { price, endsAt: applied.endsAt, woke: applied.woke, serviceId: applied.serviceId };
  });
  const outcome = run.immediate();
  if (outcome.woke) restorePowerInBackground(outcome.serviceId);
  return outcome;
}

/**
 * Cảnh báo sắp hết buổi: buổi active còn <=15 phút và chưa cảnh báo cho
 * mốc ends_at hiện tại -> claim nguyên tử bằng warned_15m_at (sweep chạy
 * song song từ web + API process không gửi trùng), tạo thông báo trong app
 * cho chủ buổi + thành viên đã trả, trả danh sách email để caller gửi.
 * Gia hạn đẩy ends_at ra khỏi vùng 15 phút sẽ xoá dấu claim (applyExtension
 * / afterSharePayment) nên mốc hết giờ mới lại được cảnh báo.
 */
function claimEndingWarnings(
  db: ReturnType<typeof database>,
  now: number,
): Array<{ accountId: number; subject: string; body: string; path: string }> {
  /* Round9: bounded batch, soonest-ending first — the 60s sweep
     claims the rest next tick instead of one unbounded synchronous
     pass (per-session transaction + member lookup) after an outage. */
  const due = db.query<RentalSession, [number, number]>(
    `SELECT * FROM rental_sessions
     WHERE status = 'active' AND ends_at IS NOT NULL AND ends_at > ? AND ends_at <= ?
       AND warned_15m_at IS NULL
     ORDER BY ends_at ASC, id ASC LIMIT 500`,
  ).all(now, now + SESSION_WARN_BEFORE_MS);
  const emails: Array<{ accountId: number; subject: string; body: string; path: string }> = [];
  for (const session of due) {
    const run = db.transaction(() => {
      const claimed = db.query(
        `UPDATE rental_sessions SET warned_15m_at = ?
         WHERE id = ? AND status = 'active' AND warned_15m_at IS NULL
           AND ends_at IS NOT NULL AND ends_at > ? AND ends_at <= ?`,
      ).run(now, session.id, now, now + SESSION_WARN_BEFORE_MS);
      if (claimed.changes !== 1) return [] as typeof emails;
      const minutesLeft = Math.max(1, Math.ceil(((session.ends_at ?? now) - now) / 60_000));
      const title = `Buổi chơi sắp hết giờ (còn ~${minutesLeft} phút)`;
      const body = `Buổi "${session.title || session.product_name}" còn khoảng ${minutesLeft} phút nữa là hết giờ. Gia hạn thêm bằng ví hoặc quét VietQR ngay trên trang buổi chơi để chơi tiếp — world được giữ nguyên. Hết giờ server sẽ dừng nhưng vẫn đánh thức lại được trong 24 giờ.`;
      // In-app notice stays VI (UI localizes by kind); email is bilingual
      // because accounts store no locale preference.
      const email = bilingualEmail(
        title,
        `Your play session ends in ~${minutesLeft} minutes`,
        body,
        `Session "${session.title || session.product_name}" ends in about ${minutesLeft} minutes. Extend it with your wallet or a VietQR scan on the session page to keep playing - your world is preserved. When time runs out the server stops but can be woken again within 24 hours.`,
      );
      const recipients = listMembers(db, session.id)
        .filter((m) => m.is_host === 1 || m.status === 'paid');
      const jobs: typeof emails = [];
      for (const member of recipients) {
        db.query(`INSERT INTO rental_session_notices
          (id, account_id, session_id, kind, title, body, created_at)
          VALUES (?, ?, ?, 'ending_soon', ?, ?, ?)`)
          .run(randomUUID(), member.account_id, session.id, title, body, now);
        jobs.push({
          accountId: member.account_id,
          subject: email.subject,
          body: email.body,
          path: `/customer/sessions/${session.id}/`,
        });
      }
      return jobs;
    });
    try {
      emails.push(...run.immediate());
    } catch (error) {
      /* Round11: one poison session must not block warnings (or the
         sweep phases after them) for every other session. */
      log.error('session.warning_claim_failed', { sessionId: session.id, err: error });
    }
  }
  return emails;
}

async function sendWarningEmails(
  jobs: Array<{ accountId: number; subject: string; body: string; path: string }>,
): Promise<number> {
  let sent = 0;
  for (const job of jobs) {
    try {
      if (await sessionMailerImpl(job.accountId, job.subject, job.body, job.path)) sent += 1;
    } catch { /* SMTP lỗi: thông báo trong app đã có, không chặn sweep. */ }
  }
  return sent;
}

/**
 * Dừng container thật cho các buổi đã ended (hoặc cancelled/expired đã
 * hoàn tiền mà vẫn còn service/container — A8) chưa đồng bộ nguồn.
 * syncServiceCorePower tự kiểm tra trạng thái container trước khi stop
 * (idempotent, chỉ stop — không xoá container/volume nên world còn nguyên)
 * và ghi service_event khi lỗi. Service chưa gắn container/node (pending,
 * chưa cấp phát) thì không có gì để dừng: đánh dấu đã đồng bộ luôn.
 * Lỗi thật (node sập...) để power_synced_at trống, sweep sau thử lại,
 * tối đa 30 lần (~30 phút với vòng quét 1 phút) rồi thôi để admin xử lý.
 */
async function stopEndedSessionContainers(now: number): Promise<number> {
  const db = database();
  // L13 (bughunt13): no 7-day retry window — a node down longer still
  // gets its ended containers stopped before retention delete.
  const rows = db.query<RentalSession & { docker_container_id: string | null; infra_node_id: string | null; proxmox_node: string | null; proxmox_vmid: number | null }, []>(
    `SELECT s.*, sv.docker_container_id, sv.infra_node_id, sv.proxmox_node, sv.proxmox_vmid
     FROM rental_sessions s
     LEFT JOIN services sv ON sv.id = s.service_id
     WHERE s.status IN ('ended', 'cancelled', 'expired')
       AND s.power_synced_at IS NULL AND s.power_attempts < 30
       AND (s.status = 'ended' AND s.ends_at IS NOT NULL OR s.service_id IS NOT NULL)
     ORDER BY COALESCE(s.ends_at, s.updated_at) ASC LIMIT 500`,
  ).all();
  let stopped = 0;
  for (const row of rows) {
   try {
    const hasCore = Boolean((row.docker_container_id && row.infra_node_id)
      || (row.proxmox_node && row.proxmox_vmid));
    if (!row.service_id || !hasCore) {
      db.query('UPDATE rental_sessions SET power_synced_at = ? WHERE id = ? AND status = ?')
        .run(now, row.id, row.status);
      stopped += 1;
      continue;
    }
    // L13: claim before attempting so concurrent sweeps cannot burn the
    // 30-attempt budget on the same session.
    const claimed = db.query(`UPDATE rental_sessions
      SET power_attempts = power_attempts + 1, power_claim_until = ?
      WHERE id = ? AND status = ? AND power_synced_at IS NULL
        AND (power_claim_until IS NULL OR power_claim_until < ?)`).run(now + 120_000, row.id, row.status, now);
    if (claimed.changes !== 1) continue;
    let synced = false;
    try {
      const result = await powerSyncImpl(row.service_id, 'suspend');
      if (result.failures.length === 0) {
        const marked = db.query('UPDATE rental_sessions SET power_synced_at = ?, power_claim_until = NULL WHERE id = ? AND status = ?')
          .run(now, row.id, row.status);
        if (marked.changes === 1) {
          stopped += 1;
          synced = true;
        } else {
          /* Wake chen vào lúc đang stop: buổi đã active lại thì mở
             container lại, không để stop thắng wake. */
          const fresh = getSessionRow(db, row.id);
          if (fresh?.status === 'active') {
            await powerSyncImpl(row.service_id, 'restore').catch(() => undefined);
            synced = true;
          }
        }
      }
    } catch { /* Lần sweep sau thử lại (power_attempts đã tăng). */ }
    // Claim only guards the attempt itself; a failed attempt must be
    // retryable by the next sweep, not after the claim window.
    if (!synced) {
      db.query('UPDATE rental_sessions SET power_claim_until = NULL WHERE id = ?').run(row.id);
    }
   } catch (error) {
     log.error('session.stop_ended_failed', { sessionId: row.id, err: error });
   }
  }
  return stopped;
}

/**
 * M9 retention: ended sessions keep world/container through the 24h wake
 * grace plus SESSION_RETENTION_MS, then the container/files are deleted,
 * allocations released and the service terminated. Idempotent; a delete
 * failure leaves the service suspended for the next sweep to retry.
 */
export async function terminateRetainedSessions(now = Date.now()): Promise<number> {
  ensureSessionRentalTables();
  const db = database();
  const cutoff = now - SESSION_WAKE_GRACE_MS - SESSION_RETENTION_MS;
  /* A8: cancelled/expired đã hoàn tiền mà còn container cũng vào
     retention (tính từ lúc đóng buổi, không có wake grace). */
  const cancelledCutoff = now - SESSION_RETENTION_MS;
  const rows = db.query<RentalSession, [number, number]>(`
    SELECT s.* FROM rental_sessions s
    JOIN services sv ON sv.id = s.service_id
    WHERE ((s.status = 'ended' AND s.ends_at IS NOT NULL AND s.ends_at <= ?)
        OR (s.status IN ('cancelled', 'expired') AND s.updated_at <= ?))
      AND sv.status <> 'terminated'
    ORDER BY COALESCE(s.ends_at, s.updated_at) ASC LIMIT 50
  `).all(cutoff, cancelledCutoff);
  let terminated = 0;
  for (const session of rows) {
    if (!session.service_id) continue;
    try {
      await deleteSessionContainer(session.service_id);
    } catch {
      continue; // retry next sweep; never mark terminated while files remain
    }
    const run = db.transaction(() => {
      const fresh = getSessionRow(db, session.id);
      if (!fresh || !['ended', 'cancelled', 'expired'].includes(fresh.status) || !fresh.service_id) return false;
      const svc = db.query<{ status: string; order_id: string }, [string]>(
        'SELECT status, order_id FROM services WHERE id = ?',
      ).get(fresh.service_id);
      if (!svc || svc.status === 'terminated') return false;
      const columns = new Set(
        db.query<{ name: string }, []>('PRAGMA table_info(services)').all().map((r) => r.name),
      );
      const clears = ['docker_container_id = NULL', 'infra_node_id = NULL'];
      for (const col of ['ip_address', 'ssh_port', 'nat_port_start', 'nat_port_end', 'hostname']) {
        if (columns.has(col)) clears.push(`${col} = NULL`);
      }
      db.query(`UPDATE services SET status = 'terminated',
        status_note = 'Buổi chơi đã kết thúc và hết thời gian lưu giữ world',
        ${clears.join(', ')} WHERE id = ?`).run(fresh.service_id);
      db.query("UPDATE orders SET status = 'cancelled' WHERE id = ?").run(svc.order_id);
      db.query(`INSERT INTO service_events (service_id, actor_account_id, event_type, from_status, to_status, note, created_at)
        VALUES (?, NULL, 'status', ?, 'terminated', 'Hết thời gian lưu giữ sau buổi chơi: đã xoá container/world và giải phóng tài nguyên', ?)`)
        .run(fresh.service_id, svc.status, now);
      db.query(`INSERT INTO rental_session_notices (id, account_id, session_id, kind, title, body, created_at)
        VALUES (?, ?, ?, 'retention', ?, ?, ?)`)
        .run(randomUUID(), fresh.host_account_id, fresh.id,
          'World buổi chơi đã được dọn',
          fresh.status === 'ended'
            ? `Buổi "${fresh.title || fresh.product_name}" đã hết thời gian lưu giữ (24 giờ đánh thức + 7 ngày) nên world/container đã bị xoá để giải phóng tài nguyên.`
            : `Buổi "${fresh.title || fresh.product_name}" đã đóng và hết thời gian lưu giữ nên world/container đã bị xoá để giải phóng tài nguyên.`,
          now);
      return true;
    });
    try {
      if (run.immediate()) terminated += 1;
    } catch (error) {
      /* Container already deleted; DB state retries next sweep and
         must not block retention for the remaining sessions. */
      log.error('session.retention_terminate_failed', { sessionId: session.id, err: error });
    }
  }
  return terminated;
}

/**
 * Dọn trạng thái theo thời gian: hết hạn chờ gom tiền -> hoàn ví + expired;
 * hết giờ chơi -> ended, tạm ngưng service và DỪNG container thật (giữ
 * world); sắp hết giờ -> cảnh báo 15 phút; gói buổi hết hạn; QR khách/gia
 * hạn quá hạn -> huỷ hoá đơn. Gọi lười khi truy cập + định kỳ từ API
 * process. Phần async (email, dừng container) chạy nền ở bản sync này;
 * sweepRentalSessionsAsync chờ xong cho scheduler/test. Idempotent.
 */
export function sweepRentalSessions(now = Date.now()): {
  expired: number; ended: number; warned: number; bundlesExpired: number; errors: number;
  _followUp?: Promise<{ emailsSent: number; containersStopped: number; sessionsTerminated: number }>;
} {
  ensureSessionRentalTables();
  const db = database();
  /* Round11: per-item isolation. Each session already commits in its
   * own transaction, but a throw (constraint, trigger, corrupt row)
   * escaped the loop and — oldest-first ordering — permanently
   * head-of-line blocked every later session and phase on every tick.
   * Log + count + continue; the poison row retries next sweep. */
  let errors = 0;
  const isolate = (phase: string, id: string, run: () => void) => {
    try { run(); } catch (error) {
      errors += 1;
      log.error('session.sweep_item_failed', { phase, sessionId: id, err: error });
    }
  };
  // M9 (bughunt13): drain in oldest-first chunks until exhausted — a
  // backlog past 500 must not starve the tail forever.
  const stale: RentalSession[] = [];
  for (;;) {
    const chunk = db.query<RentalSession, [number, number]>(
      `SELECT * FROM rental_sessions WHERE status = 'collecting' AND collect_deadline_at < ?
       ORDER BY collect_deadline_at ASC, id ASC LIMIT 500 OFFSET ?`,
    ).all(now, stale.length);
    stale.push(...chunk);
    if (chunk.length < 500) break;
  }
  let expired = 0;
  for (const session of stale) {
    isolate('collecting-expired', session.id, () => {
      const run = db.transaction(() => {
        const fresh = getSessionRow(db, session.id);
        if (!fresh || fresh.status !== 'collecting' || fresh.collect_deadline_at >= now) return false;
        refundAndClose(db, fresh, 'expired', now);
        return true;
      });
      if (run.immediate()) expired += 1;
    });
  }
  /* H6: clock is paused while unprovisioned. Settle manual provisions
     (shift clock), refund sessions past the provision deadline, and never
     "end" a session that never got a server. */
  const unprovisioned: Array<RentalSession & { service_status: string | null }> = [];
  for (;;) {
    const chunk = db.query<RentalSession & { service_status: string | null }, [number]>(`
      SELECT s.*, sv.status AS service_status FROM rental_sessions s
      LEFT JOIN services sv ON sv.id = s.service_id
      WHERE s.status = 'active' AND s.provisioned_at IS NULL AND s.service_id IS NOT NULL
      ORDER BY s.created_at ASC, s.id ASC LIMIT 500 OFFSET ?
    `).all(unprovisioned.length);
    unprovisioned.push(...chunk);
    if (chunk.length < 500) break;
  }
  for (const session of unprovisioned) {
    if (session.service_status === 'active' || session.service_status === 'failed'
      || session.service_status === 'terminated') {
      try { settleSessionProvisioning(session.service_id!, now); } catch { /* retry next sweep */ }
    } else if (session.provision_deadline_at && session.provision_deadline_at <= now) {
      isolate('unprovisioned-refund', session.id, () => {
        const run = db.transaction(() => {
          const fresh = getSessionRow(db, session.id);
          if (!fresh || fresh.status !== 'active' || fresh.provisioned_at) return false;
          refundUnprovisionedSession(db, fresh, now, 'quá 30 phút chưa cấp phát được server');
          return true;
        });
        run.immediate();
      });
    }
  }
  const finished: RentalSession[] = [];
  for (;;) {
    const chunk = db.query<RentalSession, [number, number]>(
      `SELECT * FROM rental_sessions WHERE status = 'active' AND provisioned_at IS NOT NULL
         AND ends_at IS NOT NULL AND ends_at <= ?
       ORDER BY ends_at ASC, id ASC LIMIT 500 OFFSET ?`,
    ).all(now, finished.length);
    finished.push(...chunk);
    if (chunk.length < 500) break;
  }
  let ended = 0;
  for (const session of finished) {
   isolate('finished', session.id, () => {
    const run = db.transaction(() => {
      const fresh = getSessionRow(db, session.id);
      if (!fresh || fresh.status !== 'active' || !fresh.ends_at || fresh.ends_at > now) return false;
      db.query(`UPDATE rental_sessions
        SET status = 'ended', updated_at = ?, power_synced_at = NULL, power_attempts = 0
        WHERE id = ?`).run(now, fresh.id);
      if (fresh.service_id) {
        /* Tạm ngưng thay vì xoá: world/file được giữ. Container thật được
           stop ở stopEndedSessionContainers ngay sau khi transaction này
           commit (syncServiceCorePower chỉ tác động khi DB đã suspended). */
        db.query(`UPDATE services SET status = 'suspended',
          status_note = 'Hết buổi chơi — world được giữ, gia hạn trong 24h để chơi tiếp'
          WHERE id = ? AND status IN ('pending', 'provisioning', 'active')`)
          .run(fresh.service_id);
        db.query(`INSERT INTO service_events (service_id, actor_account_id, event_type, from_status, to_status, note, created_at)
          VALUES (?, NULL, 'status', 'active', 'suspended', 'Hết giờ buổi chơi, dừng container và giữ world', ?)`)
          .run(fresh.service_id, now);
      }
      return true;
    });
    if (run.immediate()) ended += 1;
   });
  }
  let bundlesExpired = 0;
  isolate('bundles-expired', '', () => {
    bundlesExpired = db.query(
      "UPDATE session_bundles SET status = 'expired', updated_at = ? WHERE status = 'active' AND expires_at <= ?",
    ).run(now, now).changes;
  });
  /* QR khách/gia hạn quá hạn chờ: huỷ hoá đơn để link QR cũ không còn dùng
     được; tiền về muộn vẫn được cộng ví chủ buổi bởi settle path chung. */
  /* Round9: bounded like the other sweep phases (500/tick, oldest
     due first); a post-outage backlog drains over ticks instead of
     blocking the event loop in one synchronous pass. */
  const stalePayments = db.query<{ id: string; invoice_id: string | null }, [number]>(
    `SELECT p.id, p.invoice_id FROM rental_session_payments p
     JOIN invoices i ON i.id = p.invoice_id
     WHERE p.status = 'pending'
       AND ((i.status = 'unpaid' AND i.due_at < ?) OR i.status = 'cancelled')
     ORDER BY i.due_at ASC, p.id ASC LIMIT 500`,
  ).all(now);
  for (const payment of stalePayments) {
    isolate('stale-payment', payment.id, () => {
      /* Invoice cancel + payment expire commit together: a failure
         between them left a cancelled invoice with a forever-pending
         payment row (and vice versa on retry paths). */
      db.transaction(() => {
        if (payment.invoice_id) {
          db.query("UPDATE invoices SET status = 'cancelled' WHERE id = ? AND status = 'unpaid'")
            .run(payment.invoice_id);
        }
        db.query("UPDATE rental_session_payments SET status = 'expired' WHERE id = ? AND status = 'pending'")
          .run(payment.id);
      }).immediate();
    });
  }
  let warningJobs: ReturnType<typeof claimEndingWarnings> = [];
  isolate('ending-warnings', '', () => { warningJobs = claimEndingWarnings(db, now); });
  const followUp = (async () => {
    /* Phase isolation: a warning-mail failure must not leave ended
       containers running or retention undeleted. */
    const phase = async (name: string, run: () => Promise<number>): Promise<number> => {
      try { return await run(); } catch (error) {
        log.error('session.sweep_phase_failed', { phase: name, err: error });
        return 0;
      }
    };
    const emailsSent = await phase('warning-emails', () => sendWarningEmails(warningJobs));
    const containersStopped = await phase('stop-ended', () => stopEndedSessionContainers(now));
    const sessionsTerminated = await phase('retention', () => terminateRetainedSessions(now));
    return { emailsSent, containersStopped, sessionsTerminated };
  })();
  void followUp.catch(() => undefined);
  return {
    expired,
    ended,
    warned: warningJobs.length,
    bundlesExpired,
    errors,
    _followUp: followUp,
  };
}

/** Bản sweep chờ email cảnh báo + dừng container xong (scheduler/test). */
export async function sweepRentalSessionsAsync(now = Date.now()) {
  const result = sweepRentalSessions(now);
  const followUp = await result._followUp;
  return { ...result, emailsSent: followUp?.emailsSent ?? 0, containersStopped: followUp?.containersStopped ?? 0, sessionsTerminated: followUp?.sessionsTerminated ?? 0 };
}

/* ------------------------------------------------------------------ */
/* Gói buổi (bundle)                                                   */
/* ------------------------------------------------------------------ */

function getBundleRow(db: ReturnType<typeof database>, bundleId: string): SessionBundle | null {
  const row = db.query<Omit<SessionBundle, 'version_label'>, [string]>(
    'SELECT * FROM session_bundles WHERE id = ?').get(bundleId);
  return row ? { ...row, version_label: sessionVersionLabel(db, row.product_id) } : null;
}

/**
 * Mua gói buổi bằng số dư ví. Giá cố định chốt tại lúc mua (snapshot gói
 * game + giá tháng); đổi buổi sau này không bị ảnh hưởng giá gói thay đổi.
 */
export function buySessionBundle(input: {
  accountId: number;
  productId: string;
  sessionHours: number;
  sessions: number;
  location?: string;
  now?: number;
  idempotencyKey?: string;
}): SessionBundle {
  if (input.idempotencyKey) return runIdempotentSync(
    { accountId: input.accountId, action: 'bundle-buy', key: input.idempotencyKey,
      fingerprint: idempotencyFingerprint([input.productId, input.sessionHours, input.sessions, input.location ?? '']) },
    () => buySessionBundle({ ...input, idempotencyKey: undefined }),
  );
  ensureSessionRentalTables();
  const now = input.now ?? Date.now();
  sweepRentalSessions(now);
  const db = database();
  const run = db.transaction(() => {
    const active = db.query<{ n: number }, [number]>(
      "SELECT COUNT(*) AS n FROM session_bundles WHERE account_id = ? AND status = 'active'",
    ).get(input.accountId)?.n ?? 0;
    if (active >= SESSION_MAX_ACTIVE_BUNDLES) throw new Error('too many bundles');
    const product = db.query<{
      id: string; name: string; cpu: string; ram: string; disk: string;
      monthly_price: number | null; locations: string; provision_config: string | null;
    }, [string]>(`
      SELECT id, name, cpu, ram, disk, monthly_price, locations, provision_config FROM catalog_products
      WHERE id = ? AND panel_type = 'game' AND enabled = 1 AND is_template = 0 AND monthly_price > 0
    `).get(input.productId);
    if (!product || !product.monthly_price) throw new Error('product unavailable');
    if (!gspPolicyForEggId(eggIdFromProvisionConfig(product.provision_config)).sellable) {
      throw new Error('game licensing hold');
    }
    if (!sessionProductOrderable(product)) throw new Error('product unavailable');
    const price = bundlePriceVnd(
      product.ram, input.sessionHours, input.sessions,
      sessionPriceOverrides(product.provision_config).session3hPriceVnd,
    );
    const locations = sessionProductLocations(product.locations);
    const location = resolveStockedLocation(db, product.id, locations, input.location, now);
    const balanceAfter = debitWallet(db, input.accountId, price.total);
    const bundleId = randomUUID();
    db.query(`INSERT INTO session_bundles
      (id, account_id, product_id, product_name, cpu, ram, disk, location, monthly_price,
       session_hours, sessions_total, list_per_session, price_per_session, price_paid,
       expires_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(bundleId, input.accountId, product.id, product.name, product.cpu, product.ram,
        product.disk, location, product.monthly_price, input.sessionHours, price.sessions,
        price.listPerSession, price.pricePerSession, price.total,
        now + price.validDays * 86_400_000, now, now);
    walletLedger(db, input.accountId, 'payment', -price.total, balanceAfter, bundleId,
      `Mua gói ${price.sessions} buổi ${product.name} ${input.sessionHours}h/buổi`, now, 'session_bundle');
    return getBundleRow(db, bundleId)!;
  });
  return run.immediate();
}

let lastBundleListSweepAt = 0;
export function listMyBundles(accountId: number, now = Date.now()): SessionBundle[] {
  ensureSessionRentalTables();
  // B7: throttle như listMyRentalSessions — scheduler/action paths vẫn
  // sweep ngay, list chỉ sweep tối đa mỗi 10 giây.
  if (now - lastBundleListSweepAt >= 10_000) {
    lastBundleListSweepAt = now;
    sweepRentalSessions(now);
  }
  const db = database();
  return db.query<Omit<SessionBundle, 'version_label'>, [number]>(
    'SELECT * FROM session_bundles WHERE account_id = ? ORDER BY created_at DESC LIMIT 50',
  ).all(accountId).map((row) => ({
    ...row, version_label: sessionVersionLabel(db, row.product_id),
  }));
}

/**
 * Đổi 1 credit gói thành buổi chơi bật ngay: chủ buổi bao trọn giá buổi
 * (theo giá lẻ snapshot), bạn bè vào miễn phí theo số ghế splitCount.
 * Trừ credit nguyên tử (sessions_used < sessions_total) nên đổi song song
 * không vượt số buổi đã mua.
 */
export function redeemSessionBundle(input: {
  bundleId: string;
  accountId: number;
  splitCount?: number;
  title?: string;
  now?: number;
  idempotencyKey?: string;
}): RentalSession {
  if (input.idempotencyKey) return runIdempotentSync(
    { accountId: input.accountId, action: 'bundle-redeem', key: input.idempotencyKey,
      fingerprint: idempotencyFingerprint([input.bundleId, input.splitCount ?? 4, input.title ?? '']) },
    () => redeemSessionBundle({ ...input, idempotencyKey: undefined }),
  );
  ensureSessionRentalTables();
  const now = input.now ?? Date.now();
  sweepRentalSessions(now);
  const splitCount = input.splitCount ?? 4;
  splitShares(1_000_000, splitCount); // validate 1..10
  const title = (input.title ?? '').trim().replace(/\s+/g, ' ').slice(0, 80);
  if (/[<>]/.test(title)) throw new Error('invalid title');
  const db = database();
  const run = db.transaction(() => {
    const bundle = getBundleRow(db, input.bundleId);
    if (!bundle || bundle.account_id !== input.accountId) throw new Error('bundle not found');
    if (bundle.status !== 'active' || bundle.expires_at <= now) throw new Error('bundle not active');
    assertSessionSellable(db, bundle.product_id);
    if (bundle.sessions_used >= bundle.sessions_total) throw new Error('bundle exhausted');
    // Bughunt45: unused credits hold no place; redeem is the gate and
    // a refused redeem consumes no credit (refund stays available).
    assertLocationStock(db, bundle.product_id, bundle.location, now);
    const debited = db.query(
      `UPDATE session_bundles
       SET sessions_used = sessions_used + 1, updated_at = ?,
         status = CASE WHEN sessions_used + 1 >= sessions_total THEN 'exhausted' ELSE status END
       WHERE id = ? AND status = 'active' AND sessions_used < sessions_total AND expires_at > ?`,
    ).run(now, bundle.id, now);
    if (debited.changes !== 1) throw new Error('bundle exhausted');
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
       collect_deadline_at, created_at, updated_at, bundle_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'collecting', ?, ?, ?, ?, ?)`)
      .run(sessionId, input.accountId, bundle.product_id, bundle.product_name, bundle.cpu,
        bundle.ram, bundle.disk, bundle.location, title, bundle.session_hours, splitCount,
        bundle.monthly_price, bundle.list_per_session, inviteCode,
        now + SESSION_COLLECT_WINDOW_MS, now, now, bundle.id);
    db.query(`INSERT INTO rental_session_members
      (id, session_id, account_id, is_host, share_amount, paid_amount, status, paid_at, joined_at)
      VALUES (?, ?, ?, 1, ?, ?, 'paid', ?, ?)`)
      .run(randomUUID(), sessionId, input.accountId,
        bundle.list_per_session, bundle.list_per_session, now, now);
    const session = getSessionRow(db, sessionId)!;
    const serviceId = afterSharePayment(db, session, bundle.list_per_session, now);
    return { session: getSessionRow(db, sessionId)!, serviceId };
  });
  const outcome = run.immediate();
  provisionInBackground(outcome.serviceId, input.accountId);
  return outcome.session;
}

/**
 * Hoàn phần gói chưa dùng về ví theo đúng giá/buổi đã trả. Chỉ trước hạn
 * gói; quá hạn credit mất giá trị (sweep đánh expired, không hoàn nữa).
 */
export function refundSessionBundle(bundleId: string, accountId: number, now = Date.now(), idempotencyKey?: string): { refundedSessions: number; refundAmount: number; balanceAfter: number } {
  if (idempotencyKey) return runIdempotentSync(
    { accountId, action: 'bundle-refund', key: idempotencyKey, fingerprint: idempotencyFingerprint([bundleId]) },
    () => refundSessionBundle(bundleId, accountId, now),
  );
  ensureSessionRentalTables();
  sweepRentalSessions(now);
  const db = database();
  const run = db.transaction(() => {
    const bundle = getBundleRow(db, bundleId);
    if (!bundle || bundle.account_id !== accountId) throw new Error('bundle not found');
    if (bundle.status !== 'active' || bundle.expires_at <= now) throw new Error('bundle not active');
    const remaining = bundle.sessions_total - bundle.sessions_used;
    if (remaining <= 0) throw new Error('bundle exhausted');
    const claimed = db.query(
      "UPDATE session_bundles SET status = 'refunded', updated_at = ? WHERE id = ? AND status = 'active'",
    ).run(now, bundle.id);
    if (claimed.changes !== 1) throw new Error('bundle not active');
    const refundAmount = remaining * bundle.price_per_session;
    const balanceAfter = creditWallet(db, accountId, refundAmount);
    walletLedger(db, accountId, 'refund', refundAmount, balanceAfter, bundle.id,
      `Hoàn ${remaining} buổi chưa dùng của gói ${bundle.product_name} ${bundle.session_hours}h/buổi`,
      now, 'session_bundle');
    return { refundedSessions: remaining, refundAmount, balanceAfter };
  });
  return run.immediate();
}

/* ------------------------------------------------------------------ */
/* Link khách mời trả VietQR không cần tài khoản                       */
/*                                                                     */
/* Rà soát bảo mật thiết kế:                                           */
/* - Token = base64url({v,sid,jti,exp}) + HMAC-SHA256(secret máy chủ). */
/*   Secret lấy từ MICAHOST_SESSION_SECRET hoặc sinh 32 byte lưu       */
/*   shop_settings (cùng mẫu VNC token). jti ngẫu nhiên 128-bit + chữ  */
/*   ký khiến không đoán/liệt kê được link của buổi khác; sửa payload  */
/*   (đổi sid/exp) làm chữ ký sai, so sánh timingSafeEqual.            */
/* - Token còn phải khớp dòng rental_guest_links chưa thu hồi/hết hạn  */
/*   nên chủ buổi thu hồi được ngay; tạo link mới thu hồi link cũ.     */
/* - Số tiền KHÔNG nhận từ client: server tự tính phần chia cố định    */
/*   lúc tạo hoá đơn; guest_key chỉ để chống tạo QR trùng khi bấm lại. */
/* - Trang khách chỉ lộ: tên buổi/gói/giờ, tên hiển thị + trạng thái   */
/*   đã trả của thành viên/khách, số tiền còn thiếu. Không email,      */
/*   không mã mời, không id tài khoản, không thông tin server.         */
/* - Chống lạm dụng: giới hạn số khoản khách/buổi + số QR đang chờ,    */
/*   QR hết hạn 30 phút, rate-limit theo IP/link ở tầng API, tên hiển  */
/*   thị cắt 40 ký tự và chặn ký tự HTML.                              */
/* - Ghi nhận tiền idempotent: claim nguyên tử pending -> credited;    */
/*   webhook SePay trùng đã bị settleInvoiceAutomatically chặn theo    */
/*   external_id, sync chạy lại không cộng giờ hai lần.                */
/* ------------------------------------------------------------------ */

const GUEST_LINK_HMAC_KEY = 'internal_guest_link_hmac_secret';

function guestLinkSecret(): string {
  const envSecret = (process.env.MICAHOST_SESSION_SECRET ?? '').trim();
  // Round6: >= 32 like the VNC secret + env-validation; a 16-char
  // env secret was accepted here while every sibling refused it.
  if (envSecret.length >= 32) return envSecret;
  const db = database();
  /* Round6: the DB-stored secret was plaintext in shop_settings (the
     VNC sibling encrypts at rest), so any settings dump/backup leak
     forged guest links for every session. Store {secret: enc:v1:…}
     via secret-box; a legacy plaintext row is migrated in place
     keeping the same value, so live links survive. */
  const readStored = (): string => {
    const row = db.query<{ value: string }, [string]>(
      'SELECT value FROM shop_settings WHERE key = ?',
    ).get(GUEST_LINK_HMAC_KEY);
    if (!row?.value) return '';
    try {
      const parsed = JSON.parse(row.value) as Record<string, unknown>;
      const { value } = decryptSettingSecrets(GUEST_LINK_HMAC_KEY, parsed, ['secret']);
      return typeof value.secret === 'string' ? value.secret : '';
    } catch {
      return row.value; // legacy plaintext row
    }
  };
  const writeStored = (secret: string) => {
    db.query(`INSERT INTO shop_settings (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
      .run(GUEST_LINK_HMAC_KEY,
        JSON.stringify(encryptSettingSecrets(GUEST_LINK_HMAC_KEY, { secret }, ['secret'])),
        Date.now());
  };
  const existing = readStored();
  if (existing.length >= 32) {
    const raw = db.query<{ value: string }, [string]>(
      'SELECT value FROM shop_settings WHERE key = ?',
    ).get(GUEST_LINK_HMAC_KEY)?.value ?? '';
    if (!raw.includes('enc:v1:')) {
      try { writeStored(existing); } catch { /* keep serving the legacy value */ }
    }
    return existing;
  }
  const generated = randomBytes(32).toString('hex');
  writeStored(generated);
  const stored = readStored();
  return stored.length >= 32 ? stored : generated;
}

interface GuestTokenPayload { v: 1; sid: string; jti: string; exp: number }

function signGuestToken(payload: GuestTokenPayload): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', guestLinkSecret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function parseGuestToken(token: string): GuestTokenPayload | null {
  if (typeof token !== 'string' || token.length > 512) return null;
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const expected = createHmac('sha256', guestLinkSecret()).update(parts[0]).digest('base64url');
  const given = Buffer.from(parts[1], 'utf8');
  const wanted = Buffer.from(expected, 'utf8');
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as GuestTokenPayload;
    if (parsed?.v !== 1 || typeof parsed.sid !== 'string' || typeof parsed.jti !== 'string'
      || typeof parsed.exp !== 'number') return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Chủ buổi tạo link khách mời (thu hồi link cũ). Chỉ khi buổi còn nhận tiền. */
export function createGuestLink(sessionId: string, accountId: number, now = Date.now()) {
  ensureSessionRentalTables();
  sweepRentalSessions(now);
  const db = database();
  const run = db.transaction(() => {
    const { session } = requireMemberSession(db, sessionId, accountId);
    assertSessionSellable(db, session.product_id);
    if (session.host_account_id !== accountId) throw new Error('host only');
    if (!['collecting', 'active'].includes(session.status)) throw new Error('session not collecting');
    if (!sessionAcceptsShareMoney(db, session, now)) throw new Error('session not collecting');
    if (session.bundle_id) throw new Error('bundle session covered');
    // M2: rotating the link cancels QRs issued under the old link.
    cancelPendingGuestPayments(db, session, now, 'guest_link_rotated');
    db.query('UPDATE rental_guest_links SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL')
      .run(now, session.id);
    const jti = randomBytes(16).toString('hex');
    /* Bughunt43: a link created while collecting must outlive the play
       it funds — latest activation is the collect deadline, then the
       full duration, then the 24h wake grace. The old deadline+2h
       expiry killed the link mid-session for sessions over ~2h. */
    const playEnd = session.status === 'active' && session.ends_at
      ? session.ends_at
      : session.collect_deadline_at + session.duration_hours * 3_600_000;
    const expiresAt = Math.min(
      now + 7 * 86_400_000,
      Math.max(now + 60 * 60 * 1000, playEnd + SESSION_WAKE_GRACE_MS),
    );
    db.query(`INSERT INTO rental_guest_links (jti, session_id, created_by, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?)`).run(jti, session.id, accountId, expiresAt, now);
    return { token: signGuestToken({ v: 1, sid: session.id, jti, exp: expiresAt }), expiresAt };
  });
  return run.immediate();
}

export function revokeGuestLink(sessionId: string, accountId: number, now = Date.now()) {
  ensureSessionRentalTables();
  const db = database();
  const run = db.transaction(() => {
    const { session } = requireMemberSession(db, sessionId, accountId);
    if (session.host_account_id !== accountId) throw new Error('host only');
    // M2: revoking also cancels pending guest QR invoices.
    cancelPendingGuestPayments(db, session, now, 'guest_link_revoked');
    db.query('UPDATE rental_guest_links SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL')
      .run(now, session.id);
    return { revoked: true };
  });
  return run.immediate();
}

function verifyGuestToken(
  token: string,
  now = Date.now(),
): { session: RentalSession; jti: string } | null {
  ensureSessionRentalTables();
  const payload = parseGuestToken(token);
  if (!payload || payload.exp <= now) return null;
  const db = database();
  const link = db.query<{ session_id: string; expires_at: number; revoked_at: number | null }, [string]>(
    'SELECT session_id, expires_at, revoked_at FROM rental_guest_links WHERE jti = ?',
  ).get(payload.jti);
  if (!link || link.revoked_at || link.expires_at <= now || link.session_id !== payload.sid) return null;
  const session = getSessionRow(db, payload.sid);
  if (!session) return null;
  return { session, jti: payload.jti };
}

/** Số tiền QR khách mời cố định phía server (xem SESSION_GUEST_MIN_VND). */
export function guestShareAmountVnd(session: RentalSession, paidTotalAmount: number): number {
  const remaining = session.total_amount - paidTotalAmount;
  if (remaining <= 0) return 0;
  const { friendShare } = splitShares(session.total_amount, session.split_count);
  // L1: never issue a sub-minimum QR; overpay past `remaining` converts to
  // extra play time in the crediting path.
  return Math.max(SESSION_GUEST_MIN_VND, Math.min(friendShare, remaining));
}

export interface GuestSessionView {
  title: string;
  product_name: string;
  cpu: string;
  ram: string;
  disk: string;
  version_label: string | null;
  slot_default: SessionSlotDefault | null;
  location: string;
  duration_hours: number;
  split_count: number;
  total_amount: number;
  paid_total: number;
  remaining_amount: number;
  guest_amount: number;
  status: RentalSessionStatus;
  collect_deadline_at: number;
  ends_at: number | null;
  host_display_name: string;
  payers: Array<{ display_name: string; is_host: boolean; is_guest: boolean; paid: boolean }>;
}

/**
 * Tên hiển thị trên trang khách mời công khai: họ + tên gọi (bỏ tên đệm)
 * để nhận diện được ai đã trả ("Vũ Khánh Linh" -> "Vũ Linh") mà không lộ
 * đầy đủ họ tên như trước đây chỉ hiện họ ("Vũ") gây nhầm lẫn (minor 5).
 */
export function shortDisplayName(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return 'Khách mời';
  const short = parts.length === 1 ? parts[0] : `${parts[0]} ${parts[parts.length - 1]}`;
  return short.length > 24 ? `${short.slice(0, 24)}…` : short;
}

export function getGuestSessionView(token: string, now = Date.now()): GuestSessionView | null {
  /* B2: verify token trước, chỉ sync đúng buổi của token — token rác
     không kích được sweep/sync toàn cục. */
  const verified = verifyGuestToken(token, now);
  if (!verified) return null;
  sweepForRead(now);
  syncSessionPayments(verified.session.id, now);
  const db = database();
  const session = getSessionRow(db, verified.session.id) ?? verified.session;
  const members = listMembers(db, session.id);
  const guestPayments = listSessionPayments(db, session.id)
    .filter((p) => p.kind === 'guest_share' && p.status === 'credited');
  const paid = paidTotal(members) + guestPayments.reduce((sum, p) => sum + p.amount, 0);
  const host = members.find((m) => m.is_host === 1);
  return {
    title: session.title,
    product_name: session.product_name,
    cpu: session.cpu,
    ram: session.ram,
    disk: session.disk,
    version_label: sessionVersionLabel(db, session.product_id),
    slot_default: sessionSlotDefault(db, session.product_id),
    location: session.location,
    duration_hours: session.duration_hours,
    split_count: session.split_count,
    total_amount: session.total_amount,
    paid_total: paid,
    remaining_amount: Math.max(0, session.total_amount - paid),
    guest_amount: guestShareAmountVnd(session, paid + guestPendingTotal(db, session.id)),
    status: session.status,
    collect_deadline_at: session.collect_deadline_at,
    ends_at: session.ends_at,
    host_display_name: host ? shortDisplayName(host.display_name) : 'Chủ buổi',
    // L5 + round8: no per-payer amounts on the public guest view;
    // every name (host included) shortened to surname + given name.
    payers: [
      ...members.map((m) => ({
        display_name: shortDisplayName(m.display_name),
        is_host: m.is_host === 1,
        is_guest: false,
        paid: m.status === 'paid',
      })),
      ...guestPayments.map((p) => ({
        display_name: shortDisplayName(p.display_name || 'Khách mời'),
        is_host: false,
        is_guest: true,
        paid: true,
      })),
    ],
  };
}

/**
 * Tạo hoá đơn VietQR cho khách mời. Hoá đơn thuộc tài khoản chủ buổi với
 * invoice_type 'session_share': tiền về không vào ví ai, syncSessionPayments
 * ghi nhận thẳng vào buổi (cộng giờ như thành viên trả). guest_key do trình
 * duyệt sinh ngẫu nhiên giúp bấm lại/tải lại trang không sinh QR trùng.
 */
export function createGuestQrPayment(
  token: string,
  input: { displayName?: string; guestKey?: string; now?: number },
) {
  ensureSessionRentalTables();
  const now = input.now ?? Date.now();
  sweepRentalSessions(now);
  const verified = verifyGuestToken(token, now);
  if (verified) assertSessionSellable(database(), verified.session.product_id);
  if (!isCheckoutAvailable()) throw new Error('checkout unavailable');
  if (!verified) throw new Error('guest link invalid');
  // Sec round3: guest names render on the public split-bill page
  // next to the host and land on the invoice product name, but were
  // only <>-checked — "Micahost Support" / bidi-spoofed names posed
  // as staff/host to other payers. Same clean + reserved gate as
  // account display names.
  const displayName = cleanDisplayName(input.displayName ?? '').slice(0, 40);
  if (displayName.length < 2 || isReservedDisplayName(displayName)) {
    throw new Error('invalid guest name');
  }
  const guestKey = (input.guestKey ?? '').trim();
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(guestKey)) throw new Error('invalid guest key');
  const guestKeyHash = createHash('sha256').update(guestKey).digest('hex');
  const db = database();
  const run = db.transaction(() => {
    const session = getSessionRow(db, verified.session.id);
    if (!session || !['collecting', 'active'].includes(session.status)) {
      throw new Error('session not collecting');
    }
    assertSessionSellable(db, session.product_id);
    // A2/A3: không tạo QR cho buổi đã qua giờ/service đã chết.
    if (!sessionAcceptsShareMoney(db, session, now)) throw new Error('session not collecting');
    const existing = db.query<RentalSessionPayment, [string, string]>(
      `SELECT * FROM rental_session_payments
       WHERE link_jti = ? AND guest_key_hash = ? AND status IN ('pending', 'credited')
       ORDER BY created_at DESC LIMIT 1`,
    ).get(verified.jti, guestKeyHash);
    if (existing) {
      const invoice = existing.invoice_id
        ? db.query<{ id: string; number: string; amount: number; status: string }, [string]>(
          'SELECT id, number, amount, status FROM invoices WHERE id = ?',
        ).get(existing.invoice_id)
        : null;
      return {
        paymentId: existing.id,
        invoiceId: existing.invoice_id,
        number: invoice?.number ?? '',
        amount: existing.amount,
        status: existing.status,
        reused: true,
        /* UX minor 11: QR expiry for the guest countdown. */
        expiresAt: existing.created_at + SESSION_GUEST_QR_TTL_MS,
      };
    }
    const payments = listSessionPayments(db, session.id).filter((p) => p.kind === 'guest_share');
    if (payments.filter((p) => p.status !== 'expired').length >= SESSION_GUEST_MAX_PAYMENTS_PER_SESSION) {
      throw new Error('guest payment limit');
    }
    if (payments.filter((p) => p.status === 'pending').length >= SESSION_GUEST_MAX_PENDING_PER_SESSION) {
      throw new Error('guest payment limit');
    }
    const members = listMembers(db, session.id);
    /* A4: remaining tính cả QR khách đang chờ (paid + pending bị cap ở
       tổng buổi); QR chờ hết hạn/huỷ thì chỗ được giải phóng. */
    const paid = paidTotal(members) + guestCreditedTotal(db, session.id)
      + guestPendingTotal(db, session.id);
    const amount = guestShareAmountVnd(session, paid);
    if (amount <= 0) throw new Error('session fully paid');
    const invoice = insertSessionPaymentInvoice(db, {
      hostAccountId: session.host_account_id,
      productId: session.product_id,
      productName: `Khách mời ${displayName} · buổi chơi`,
      amount,
      dueAt: now + SESSION_GUEST_QR_TTL_MS,
      now,
    });
    const paymentId = randomUUID();
    db.query(`INSERT INTO rental_session_payments
      (id, session_id, kind, account_id, display_name, amount, invoice_id, link_jti, guest_key_hash, created_at)
      VALUES (?, ?, 'guest_share', NULL, ?, ?, ?, ?, ?, ?)`)
      .run(paymentId, session.id, displayName, amount, invoice.invoiceId, verified.jti, guestKeyHash, now);
    return {
      paymentId,
      invoiceId: invoice.invoiceId,
      number: invoice.number,
      amount,
      status: 'pending' as SessionPaymentStatus,
      reused: false,
      expiresAt: now + SESSION_GUEST_QR_TTL_MS,
    };
  });
  return run.immediate();
}

/** Trạng thái khoản khách mời cho trang khách tự cập nhật (chỉ qua token). */
export function getGuestPaymentStatus(token: string, paymentId: string, now = Date.now()) {
  /* B2: chữ ký token hợp lệ mới sync, và chỉ sync buổi của token. */
  const payload = parseGuestToken(token);
  if (!payload) return null;
  syncSessionPayments(payload.sid, now);
  const verified = verifyGuestToken(token, now);
  const payment = database().query<RentalSessionPayment, [string, string]>(
    "SELECT * FROM rental_session_payments WHERE id = ? AND session_id = ? AND kind = 'guest_share'",
  ).get(paymentId, payload.sid);
  if (!payment) return null;
  /* Bughunt43: rotating/revoking/expiring the link must not strand a
     guest who already paid — their signed token + payment id (both
     required, payment bound to that link's jti) still recovers the
     join address while the session is active. Pending/refunded
     payments under a dead link stay dead. */
  /* B3: payment luôn phải thuộc đúng link trong token, kể cả khi link
     còn sống — token của buổi không đọc được payment của link khác. */
  if (payment.link_jti !== payload.jti) return null;
  if (!verified && payment.status !== 'credited') {
    return null;
  }
  // Bughunt42: a credited guest gets the join address (the panel is
  // host-only and the guest has no account); pending guests get null.
  const session = getSessionRow(database(), payload.sid);
  if (!session) return null;
  return {
    status: payment.status,
    amount: payment.amount,
    expiresAt: payment.created_at + SESSION_GUEST_QR_TTL_MS,
    service_address: sessionServiceAddress(database(), session, payment.status === 'credited'),
  };
}

/* ------------------------------------------------------------------ */
/* Gia hạn quét QR một chạm + đồng bộ khoản khách/gia hạn              */
/* ------------------------------------------------------------------ */

function insertSessionPaymentInvoice(
  db: ReturnType<typeof database>,
  input: {
    hostAccountId: number;
    productId: string;
    productName: string;
    amount: number;
    dueAt: number;
    now: number;
  },
): { invoiceId: string; number: string } {
  const orderId = randomUUID();
  const invoiceId = randomUUID();
  const number = `MICA-${new Date(input.now).toISOString().slice(0, 10).replaceAll('-', '')}-${randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`;
  db.query(`INSERT INTO orders
    (id, account_id, product_id, product_name, kind, panel_type, location, cpu, ram, disk, term_months, monthly_price, amount, status, created_at)
    VALUES (?, ?, ?, ?, 'hosting', 'game', 'Buổi chơi', '-', '-', '-', 1, ?, ?, 'pending_payment', ?)`)
    .run(orderId, input.hostAccountId, input.productId, input.productName.slice(0, 160),
      input.amount, input.amount, input.now);
  db.query(`INSERT INTO invoices
    (id, order_id, account_id, number, amount, status, invoice_type, term_months, due_at, period_start, period_end)
    VALUES (?, ?, ?, ?, ?, 'unpaid', 'session_share', 1, ?, ?, ?)`)
    .run(invoiceId, orderId, input.hostAccountId, number, input.amount,
      input.dueAt, input.now, input.now + 86_400_000);
  snapshotInvoicePaymentDetails(db, invoiceId);
  return { invoiceId, number };
}

/**
 * QR gia hạn một chạm cho chủ buổi (đang chạy hoặc vừa hết giờ trong 24h).
 * Bấm lại cùng số giờ dùng lại QR đang chờ, không sinh hoá đơn trùng.
 */
export function createExtendQrInvoice(
  sessionId: string,
  accountId: number,
  extraHours: number,
  now = Date.now(),
) {
  ensureSessionRentalTables();
  sweepRentalSessions(now);
  /* A6: QR gia hạn cũ đã paid nhưng chưa sync phải được ghi nhận trước
     khi tạo QR thứ hai (không gia hạn/trả tiền hai lần cho cùng ý định). */
  syncSessionPayments(sessionId, now);
  assertSessionSellable(database(), requireMemberSession(database(), sessionId, accountId).session.product_id);
  if (!isCheckoutAvailable()) throw new Error('checkout unavailable');
  const db = database();
  const run = db.transaction(() => {
    const { session } = requireMemberSession(db, sessionId, accountId);
    assertSessionSellable(db, session.product_id);
    if (session.host_account_id !== accountId) throw new Error('host only');
    if ((session.status === 'ended' || sessionEffectivelyEnded(session, now))
      && session.ends_at && now - session.ends_at > SESSION_WAKE_GRACE_MS) {
      throw new Error('session not active');
    }
    if (!['active', 'ended'].includes(session.status)) throw new Error('session not active');
    if (session.status === 'ended' || sessionEffectivelyEnded(session, now)) {
      assertLocationStock(db, session.product_id, session.location, now, session.order_id ?? '');
    }
    // A3: không phát QR gia hạn cho service đã chết/quá cửa sổ cấp phát.
    const svc = sessionServiceStatus(db, session);
    if (!svc || svc.status === 'terminated' || svc.status === 'failed'
      || ((svc.status === 'pending' || svc.status === 'provisioning')
        && session.provision_deadline_at !== null && session.provision_deadline_at <= now)) {
      throw new Error('session not active');
    }
    if (svc.status === 'suspended'
      && !/Hết buổi chơi|Hết giờ buổi chơi/.test(svc.status_note ?? '')) {
      throw new Error('service suspended');
    }
    const price = sessionExtendVnd(session.ram, extraHours, extendOverrideFor(db, session.product_id));
    /* A6: bất kỳ QR gia hạn nào đã paid mà chưa ghi nhận (kể cả khác số
       giờ) đều chặn tạo QR mới cho tới khi sync xong. */
    const paidUnsynced = db.query<{ id: string }, [string]>(
      `SELECT p.id FROM rental_session_payments p
       JOIN invoices i ON i.id = p.invoice_id
       WHERE p.session_id = ? AND p.kind = 'extend' AND p.status = 'pending'
         AND i.status = 'paid' LIMIT 1`,
    ).get(session.id);
    if (paidUnsynced) throw new Error('payment syncing');
    const existing = db.query<RentalSessionPayment, [string, number]>(
      `SELECT * FROM rental_session_payments
       WHERE session_id = ? AND kind = 'extend' AND extend_hours = ? AND status = 'pending'
       ORDER BY created_at DESC LIMIT 1`,
    ).get(session.id, extraHours);
    if (existing?.invoice_id) {
      const invoice = db.query<{ number: string; status: string }, [string]>(
        'SELECT number, status FROM invoices WHERE id = ?',
      ).get(existing.invoice_id);
      if (invoice?.status === 'unpaid') {
        return {
          paymentId: existing.id, invoiceId: existing.invoice_id,
          number: invoice.number, amount: existing.amount, hours: extraHours, reused: true,
        };
      }
      /* A6: đã paid mà sync ở trên vẫn chưa ghi nhận được (lỗi tạm) thì
         báo payment syncing như share-QR, không tạo QR thứ hai. */
      if (invoice?.status === 'paid') throw new Error('payment syncing');
      db.query("UPDATE rental_session_payments SET status = 'expired' WHERE id = ? AND status = 'pending'")
        .run(existing.id);
    }
    const invoice = insertSessionPaymentInvoice(db, {
      hostAccountId: accountId,
      productId: session.product_id,
      productName: `Gia hạn buổi chơi thêm ${extraHours}h`,
      amount: price,
      dueAt: now + SESSION_GUEST_QR_TTL_MS,
      now,
    });
    const paymentId = randomUUID();
    db.query(`INSERT INTO rental_session_payments
      (id, session_id, kind, account_id, display_name, amount, extend_hours, invoice_id, created_at)
      VALUES (?, ?, 'extend', ?, '', ?, ?, ?, ?)`)
      .run(paymentId, session.id, accountId, price, extraHours, invoice.invoiceId, now);
    return {
      paymentId, invoiceId: invoice.invoiceId, number: invoice.number,
      amount: price, hours: extraHours, reused: false,
    };
  });
  return run.immediate();
}

/**
 * Hoá đơn khách mời/gia hạn đã được xác nhận -> ghi nhận vào buổi.
 * Claim nguyên tử pending -> credited/wallet_credited nên chạy lại,
 * webhook trùng, hay web+API sweep song song đều không cộng hai lần.
 * Buổi đã đóng/quá hạn đánh thức: tiền vào ví chủ buổi kèm ghi chú rõ
 * (khách không có ví; chủ buổi hoàn lại cho bạn mình).
 */
export function syncSessionPayments(sessionId?: string, now = Date.now()): number {
  ensureSessionRentalTables();
  const db = database();
  /* Round9: the unscoped (sweep) form is bounded to one batch —
     each row is its own transaction, so an unbounded backlog after
     an outage blocked the event loop for its whole drain. Scoped
     per-session sync stays complete (one session's payments). */
  const pending = db.query<{ id: string; session_id: string }, [string | null, string | null]>(`
    SELECT p.id, p.session_id FROM rental_session_payments p
    JOIN invoices i ON i.id = p.invoice_id
    WHERE p.status = 'pending' AND i.status = 'paid'
      AND (? IS NULL OR p.session_id = ?)
    ORDER BY p.created_at ASC, p.id ASC
    ${sessionId ? '' : 'LIMIT 500'}
  `).all(sessionId ?? null, sessionId ?? null);
  let synced = 0;
  for (const row of pending) {
    const run = db.transaction(() => {
      const payment = db.query<RentalSessionPayment, [string]>(
        'SELECT * FROM rental_session_payments WHERE id = ?',
      ).get(row.id);
      const session = getSessionRow(db, row.session_id);
      if (!payment || payment.status !== 'pending' || !session) return null;
      const creditToHostWallet = (reason: string) => {
        const claimed = db.query(
          "UPDATE rental_session_payments SET status = 'wallet_credited', credited_at = ? WHERE id = ? AND status = 'pending'",
        ).run(now, payment.id);
        if (claimed.changes !== 1) return null;
        const balanceAfter = creditWallet(db, session.host_account_id, payment.amount);
        walletLedger(db, session.host_account_id, 'refund', payment.amount, balanceAfter, session.id,
          reason, now);
        return { serviceId: null as string | null, wokeServiceId: null as string | null };
      };
      if (payment.kind === 'guest_share') {
        /* Round6: a pending guest QR whose link was revoked outside
           revokeGuestLink (admin email change revokes link rows only)
           still credited the session on sync and the guest recovered
           the join address. Revoked/missing link = escrow hold like
           cancelPendingGuestPayments' paid-unsynced path (A1). */
        const link = payment.link_jti
          ? db.query<{ revoked_at: number | null }, [string]>(
            'SELECT revoked_at FROM rental_guest_links WHERE jti = ?',
          ).get(payment.link_jti)
          : null;
        if (!link || link.revoked_at) {
          const claimed = db.query(
            "UPDATE rental_session_payments SET status = 'refunded', credited_at = ? WHERE id = ? AND status = 'pending'",
          ).run(now, payment.id);
          if (claimed.changes !== 1) return null;
          recordGuestRefundHold(db, {
            sessionId: session.id, paymentId: payment.id, invoiceId: payment.invoice_id,
            hostAccountId: session.host_account_id, displayName: payment.display_name,
            amount: payment.amount, reason: 'guest_link_revoked_before_credit', now,
          });
          if (payment.invoice_id) {
            db.query(`UPDATE gateway_payment_ledger SET disposition = 'guest_refund_hold'
              WHERE invoice_id = ? AND disposition = 'partial'`).run(payment.invoice_id);
          }
          return { serviceId: null as string | null, wokeServiceId: null as string | null };
        }
        /* A2/A3: buổi đã qua ends_at (chưa sweep), đã đóng, hoặc service
           failed/terminated/suspended/quá cửa sổ cấp phát thì tiền khách
           vào refund hold, không cộng giờ vào quá khứ/server chết. */
        if (!sessionAcceptsShareMoney(db, session, now)
          || !sessionProductSellable(db, session.product_id)) {
          // M2: escrow hold, not host wallet.
          const claimed = db.query(
            "UPDATE rental_session_payments SET status = 'refunded', credited_at = ? WHERE id = ? AND status = 'pending'",
          ).run(now, payment.id);
          if (claimed.changes !== 1) return null;
          recordGuestRefundHold(db, {
            sessionId: session.id, paymentId: payment.id, invoiceId: payment.invoice_id,
            hostAccountId: session.host_account_id, displayName: payment.display_name,
            amount: payment.amount, reason: 'session_closed_before_credit', now,
          });
          return { serviceId: null as string | null, wokeServiceId: null as string | null };
        }
        const claimed = db.query(
          "UPDATE rental_session_payments SET status = 'credited', credited_at = ? WHERE id = ? AND status = 'pending'",
        ).run(now, payment.id);
        if (claimed.changes !== 1) return null;
        db.query('UPDATE rental_sessions SET updated_at = ? WHERE id = ?').run(now, session.id);
        return {
          serviceId: afterSharePayment(db, session, payment.amount, now),
          wokeServiceId: null as string | null,
        };
      }
      /* extend */
      const extraHours = payment.extend_hours ?? 0;
      /* A2: active đã qua ends_at trong wake grace vẫn gia hạn được,
         tính từ now như wake (applyExtension); quá grace thì hoàn ví.
         A3: service chết/quá cửa sổ cấp phát cũng hoàn ví host. */
      const svc = sessionServiceStatus(db, session);
      const serviceOk = Boolean(svc) && svc!.status !== 'terminated' && svc!.status !== 'failed'
        && !(svc!.status === 'suspended'
          && !/Hết buổi chơi|Hết giờ buổi chơi/.test(svc!.status_note ?? ''))
        && !((svc!.status === 'pending' || svc!.status === 'provisioning')
          && session.provision_deadline_at !== null && session.provision_deadline_at <= now);
      const canExtend = sessionProductSellable(db, session.product_id) && serviceOk
        && ((session.status === 'active' && !sessionEffectivelyEnded(session, now))
        || ((session.status === 'ended' || sessionEffectivelyEnded(session, now))
          && session.ends_at !== null
          && now - session.ends_at <= SESSION_WAKE_GRACE_MS));
      if (!canExtend || extraHours <= 0) {
        return creditToHostWallet(
          'Hoàn ví khoản gia hạn QR buổi chơi (buổi đã đóng/quá hạn đánh thức)');
      }
      const claimed = db.query(
        "UPDATE rental_session_payments SET status = 'credited', credited_at = ? WHERE id = ? AND status = 'pending'",
      ).run(now, payment.id);
      if (claimed.changes !== 1) return null;
      const applied = applyExtension(db, session, extraHours, payment.amount, now, 'qua VietQR');
      return {
        serviceId: null as string | null,
        wokeServiceId: applied.woke ? applied.serviceId : null,
      };
    });
    // M5 (bughunt11): per-row isolation — one cap-blocked payment must
    // not poison every later sync. Cap-blocked money falls back to a
    // guest escrow hold / host wallet credit instead of stranding.
    let outcome: { serviceId: string | null; wokeServiceId: string | null } | null = null;
    try {
      outcome = run.immediate();
    } catch (error) {
      const paymentKind = db.query<{ kind: string }, [string]>(
        'SELECT kind FROM rental_session_payments WHERE id = ?',
      ).get(row.id)?.kind;
      if (error instanceof Error && (['too many active sessions', 'service suspended', 'session not active'].includes(error.message)
        || (paymentKind === 'extend' && error.message.startsWith('location out of stock')))) {
        try {
          const fallback = db.transaction(() => {
            const payment = db.query<RentalSessionPayment, [string]>(
              'SELECT * FROM rental_session_payments WHERE id = ?',
            ).get(row.id);
            const session = getSessionRow(db, row.session_id);
            if (!payment || payment.status !== 'pending' || !session) return false;
            if (payment.kind === 'guest_share') {
              const claimed = db.query(
                "UPDATE rental_session_payments SET status = 'refunded', credited_at = ? WHERE id = ? AND status = 'pending'",
              ).run(now, payment.id);
              if (claimed.changes !== 1) return false;
              recordGuestRefundHold(db, {
                sessionId: session.id, paymentId: payment.id, invoiceId: payment.invoice_id,
                hostAccountId: session.host_account_id, displayName: payment.display_name,
                amount: payment.amount, reason: 'host_active_session_cap', now,
              });
              return true;
            }
            const claimed = db.query(
              "UPDATE rental_session_payments SET status = 'wallet_credited', credited_at = ? WHERE id = ? AND status = 'pending'",
            ).run(now, payment.id);
            if (claimed.changes !== 1) return false;
            const balanceAfter = creditWallet(db, session.host_account_id, payment.amount);
            walletLedger(db, session.host_account_id, 'refund', payment.amount, balanceAfter, session.id,
              'Hoàn ví khoản gia hạn QR buổi chơi (buổi không gia hạn được lúc này)', now);
            return true;
          });
          if (fallback.immediate()) synced += 1;
        } catch { /* leave pending; next sync retries this row only */ }
      }
      // Any other error: leave this row pending, keep syncing the rest.
    }
    if (outcome) {
      synced += 1;
      provisionInBackground(outcome.serviceId, database()
        .query<{ host_account_id: number }, [string]>(
          'SELECT host_account_id FROM rental_sessions WHERE id = ?',
        ).get(row.session_id)?.host_account_id ?? 0);
      restorePowerInBackground(outcome.wokeServiceId);
    }
  }
  return synced;
}

/* ------------------------------------------------------------------ */
/* Thông báo trong app                                                 */
/* ------------------------------------------------------------------ */

export function listSessionNotices(accountId: number, limit = 20): RentalSessionNotice[] {
  ensureSessionRentalTables();
  return database().query<RentalSessionNotice, [number, number]>(
    `SELECT * FROM rental_session_notices
     WHERE account_id = ? AND read_at IS NULL
     ORDER BY created_at DESC, rowid DESC LIMIT ?`,
  ).all(accountId, clampLimit(limit, 20, 50));
}

export function markSessionNoticeRead(noticeId: string, accountId: number, now = Date.now()): boolean {
  ensureSessionRentalTables();
  const changed = database().query(
    'UPDATE rental_session_notices SET read_at = ? WHERE id = ? AND account_id = ? AND read_at IS NULL',
  ).run(now, noticeId, accountId);
  return changed.changes === 1;
}
